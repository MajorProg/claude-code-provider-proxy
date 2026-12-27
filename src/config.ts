/**
 * Configuration loading + validation (DESIGN §10).
 *
 * - Loads a JSONC config file (comments allowed).
 * - Interpolates ${ENV_VAR} references from the environment.
 * - Validates the shape. STRUCTURAL errors (wrong types, bad enum values,
 *   non-https URLs) fail fast; MISSING ENVIRONMENT INFO degrades instead: a
 *   bare `${VAR}` whose env var is unset resolves empty (recorded as a load
 *   warning), an empty credential/URL deactivates that provider or region with
 *   a reason, and a missing inbound key mints an ephemeral one. Booting with
 *   zero providers must never crash the server.
 *
 * The config is the ONLY place region/provider specifics live. Source code
 * contains lookups, never hardcoded catalogs (DESIGN §7).
 */

import type { Stats } from "node:fs";
import { copyFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { INBOUND_KEY_PLACEHOLDER } from "./cli/env.ts";
import { ConfigError } from "./errors.ts";
import { type CanonicalId, parseCanonicalId } from "./model/canonical-id.ts";

/**
 * Upper bound on an operator-supplied model-id regex source (`zaiWire` lists
 * and `contextWindows` rules). Model ids are attacker-influenced request data
 * and the regexes are tested against them at route time, so an unbounded or
 * pathological pattern (nested quantifiers) would be a ReDoS vector. A real
 * model-family pattern is a few dozen characters.
 */
export const MAX_REGEX_PATTERN_LENGTH = 256;

/**
 * Own-key names that would poison a plain object map (`Object.prototype`
 * setter / inherited lookup) when copied from untrusted JSON. Rejected on
 * every operator-keyed map (providers, regions, virtual tiers, experiment
 * candidates) AND those maps are built with a null prototype.
 */
const DANGEROUS_MAP_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeMapKey(key: string, path: string): void {
  assert(
    !DANGEROUS_MAP_KEYS.has(key),
    `${path} key "${key}" is not allowed (reserved prototype property name)`,
  );
}

export type RegionKey = "us" | "eu";
export type ProfilePreference = "global" | "regional" | "auto";

export interface RegionConfig {
  readonly key: RegionKey;
  readonly awsRegion: string;
}

export interface BedrockProviderConfig {
  readonly type: "bedrock";
  /**
   * Bedrock API key ("bedrock-api-key-…" long-term) or the "dev" sentinel
   * (mint short-lived tokens from AWS_* env creds). May be EMPTY: an empty or
   * placeholder credential means Bedrock is disabled — the proxy boots and
   * serves external providers only (see src/auth/bedrock-mode.ts).
   */
  readonly credential: string;
  readonly hosts: {
    readonly converse: string;
    readonly mantle: string;
    /** Control-plane host for model/profile discovery (DESIGN §7.1). */
    readonly control: string;
  };
}

/**
 * Standard Bedrock endpoint host templates. Shared by config validation (the
 * optional `hosts.control` default) and the Config UI's "Enable Bedrock"
 * action, so the endpoints are defined exactly once.
 */
export const DEFAULT_BEDROCK_HOSTS: Readonly<{
  converse: string;
  mantle: string;
  control: string;
}> = {
  converse: "bedrock-runtime.{region}.amazonaws.com",
  mantle: "bedrock-mantle.{region}.api.aws",
  control: "bedrock.{region}.amazonaws.com",
};

/** Header auth style for an external (non-Bedrock) provider. */
export type ProviderAuthStyle = "x-api-key" | "bearer";

/**
 * The `output_config.effort` ladder accepted on passthrough targets that opt
 * into forwarding `output_config` (see `passthroughOutputConfig`) — e.g. the
 * Meta Model API Messages surface, whose minimum is `low` (`minimal` is
 * rejected there). Also the value domain of the inbound proxy extension
 * `ccpp_reasoning_effort`.
 */
export type OutputConfigEffort = "low" | "medium" | "high" | "xhigh" | "max";

export const VALID_OUTPUT_CONFIG_EFFORTS: readonly OutputConfigEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * One entry of a provider's credential pool (docs/VIRTUAL_MODELS.md). `label` is
 * operator metadata for logs/UI/cost attribution — never used for matching and
 * never a secret. Entries with an empty credential are filtered at validation;
 * placeholder (`REPLACE_ME`) entries survive validation and are filtered at
 * routing time (preserving the distinct "placeholder" error path).
 */
export interface CredentialPoolEntry {
  readonly credential: string;
  readonly label?: string;
  /**
   * Optional human-readable account/plan name (e.g. "Chimera Developer 2") —
   * display-only metadata for the Providers UI; never used for matching,
   * logging identity (that's `label`), or the cooldown store.
   */
  readonly name?: string;
}

/**
 * Normalize a raw `credentials` array (unknown shape) into a pool: keep record
 * entries with a non-empty string credential; non-records / empty credentials
 * are dropped (missing-info tolerance); labels and names kept verbatim when
 * non-empty strings. Shared by the provider and region validators.
 */
function validateCredentialPool(raw: unknown, path: string): CredentialPoolEntry[] {
  assert(Array.isArray(raw), `${path} must be an array`);
  const pool: CredentialPoolEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry: unknown = raw[i];
    assert(isRecord(entry), `${path}[${i}] must be an object`);
    const credential = assertString(entry.credential, `${path}[${i}].credential`);
    if (credential === "") continue;
    const label = entry.label;
    const name = entry.name;
    pool.push({
      credential,
      ...(typeof label === "string" && label !== "" ? { label } : {}),
      ...(typeof name === "string" && name !== "" ? { name } : {}),
    });
  }
  return pool;
}

/** The pool a flat `credential: "x"` normalizes to. */
const DEFAULT_POOL_LABEL = "default";

/**
 * Model-id regex sources (JS RegExp syntax, matched as written) marking z.ai
 * model families. Kept as SOURCE strings so the frozen config round-trips
 * through serialization; compiled at use time (see paths/mantle.ts).
 */
export interface ZaiWireConfig {
  /** Forced-thinking models — a `thinking:{type:"disabled"}` request cannot be
   *  honored there and is dropped (logged once per model). */
  readonly forcedThinkingModels: readonly string[];
  /** Models that accept the z.ai `reasoning_effort` request field. */
  readonly reasoningEffortModels: readonly string[];
}

/**
 * Validate a zaiWire model-regex list: absent → []; otherwise an array of
 * strings that each compile as a RegExp (a typo fails fast as a ConfigError).
 */
function validateModelRegexList(raw: unknown, path: string): readonly string[] {
  if (raw === undefined) return [];
  assert(Array.isArray(raw), `${path} must be an array of regex strings`);
  const out: string[] = [];
  for (const entry of raw) {
    assert(
      typeof entry === "string" && entry.length > 0,
      `${path} entries must be non-empty strings`,
    );
    assertSafeRegexSource(entry, path);
    out.push(entry);
  }
  return out;
}

/** True when `pattern[index]` begins a regex quantifier (`*`, `+`, `?`, `{n`). */
function isQuantifierStart(pattern: string, index: number): boolean {
  const ch = pattern[index];
  return (
    ch === "*" || ch === "+" || ch === "?" || (ch === "{" && /\d/.test(pattern[index + 1] ?? ""))
  );
}

/**
 * Basic safe-regex check: detect an unbounded quantifier (`*`/`+`) applied to
 * a group that itself contains a quantifier (e.g. `(a+)+`, `(?:a*)*`,
 * `(a{1,2})+`) — the classic super-linear backtracking shape. Scans escapes
 * and character classes so a literal `+`/`(` inside them does not
 * false-positive, and does not flag bounded `?`/`{n,m}` outer quantifiers.
 */
function hasNestedQuantifier(pattern: string): boolean {
  const groups: boolean[] = [false];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      if (pattern[i + 1] === "?") i++; // group prefix (?:, (?=, (?!, (?<…)
      groups.push(false);
      continue;
    }
    if (ch === ")") {
      const inner = groups.pop() === true;
      const outer = pattern[i + 1];
      if (inner && (outer === "*" || outer === "+")) return true;
      if (inner) groups[groups.length - 1] = true;
      continue;
    }
    if (isQuantifierStart(pattern, i)) {
      groups[groups.length - 1] = true;
    }
  }
  return false;
}

/**
 * Validate one operator-supplied regex source: bounded length, compiles as a
 * RegExp, and passes the basic nested-quantifier check. Shared by `zaiWire`
 * model lists and `contextWindows` rules.
 */
function assertSafeRegexSource(pattern: string, path: string): void {
  assert(
    pattern.length <= MAX_REGEX_PATTERN_LENGTH,
    `${path} regex is too long (max ${MAX_REGEX_PATTERN_LENGTH} characters)`,
  );
  try {
    new RegExp(pattern);
  } catch (err) {
    throw new ConfigError(`${path} "${pattern}" is not a valid RegExp`, { cause: err });
  }
  assert(
    !hasNestedQuantifier(pattern),
    `${path} regex "${pattern}" uses nested quantifiers (potential ReDoS) — simplify it`,
  );
}

/** Validate the optional `zaiWire` block on an external provider. */
function validateZaiWire(raw: unknown, path: string): ZaiWireConfig {
  assert(isRecord(raw), `${path} must be an object`);
  return {
    forcedThinkingModels: validateModelRegexList(
      raw.forcedThinkingModels,
      `${path}.forcedThinkingModels`,
    ),
    reasoningEffortModels: validateModelRegexList(
      raw.reasoningEffortModels,
      `${path}.reasoningEffortModels`,
    ),
  };
}

/**
 * Validate the optional per-provider `contextWindows` rules. Structural:
 * every entry must be an object with a non-empty RegExp pattern that compiles
 * and a positive-integer `tokens` — a typo fails fast (like zaiWire regexes)
 * rather than silently never matching.
 */
function validateContextWindows(raw: unknown, path: string): readonly ContextWindowRule[] {
  if (raw === undefined) return [];
  assert(Array.isArray(raw), `${path} must be an array of {pattern, tokens} objects`);
  const out: ContextWindowRule[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry: unknown = raw[i];
    assert(isRecord(entry), `${path}[${i}] must be an object`);
    const pattern = assertNonEmptyString(entry.pattern, `${path}[${i}].pattern`);
    assertSafeRegexSource(pattern, `${path}[${i}].pattern`);
    assert(
      typeof entry.tokens === "number" && Number.isInteger(entry.tokens) && entry.tokens > 0,
      `${path}[${i}].tokens must be a positive integer`,
    );
    out.push({ pattern, tokens: entry.tokens });
  }
  return out;
}

/**
 * Regional endpoint configuration for multi-region external providers.
 * When present, the provider supports routing via region codes in the canonical ID
 * (e.g., "alibaba.anthropic.ap-southeast-1.qwen3-max"). Each region has its own
 * host template, credential, and discovery endpoint.
 *
 * An inactive region (see `inactiveReason`) is skipped at discovery and routed
 * with a clean 404 — it never blocks the provider's other regions or the boot.
 */
export interface ExternalProviderRegion {
  /**
   * Computed at validation time: when set, the region is INACTIVE (its config
   * references env vars that are unset — e.g. an empty `workspaceId` after
   * `${WORKSPACE_ID}` resolved empty). Never trusted from input or serialized;
   * discovery surfaces it as a `skipped` SourceStatus.
   */
  readonly inactiveReason?: string;
  /**
   * Host template with `{workspaceId}` and `{region}` placeholders.
   * Example: "dashscope-intl.aliyuncs.com" or "{workspaceId}.{region}.maas.aliyuncs.com"
   */
  readonly hostTemplate?: string;
  /** Path appended after the templated host (e.g. `/apps/anthropic`). */
  readonly basePath?: string;
  /** Value substituted for `{workspaceId}` in `hostTemplate`. */
  readonly workspaceId?: string;
  /** Value substituted for `{region}` in `hostTemplate` (e.g. `eu-central-1`). */
  readonly region?: string;
  /**
   * Region-specific credential pool. ABSENT = inherit the provider's pool at
   * routing/discovery time; PRESENT-but-empty (after filtering) marks the
   * region inactive. A flat `credential:` normalizes to a one-entry pool.
   */
  readonly credentials?: readonly CredentialPoolEntry[];
  /**
   * DERIVED convenience (= `credentials[0]?.credential ?? ""` when the region
   * owns a pool) so `region.credential ?? provider.credential` reads keep
   * working. Never trusted from input.
   */
  readonly credential?: string;
  /**
   * Discovery endpoint for this region (an OpenAI-style `/models` URL).
   * Model IDs are fetched from here at runtime.
   */
  readonly modelsUrl: string;
  /**
   * Billing mode: "token-plan" (free dev tier) vs "payg" (production).
   * Used for UI hints and error messages. Workspace-dedicated endpoints
   * are PAYG-only; shared international endpoints support Token Plans.
   */
  readonly billingMode?: "token-plan" | "payg";
}

/**
 * A non-Bedrock, provider-hosted endpoint reached over one of the existing
 * translation paths:
 *   - type "anthropic" -> native Anthropic Messages (passthrough path)
 *   - type "openai"    -> OpenAI Chat Completions (mantle translation path)
 *
 * Single-endpoint providers set a flat `baseUrl`. The credential is the static
 * provider API key (${ENV}-interpolated); no region minting. It may be EMPTY
 * (e.g. `"${ZAI_API_KEY:-}"` before the env var is set) — an empty or
 * placeholder credential means the provider is skipped at discovery time with
 * a warning until the key is set.
 *
 * Multi-region providers set a `regions` map with per-region configuration.
 */
/**
 * One context-window rule for the routing-time context guard (external
 * providers only): a model whose id matches `pattern` (JS RegExp syntax,
 * matched as written) is skipped for a request whose estimated input size
 * exceeds `tokens`. See `estimateInputTokensFromBytes` in src/failover.ts
 * for the (calibrated 2 bytes/token + 10% margin, deliberately conservative)
 * size estimate shared with the token-optimizer threshold.
 */
export interface ContextWindowRule {
  readonly pattern: string;
  readonly tokens: number;
}

export interface ExternalProviderConfig {
  readonly type: "anthropic" | "openai";
  /**
   * DERIVED convenience (= `credentials[0]?.credential ?? ""`): the primary
   * pool credential. Kept so existing single-key reads compile; never trusted
   * from input — the pool below is the source of truth.
   */
  readonly credential: string;
  /**
   * Ordered credential pool (docs/VIRTUAL_MODELS.md): request-time failover walks
   * it in config order (next key before next model). Always present after
   * validation, possibly EMPTY (= provider inactive). An input `credentials`
   * array wins over a flat `credential:`; the flat form normalizes to a
   * one-entry pool labeled "default".
   */
  readonly credentials: readonly CredentialPoolEntry[];
  readonly auth: ProviderAuthStyle;
  /**
   * Base URL WITHOUT a trailing `/v1/messages` or `/chat/completions`.
   * Used for single-endpoint providers. For providers that need a per-workspace
   * / per-region host, set `hostTemplate` + `workspaceId` + `region` instead.
   */
  readonly baseUrl: string;
  /**
   * Optional host template with `{workspaceId}` and `{region}` placeholders
   * (e.g. Alibaba's `{workspaceId}.{region}.maas.aliyuncs.com`). When present,
   * the effective origin is `https://<substituted-host><basePath>` and takes
   * precedence over `baseUrl`.
   */
  readonly hostTemplate?: string;
  /** Path appended after the templated host (e.g. `/apps/anthropic`). */
  readonly basePath?: string;
  /** Value substituted for `{workspaceId}` in `hostTemplate`. */
  readonly workspaceId?: string;
  /** Value substituted for `{region}` in `hostTemplate` (e.g. `eu-central-1`). */
  readonly region?: string;
  /**
   * True if the upstream natively supports Anthropic count_tokens
   * (`{origin}/v1/messages/count_tokens`). Only meaningful for type "anthropic".
   */
  readonly countTokens: boolean;
  /**
   * Opt-in OpenAI strict function-calling (TC3). When true, tool `input_schema`
   * is tightened to the strict dialect (`additionalProperties:false` + full
   * `required` at each object; unsupported keywords stripped) before being sent
   * as `function.parameters`. Only meaningful for type "openai". Defaults false
   * — Bedrock Mantle and lenient providers keep the schema verbatim (live-
   * verified lenient), so tightening is applied ONLY where the target demands it.
   */
  readonly strictTools?: boolean;
  /**
   * Opt-in capability: the upstream Anthropic-compatible endpoint ACCEPTS the
   * top-level `output_config` request field (e.g. Meta Model API, where
   * `output_config.effort` selects the reasoning effort). Path P strips
   * `output_config` by default because most passthrough targets (Bedrock,
   * DeepSeek, z.ai, Mistral, …) reject it with a 400; set this only for a
   * provider where the field is live-verified. Defaults false. Only meaningful
   * for `type: "anthropic"`.
   */
  readonly passthroughOutputConfig?: boolean;
  /**
   * Opt-in workaround for reasoning models whose Anthropic-compatible endpoint
   * cannot disable reasoning: a client `thinking: {type: "disabled"}` is
   * rewritten to `output_config.effort: "low"` (the thinking field is
   * dropped) instead of reaching the upstream and failing with a 400. The
   * client's explicit `output_config.effort` is kept when present. Defaults
   * false. Only meaningful for `type: "anthropic"` together with
   * `passthroughOutputConfig`.
   */
  readonly mapThinkingDisabledToLow?: boolean;
  /**
   * Opt-in Path P sanitization for Anthropic server-side tools the upstream
   * implements only partially. For `web_search_*` tools the fields Meta Model
   * API live-verifiably rejects (`max_uses`, `allowed_domains`,
   * `blocked_domains` — 400 `web_search field 'max_uses' is not supported`)
   * are stripped; `web_fetch_*` server tools Meta rejects in every shape are
   * dropped entirely so the rest of the request can proceed. Defaults false.
   * Only meaningful for `type: "anthropic"`.
   */
  readonly sanitizeUnsupportedServerTools?: boolean;
  /**
   * Default `output_config.effort` applied on the passthrough path when the
   * client set neither `output_config.effort` nor the inbound
   * `ccpp_reasoning_effort` extension (precedence: client `output_config` >
   * `ccpp_reasoning_effort` > this default). Only read for `type: "anthropic"`
   * providers with `passthroughOutputConfig: true`; unset = no default effort
   * is injected (the upstream's own default applies).
   */
  readonly defaultOutputConfigEffort?: OutputConfigEffort;
  /**
   * True when every key in this provider's pool belongs to the SAME upstream
   * account (e.g. one z.ai plan with several API keys). When set, a 429 whose
   * body proves an account-level block (a parsed quota-reset stamp — z.ai
   * 1308/1310/1316-1321 — or the Fair-Usage 1313 signature) benches the WHOLE
   * pool at once instead of one 429 per key. Leave unset for pools spanning
   * multiple accounts: a per-key 429 there really is per-key.
   */
  readonly accountScoped?: boolean;
  /**
   * z.ai OpenAI-wire controls (only meaningful for `type: "openai"` providers
   * whose endpoint is api.z.ai — see AGENTS.md "Verified provider facts").
   * When present, the mantle translator gains the z.ai-specific request fields:
   * Preserved Thinking (assistant `reasoning_content` replay +
   * `thinking:{type:"enabled",clear_thinking:false}` activation), the inbound
   * `ccpp_reasoning_effort` extension mapped to z.ai `reasoning_effort`, and a
   * forwarded `request_id`. The model regex lists are OPERATOR-side research
   * (which model families are forced-thinking / effort-capable) — model
   * specifics live in config, never in source.
   */
  readonly zaiWire?: ZaiWireConfig;
  /**
   * Context-window guard rules (routing-time): a candidate whose model id
   * matches a rule's RegExp pattern is skipped when the request's estimated
   * input tokens exceed the rule's `tokens` (the smallest matching rule
   * wins). External providers only — Bedrock candidates are never skipped
   * this way. Absent = no guard (every candidate is tried, as before).
   */
  readonly contextWindows?: readonly ContextWindowRule[];
  /**
   * Discovery endpoint (an OpenAI-style `/models` URL). Model IDs are fetched
   * from here at runtime — NO model ids are ever hardcoded in source or config
   * (DESIGN §7). This is a discovery endpoint, exactly like Bedrock's control
   * host. Discovery authenticates with a bearer token by convention.
   */
  readonly modelsUrl: string;
  /**
   * Optional regional endpoint configuration. When present, the provider
   * supports multi-regional routing via region codes in the canonical ID
   * (e.g., "alibaba.anthropic.ap-southeast-1.qwen3-max"). Each region has
   * its own host template, credential, and discovery endpoint.
   *
   * Example: alibaba with Singapore (Token Plan) and EU (PAYG) regions:
   * {
   *   "ap-southeast-1": {
   *     "hostTemplate": "dashscope-intl.aliyuncs.com",
   *     "modelsUrl": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
   *     "billingMode": "token-plan"
   *   },
   *   "eu-central-1": {
   *     "hostTemplate": "{workspaceId}.eu-central-1.maas.aliyuncs.com",
   *     "workspaceId": "${WORKSPACE_ID_EU}",
   *     "credential": "${API_KEY_EU}",
   *     "billingMode": "payg"
   *   }
   * }
   */
  readonly regions?: Record<string, ExternalProviderRegion>;
  /**
   * Computed at validation time: when set, the provider is INACTIVE (missing
   * info — e.g. an empty `modelsUrl`/`workspaceId` after an unset env ref
   * resolved empty). Discovery skips it with a `skipped` SourceStatus carrying
   * this reason; routing returns a clean 404. Never trusted from input, never
   * serialized; STRUCTURAL errors (bad types/schemes) stay fatal instead.
   */
  readonly inactiveReason?: string;
}

/**
 * Compute the effective origin (scheme + host + basePath, no trailing slash)
 * for an external provider: a substituted host template when present, else the
 * flat baseUrl.
 */
export function externalProviderOrigin(p: ExternalProviderConfig): string {
  const origin = externalProviderOriginRaw(p);
  assertSafeExternalOrigin(origin);
  return origin;
}

function externalProviderOriginRaw(p: ExternalProviderConfig): string {
  if (p.hostTemplate) {
    const host = p.hostTemplate
      .replaceAll("{workspaceId}", p.workspaceId ?? "")
      .replaceAll("{region}", p.region ?? "");
    return `https://${host}${p.basePath ?? ""}`.replace(/\/+$/, "");
  }
  return p.baseUrl;
}

/**
 * SSRF guard (SEC-9): reject an external-provider origin whose host resolves to
 * a private, link-local, loopback, or cloud-metadata address. Both runtime
 * discovery and the message-path handlers fetch this origin **with a provider
 * credential attached**, so an operator-set `baseUrl`/`hostTemplate` pointing at
 * `https://169.254.169.254` (IMDS) or an RFC-1918 host would otherwise be a
 * credentialed SSRF on the hot path.
 *
 * Loopback is permitted for local dev against a mock in the exact forms
 * `isSecureExternalUrl` accepts: the explicit `localhost` literal and the
 * loopback IP literals `127.0.0.0/8` / `::1` (plain http is allowed by
 * `isSecureExternalUrl` for localhost and `127.0.0.1` / `[::1]` only). A
 * credentialed fetch aimed at an internal RFC-1918/link-local/metadata IP is
 * still rejected.
 */
export function assertSafeExternalOrigin(origin: string): void {
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    throw new ConfigError(`External provider origin is not a valid URL: "${origin}"`);
  }
  if (isBlockedHost(host)) {
    throw new ConfigError(
      `External provider origin "${origin}" resolves to a blocked internal/metadata host ("${host}")`,
    );
  }
}

/**
 * True when a hostname is a private/link-local/loopback/metadata target that a
 * credentialed proxy must not fetch. Matches literal IPv4/IPv6 forms (the SSRF
 * vectors that don't require DNS); DNS-based rebinding is out of scope for a
 * config-time check. An explicit "localhost" literal is permitted for local dev.
 */
function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, ""); // strip IPv6 brackets
  if (h === "localhost") return false; // explicit local dev, allowed
  // Degenerate empty-label host (e.g. ".foo.bar") from an env substitution that
  // resolved empty inside a hostTemplate — URL parsers accept it, but it can
  // never be a real endpoint; reject rather than fetch garbage.
  if (h.startsWith(".")) return true;

  // IPv6 link-local / unique-local. Loopback (::1) is permitted — it matches
  // the explicit localhost dev allowance in isSecureExternalUrl.
  if (h === "::1") return false;
  if (h.startsWith("fe80:") || h.startsWith("fe80::")) return true; // link-local
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true; // fc00::/7 unique-local
  // IPv4-mapped IPv6. This function's only caller passes `new URL(origin).hostname`,
  // and the WHATWG URL parser NORMALIZES the dotted form ::ffff:169.254.169.254 to
  // the hex form ::ffff:a9fe:a9fe — so only the hex tail can ever arrive here.
  const mappedHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  let v4 = h;
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1] as string, 16);
    const lo = Number.parseInt(mappedHex[2] as string, 16);
    v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (!m) return false; // not an IP literal -> allowed (public DNS name)
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 127) return false; // loopback 127.0.0.0/8 — local dev allowed
  if (a === 10) return true; // RFC-1918 10.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / IMDS 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC-1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC-1918 192.168.0.0/16
  if (a === 0) return true; // 0.0.0.0/8
  return false;
}

export interface LoggingConfig {
  readonly enabled: boolean;
  readonly dir: string;
  readonly systemDir: string;
  readonly sessionDir: string;
  /**
   * Wall-clock backstop (ms) on the detached streaming log-capture branch (PC8).
   * The log branch is a follower — normally cancelled when the client branch
   * ends — so this only caps a hung upstream whose client branch never ends.
   * Defaults to {@link DEFAULT_LOG_CAPTURE_TIMEOUT_MS} when absent.
   */
  readonly captureTimeoutMs: number;
  /**
   * Turn-body compression AT WRITE. When enabled (the default) a body is stored
   * as a zstd frame (`<seq>-<stamp>.json.zst`); when disabled it is stored as
   * plain JSON (`<seq>-<stamp>.json`). Readers branch on the stored extension,
   * so both forms coexist and flipping the switch never strands previously
   * written bodies. Defaults to {@link DEFAULT_LOG_COMPRESSION} when absent.
   */
  readonly compression: LogCompressionConfig;
  /**
   * Which capture modules run. Both are master-gated by {@link enabled} and can
   * be switched independently; defaults in {@link DEFAULT_LOG_CAPTURE}.
   */
  readonly capture: LogCaptureConfig;
  /**
   * Retention window for turn BODIES, in days. Bodies older than this are
   * pruned (file deleted, `body_state` set to `pruned`); the index rows are
   * kept. `0` = keep bodies forever. Defaults to
   * {@link DEFAULT_LOG_RETENTION_DAYS} when absent.
   *
   * This applies to CHAT TURN BODIES ONLY. The prompt library — system prompts,
   * tool schemas and injected instruction envelopes (`prompt_versions`,
   * `prompt_version_content`, `prompt_parts`) — is NEVER pruned, deleted or
   * aged out, at any value of this setting.
   */
  readonly retentionDays: number;
  /**
   * Per-turn body byte cap. A larger body is written clipped and marked
   * `truncated`. Defaults to {@link DEFAULT_LOG_MAX_TURN_BYTES} when absent.
   */
  readonly maxTurnBytes: number;
  /**
   * Global in-flight (queued-but-unwritten) body byte budget. Under pressure the
   * writer sheds bodies (marked `shed`) while ALWAYS recording metadata; the
   * client response is never affected. Defaults to
   * {@link DEFAULT_LOG_IN_FLIGHT_BUDGET_BYTES} when absent.
   */
  readonly inFlightBudgetBytes: number;
  /**
   * Max delay before a batched index commit is flushed. Defaults to
   * {@link DEFAULT_LOG_INDEX_FLUSH_MS} when absent.
   */
  readonly indexFlushMs: number;
  /**
   * zstd compression level for turn bodies. Defaults to
   * {@link DEFAULT_LOG_ZSTD_LEVEL} when absent. Level 3 is the measured sweet
   * spot (2.95 ms, 3.9x on 1.28 MB); level 19 is 176 ms and is never wanted.
   */
  readonly zstdLevel: number;
}

/** Knobs for at-write turn-body compression. */
export interface LogCompressionConfig {
  /** Compress turn bodies at write (zstd). Off stores plain, readable JSON. */
  readonly enabled: boolean;
  /**
   * ACCEPTED-AND-IGNORED. It belonged to the retired background-gzip sweep;
   * compression now happens at write. Kept in the shape so an existing config
   * keeps loading and a UI save round-trips it verbatim.
   */
  readonly minAgeMinutes: number;
}

/**
 * Independent capture modules, all master-gated by `logging.enabled`.
 *
 * - `systemPrompts` records the DEDUPED instruction surface (system prompt +
 *   tool schemas + injected instruction envelopes) into the prompt library. It
 *   is content-addressed, so N turns under one surface cost one copy.
 * - `chatTurns` records per-turn records and their body files. A turn body
 *   carries the WHOLE inbound conversation, so a session of N turns stores
 *   O(N^2) bytes — this is what makes a busy log tree grow fast, which is why
 *   it is OFF by default.
 * - `upstreamErrors` persists raw UPSTREAM error responses (status, body,
 *   route/model context — no request headers or credentials) under
 *   `<logging.dir>/upstream-errors/` so future fixture captures can record real
 *   provider error bodies (z.ai 1310/1313/1210/1261, …). OFF by default so
 *   production disk behavior is unchanged until an operator opts in.
 */
export interface LogCaptureConfig {
  readonly systemPrompts: boolean;
  readonly chatTurns: boolean;
  readonly upstreamErrors: boolean;
}

/** Default backstop for the streaming log-capture branch (PC8). */
export const DEFAULT_LOG_CAPTURE_TIMEOUT_MS = 2 * 60 * 1000;

/** Default compression policy: compress at write. */
export const DEFAULT_LOG_COMPRESSION: LogCompressionConfig = {
  enabled: true,
  minAgeMinutes: 10,
};

/** Default capture policy: prompt library on, chat turns + error capture off. */
export const DEFAULT_LOG_CAPTURE: LogCaptureConfig = {
  systemPrompts: true,
  chatTurns: false,
  upstreamErrors: false,
};

/** Default turn-body retention window (days); 0 would keep bodies forever. */
export const DEFAULT_LOG_RETENTION_DAYS = 30;

/** Default per-turn body byte cap (8 MiB). */
export const DEFAULT_LOG_MAX_TURN_BYTES = 8 * 1024 * 1024;

/** Default global in-flight body byte budget (256 MiB). */
export const DEFAULT_LOG_IN_FLIGHT_BUDGET_BYTES = 256 * 1024 * 1024;

/** Default index batch-flush delay (ms). */
export const DEFAULT_LOG_INDEX_FLUSH_MS = 250;

/** Default zstd level for turn bodies (measured sweet spot). */
export const DEFAULT_LOG_ZSTD_LEVEL = 3;

export interface ChatPageConfig {
  readonly enabled: boolean;
}

/**
 * Reserved prefix for process-minted inbound keys (`PROXY_INBOUND_KEY` unset).
 * Distinct from the `ccpp_` prefix used by the CLI's `generateAuthToken`, so
 * prefix-based handling is unambiguous. Validation treats any entry carrying
 * this prefix as a runtime artifact — stripped and re-minted, never operator
 * input — and serialization rewrites it to the bare `${PROXY_INBOUND_KEY}` ref
 * so an ephemeral key is never persisted.
 */
export const EPHEMERAL_INBOUND_KEY_PREFIX = "ccpp-ephemeral-";

/** True when `key` is a process-minted ephemeral inbound key. */
export function isEphemeralInboundKey(key: string): boolean {
  return key.startsWith(EPHEMERAL_INBOUND_KEY_PREFIX);
}

/** Mint a fresh random inbound key: `ccpp-ephemeral-<32 hex>` (16 random bytes). */
export function generateEphemeralInboundKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${EPHEMERAL_INBOUND_KEY_PREFIX}${hex}`;
}

/**
 * Inbound auth: keys Claude Code presents (via `Authorization: Bearer` or
 * `x-api-key`). When `PROXY_INBOUND_KEY` (or an equivalent env ref) resolves
 * empty, validation mints a single EPHEMERAL key and marks it — auth stays
 * enforced, the key changes on every restart/reload, and it is never persisted.
 */
export interface InboundAuthConfig {
  readonly keys: readonly string[];
  /** Present only when `keys` holds a key minted this process. */
  readonly ephemeralKey?: true;
}

/**
 * Opt-in, threshold-triggered deterministic context pruning for the message
 * path (src/paths/context-optimizer.ts). DISABLED by default (block absent):
 * requests at or below `compactAboveTokens` estimated tokens are forwarded
 * untouched so the provider prompt-cache prefix stays stable; only a request
 * over the threshold has old thinking blocks stripped and oversized old
 * `tool_result` bodies replaced by a compact deterministic placeholder.
 */
export interface TokenOptimizationConfig {
  readonly enabled: boolean;
  /**
   * Estimated-token threshold above which pruning runs. The estimate is the
   * ONE shared ruler `estimateInputTokensFromBytes` (src/failover.ts):
   * `ceil(JSON utf8 bytes / 2) × 1.1` — 2 bytes/token is CALIBRATED on
   * production traffic (JSON/code/base64 measure ~1.85–2.2 bytes/token, so
   * the old `bytes / 4` prose heuristic undercounted ~2.2x), with a 10%
   * safety margin so the threshold fires ~10% early in real tokens rather
   * than after the window is at risk. The default 150,000 therefore trips at
   * roughly 273 KB of request JSON (~136–148k real tokens).
   */
  readonly compactAboveTokens: number;
  /** How many of the most-recent assistant turns keep their thinking blocks (and the tool results after them). */
  readonly keepRecentAssistantTurns: number;
  /** Replace oversized old `tool_result` contents with a head+tail placeholder. */
  readonly pruneOldToolResults: boolean;
  /** Serialized-char cap for an old `tool_result` content before it is pruned. */
  readonly maxOldToolResultChars: number;
  /** Remove `thinking`/`redacted_thinking` blocks from old assistant messages. */
  readonly stripOldThinking: boolean;
  /**
   * Opt-in A/B experiment, only meaningful while `enabled`: a session's arm
   * is the keyed HMAC bucket of (`"token-optimizer"`, sessionId) over these
   * two non-negative integer weights (src/session-affinity.ts
   * `selectOptimizerArm`; same salt/keying as the tier experiments). The
   * `active` arm runs the optimizer; the `control` arm forwards the ORIGINAL
   * body (no pruning) and still records a per-turn `turn_optimizer` row, so
   * the arms can be compared in `/api/logs/analytics` `optimizer`. Rules
   * mirror `experiments`: both absent = no experiment (every session
   * active); a zero weight never arms; all-zero weights warn at load and fall
   * back to active; no session id = active. Absent fields stay absent on
   * serialize; set-but-disabled earns a load warning.
   */
  readonly experimentActiveWeight?: number;
  readonly experimentControlWeight?: number;
}

/** Defaults applied when the `tokenOptimization` block (or a field) is absent. */
export const DEFAULT_TOKEN_OPTIMIZATION: TokenOptimizationConfig = {
  enabled: false,
  compactAboveTokens: 150_000,
  keepRecentAssistantTurns: 2,
  pruneOldToolResults: true,
  maxOldToolResultChars: 2_000,
  stripOldThinking: true,
};

export interface ProxyConfig {
  readonly server: { readonly host: string; readonly port: number };
  readonly inboundAuth: InboundAuthConfig;
  /**
   * Set (only) by {@link loadConfig} — never by validateConfig (a UI save has
   * no load-time warnings) and never serialized. Entries are either an env var
   * NAME whose bare `${VAR}` reference resolved empty, or a self-describing
   * message for a per-type provider field set on a provider that does not read
   * it. Surfaced by /status.json, /api/config/status, and doctor.
   */
  readonly loadWarnings?: readonly string[];
  readonly primaryRegion: RegionKey;
  readonly profilePreference: ProfilePreference;
  readonly refreshIntervalMinutes: number;
  readonly claudeFallbackToMantle: boolean;
  readonly regions: readonly RegionConfig[];
  readonly providers: {
    /**
     * Optional: an absent block, or one with an empty/placeholder credential,
     * disables Bedrock — the proxy runs on external providers only.
     */
    readonly bedrock?: BedrockProviderConfig;
    /** Additional non-Bedrock providers, keyed by provider id (e.g. "deepseek"). */
    readonly external: Readonly<Record<string, ExternalProviderConfig>>;
  };
  readonly logging: LoggingConfig;
  readonly chatPage: ChatPageConfig;
  /** Inbound request resource caps (SEC-4). Always present (defaults applied). */
  readonly limits: RequestLimits;
  /**
   * Virtual model tiers (docs/VIRTUAL_MODELS.md): tier name → ordered list of real
   * canonical ids, addressable as `virtual.anthropic.global.<tier>`. Optional;
   * entries that don't parse as canonical ids (or nest `virtual.` ids) are
   * dropped at load with a warning. Availability filtering happens at ROUTING
   * time — this map preserves config order verbatim so a UI save never
   * shrinks a tier.
   */
  readonly virtualModels?: Readonly<Record<string, readonly string[]>>;
  /**
   * Session-sticky candidate affinity for virtual tiers (default TRUE):
   * a session's last successfully served candidate is ordered first on the
   * next request (prompt-cache prefix preservation), with full failover
   * behind it. Only `false` serializes — absent means true, so existing
   * configs round-trip byte-identical. No session header ⇒ inert.
   */
  readonly stickySessions: boolean;
  /**
   * A/B experiment weights per virtual tier: tier name → candidate canonical
   * id → positive integer weight (0 = never armed). A session's arm is
   * picked by a stable hash of (tier, sessionId) and ordered first; see
   * src/session-affinity.ts. Optional; unknown tiers/candidates and invalid
   * weights are dropped at load with a warning (structural type errors in
   * the block still fail fast).
   */
  readonly experiments?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /**
   * Total upstream attempts (candidates × pool keys) per request before the
   * last error is relayed. Always present (default {@link DEFAULT_FAILOVER_ATTEMPTS}).
   */
  readonly maxFailoverAttempts: number;
  /**
   * Audible terminal alert (BEL + marked log line) when the serving ACCOUNT
   * changes across requests (failover, cooldown expiry, provider shift) —
   * see src/logging/serving-alert.ts. Default false.
   */
  readonly servingChangePing: boolean;
  /**
   * Opt-in threshold-triggered context pruning (tokenOptimization block).
   * Absent = disabled (the default); when present, validation has already
   * filled every field from {@link DEFAULT_TOKEN_OPTIMIZATION}.
   */
  readonly tokenOptimization?: TokenOptimizationConfig;
}

/**
 * Default pre-stream failover attempt cap (docs/VIRTUAL_MODELS.md). Sized to
 * cover the shipped example shape — a 5-key z.ai pool plus the two remaining
 * tier candidates (7 slots) — so a pool is never silently truncated: the cap
 * is a safety bound on pathological configs, not a participant limiter.
 */
export const DEFAULT_FAILOVER_ATTEMPTS = 8;

/**
 * Configurable caps on inbound request size dimensions (SEC-4). These bound the
 * O(n) work every downstream pass (normalize/translate/serialize) does, so a
 * single crafted request can't exhaust CPU/memory. Defaults are generous —
 * far above any real Claude Code session — so legitimate traffic is unaffected.
 */
export interface RequestLimits {
  readonly maxMessages: number;
  readonly maxContentBlocksPerMessage: number;
  readonly maxTools: number;
}

export const DEFAULT_REQUEST_LIMITS: RequestLimits = {
  maxMessages: 100_000,
  maxContentBlocksPerMessage: 10_000,
  maxTools: 1_000,
};

const VALID_REGION_KEYS: readonly RegionKey[] = ["us", "eu"];
const VALID_PROFILE_PREFERENCES: readonly ProfilePreference[] = ["global", "regional", "auto"];

/** Strip `//` line comments and `/* *​/` block comments from JSONC text. */
function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  let stringQuote = "";
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    const next = i + 1 < text.length ? (text[i + 1] as string) : "";

    if (inLine) {
      if (ch === "\n") {
        inLine = false;
        out += ch;
      }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "\\") {
        // Preserve escaped char verbatim.
        if (next) {
          out += next;
          i++;
        }
        continue;
      }
      if (ch === stringQuote) {
        inString = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      stringQuote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLine = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Matches ${VAR} and ${VAR:-default} references (bash-like). The default may be
 * empty (`${VAR:-}`); it cannot itself contain `}` (the regex stops at the
 * first one).
 */
const ENV_REF = /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g;

/**
 * Replace ${ENV_VAR} / ${ENV_VAR:-default} tokens with values from `env`.
 *
 * - ${VAR:-default} substitutes the literal default when unset/empty — the
 *   default may be empty, which expresses "configured but inactive until the
 *   env var is set" (empty provider credentials are skipped at discovery).
 * - Bare ${VAR} resolves to "" when unset/empty, and the var name is recorded
 *   in `missing` so the caller can surface a load warning. Missing environment
 *   info degrades (provider/region inactive, ephemeral inbound key) instead of
 *   failing the boot; structural config errors still fail fast.
 *
 * Env values are runtime data, so they are escaped for the surrounding JSON
 * string; default text is file-source and inserted verbatim.
 */
function interpolateEnv(
  text: string,
  env: Record<string, string | undefined>,
  missing: Set<string>,
): string {
  return text.replace(ENV_REF, (_match, name: string, fallback: string | undefined) => {
    const value = env[name];
    if (value !== undefined && value !== "") {
      // Escape the value for the surrounding JSON string: JSON.stringify
      // handles backslashes, quotes, and all control characters (\n, \r, \t,
      // \u0000-\u001f) so an env value can never break JSON parsing.
      return JSON.stringify(value).slice(1, -1);
    }
    if (fallback !== undefined) return fallback;
    missing.add(name);
    return "";
  });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ConfigError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Assert `value` is a non-empty string and return it narrowed to `string`.
 * Collapses the repeated `assert(typeof x === "string" && x.length > 0, ...)`
 * + later cast pattern into one call that both checks and narrows.
 */
function assertNonEmptyString(value: unknown, path: string): string {
  assert(typeof value === "string" && value.length > 0, `${path} must be a non-empty string`);
  return value;
}

/**
 * Assert `value` is a string (possibly empty) and return it narrowed. Used for
 * credentials that may legitimately be empty — "provider disabled until the
 * key is set" — where emptiness is a runtime skip decision, not a config error.
 */
function assertString(value: unknown, path: string): string {
  assert(typeof value === "string", `${path} must be a string`);
  return value;
}

/** Return `value` when it is a non-empty string, else `fallback`. */
function stringOrDefault(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

/**
 * A credentialed external URL must be https:// so the provider API key is not
 * sent over plaintext. http:// is allowed for an explicit localhost or the
 * loopback IP literals `127.0.0.1` / `[::1]` (local development against a
 * mock/proxy) — exactly the loopback forms `assertSafeExternalOrigin` permits.
 */
function isSecureExternalUrl(url: string): boolean {
  if (/^https:\/\//i.test(url)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(url);
}

// --- Per-section validators (each returns its typed slice of ProxyConfig) ---

function validateServer(raw: unknown): { host: string; port: number } {
  assert(isRecord(raw), "config.server must be an object");
  const host = assertNonEmptyString(raw.host, "config.server.host");
  // `0.0.0.0` binds every interface (incl. VPN/public). It's only appropriate
  // inside the container (compose publishes it on the LAN IP only). Warn if it
  // appears in the config's own host field; configFromText also surfaces this
  // as a load warning (status/config/doctor). Refusing the bind is the server
  // layer's responsibility.
  if (host === "0.0.0.0") {
    console.warn(
      "config.server.host is 0.0.0.0 (all interfaces). Prefer 127.0.0.1 or the LAN ${BIND_IP}; reserve 0.0.0.0 for the container, published only on BIND_IP by compose.",
    );
  }
  const { port } = raw;
  assert(
    typeof port === "number" && Number.isInteger(port) && port > 0 && port < 65536,
    "config.server.port must be an integer in (0, 65536)",
  );
  return { host, port };
}

/**
 * Validate inbound auth. Entries may legitimately resolve empty (e.g. bare
 * `${PROXY_INBOUND_KEY}` with the env var unset) — empties are filtered, and
 * when nothing remains an EPHEMERAL key is minted so `keys` is always non-empty
 * (every auth call site assumes at least one key) and auth is never bypassed:
 * `extractInboundCredential` can never produce "" so an empty key matches
 * nothing. Ephemeral-prefixed entries are runtime artifacts — stripped and
 * re-minted so a stale one from a GET round-trip never becomes a real key. The
 * shipped `.env.example` placeholder (`INBOUND_KEY_PLACEHOLDER`) is treated
 * the same way: leaving `PROXY_INBOUND_KEY` at the placeholder is equivalent
 * to not setting it, so a placeholder is never accepted as a real key.
 */
function validateInboundAuth(raw: unknown): InboundAuthConfig {
  assert(isRecord(raw), "config.inboundAuth must be an object");
  assert(Array.isArray(raw.keys), "config.inboundAuth.keys must be an array");
  const kept: string[] = [];
  for (const k of raw.keys) {
    assert(typeof k === "string", "config.inboundAuth.keys entry must be a string");
    if (k.length > 0 && k !== INBOUND_KEY_PLACEHOLDER && !isEphemeralInboundKey(k)) kept.push(k);
  }
  if (kept.length === 0) {
    return { keys: [generateEphemeralInboundKey()], ephemeralKey: true };
  }
  return { keys: kept };
}

function validateRegions(raw: unknown, primaryRegion: RegionKey): RegionConfig[] {
  assert(Array.isArray(raw) && raw.length > 0, "config.regions must be a non-empty array");
  const regions: RegionConfig[] = [];
  const seenKeys = new Set<string>();
  for (const r of raw) {
    assert(isRecord(r), "config.regions entries must be objects");
    assert(
      VALID_REGION_KEYS.includes(r.key as RegionKey),
      `config.regions[].key must be one of ${VALID_REGION_KEYS.join(", ")}`,
    );
    const awsRegion = assertNonEmptyString(r.awsRegion, "config.regions[].awsRegion");
    assert(!seenKeys.has(r.key as string), `config.regions has duplicate key: ${r.key}`);
    seenKeys.add(r.key as string);
    regions.push({ key: r.key as RegionKey, awsRegion });
  }
  assert(
    seenKeys.has(primaryRegion),
    `config.primaryRegion "${primaryRegion}" has no matching entry in config.regions`,
  );
  return regions;
}

function validateBedrockProvider(raw: unknown): BedrockProviderConfig {
  assert(isRecord(raw), "config.providers.bedrock must be an object");
  // Credential may be empty (=> Bedrock disabled; see BedrockProviderConfig).
  const credential = assertString(raw.credential, "config.providers.bedrock.credential");
  assert(isRecord(raw.hosts), "config.providers.bedrock.hosts must be an object");
  const converse = raw.hosts.converse;
  const mantle = raw.hosts.mantle;
  assert(
    typeof converse === "string" && converse.includes("{region}"),
    "config.providers.bedrock.hosts.converse must be a string containing {region}",
  );
  assert(
    typeof mantle === "string" && mantle.includes("{region}"),
    "config.providers.bedrock.hosts.mantle must be a string containing {region}",
  );
  // Control-plane host is optional; default to the standard Bedrock endpoint.
  const control = raw.hosts.control ?? DEFAULT_BEDROCK_HOSTS.control;
  assert(
    typeof control === "string" && control.includes("{region}"),
    "config.providers.bedrock.hosts.control must be a string containing {region}",
  );
  return { type: "bedrock", credential, hosts: { converse, mantle, control } };
}

const VALID_EXTERNAL_TYPES = ["anthropic", "openai"] as const;
const VALID_AUTH_STYLES: readonly ProviderAuthStyle[] = ["x-api-key", "bearer"];
const VALID_BILLING_MODES = ["token-plan", "payg"] as const;

/**
 * Validate one entry of a provider's `regions` map. Same missing-info policy as
 * the provider level: structural errors (non-record, non-string modelsUrl, bad
 * scheme, unknown placeholder, bad billingMode) are fatal; an empty-but-typed
 * field (e.g. workspaceId/modelsUrl after an unset `${VAR}` resolved empty)
 * yields a per-region `inactiveReason` so this region is skipped while sibling
 * regions keep working.
 */
function validateExternalProviderRegion(
  providerKey: string,
  regionKey: string,
  raw: unknown,
): ExternalProviderRegion {
  const where = `config.providers.${providerKey}.regions.${regionKey}`;
  assert(isRecord(raw), `${where} must be an object`);
  let inactiveReason: string | undefined;

  // Optional structural strings: a present non-string fails fast, never
  // silently ignored (an ignored workspaceId/region/basePath would change the
  // built origin without telling the operator).
  const hostTemplate =
    raw.hostTemplate === undefined
      ? undefined
      : assertString(raw.hostTemplate, `${where}.hostTemplate`);
  const basePath =
    raw.basePath === undefined ? undefined : assertString(raw.basePath, `${where}.basePath`);
  const workspaceId =
    raw.workspaceId === undefined
      ? undefined
      : assertString(raw.workspaceId, `${where}.workspaceId`);
  const region = raw.region === undefined ? undefined : assertString(raw.region, `${where}.region`);

  // modelsUrl is the region's discovery endpoint: required, secure — but an
  // EMPTY string (env ref resolved empty) deactivates just this region.
  const modelsUrl = assertString(raw.modelsUrl, `${where}.modelsUrl`);
  if (modelsUrl === "") {
    inactiveReason = `${where}.modelsUrl is empty (unset env ref?) — region inactive`;
  } else {
    assert(
      isSecureExternalUrl(modelsUrl),
      `${where}.modelsUrl must be an https:// discovery URL (http:// allowed only for localhost)`,
    );
  }

  if (hostTemplate !== undefined) {
    for (const match of hostTemplate.matchAll(/\{([^}]+)\}/g)) {
      const placeholder = match[1] as string;
      assert(
        placeholder === "workspaceId" || placeholder === "region",
        `${where}.hostTemplate has unknown placeholder {${placeholder}} (expected {workspaceId} or {region})`,
      );
      const value = placeholder === "workspaceId" ? workspaceId : region;
      assert(
        typeof value === "string",
        `${where}.${placeholder} must be a string (required by hostTemplate placeholder {${placeholder}})`,
      );
      if (value === "") {
        inactiveReason ??= `${where}.${placeholder} is empty (unset env ref?) — cannot build region host`;
      }
    }
  }

  // Region credential pool: an explicit `credentials` array (or a flat
  // `credential`) makes this region OWN a pool; ABSENT = inherit the provider
  // pool. A present-but-empty pool (unset env refs) deactivates the region.
  let credentials: readonly CredentialPoolEntry[] | undefined;
  if (raw.credentials !== undefined || raw.credential !== undefined) {
    let pool: CredentialPoolEntry[];
    if (raw.credentials !== undefined) {
      pool = validateCredentialPool(raw.credentials, `${where}.credentials`);
    } else {
      const flat = assertString(raw.credential, `${where}.credential`);
      pool = flat === "" ? [] : [{ credential: flat, label: DEFAULT_POOL_LABEL }];
    }
    if (pool.length === 0) {
      inactiveReason ??= `${where} credential pool is empty (unset env ref?) — region inactive`;
    }
    credentials = pool;
  }
  if (raw.billingMode !== undefined) {
    assert(
      VALID_BILLING_MODES.includes(raw.billingMode as (typeof VALID_BILLING_MODES)[number]),
      `${where}.billingMode must be one of ${VALID_BILLING_MODES.join(", ")}`,
    );
  }

  return {
    modelsUrl,
    ...(hostTemplate !== undefined ? { hostTemplate } : {}),
    ...(basePath !== undefined ? { basePath } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(region !== undefined ? { region } : {}),
    ...(credentials !== undefined ? { credentials } : {}),
    ...(credentials !== undefined && credentials.length > 0
      ? { credential: (credentials[0] as CredentialPoolEntry).credential }
      : {}),
    ...(raw.billingMode !== undefined
      ? { billingMode: raw.billingMode as "token-plan" | "payg" }
      : {}),
    ...(inactiveReason !== undefined ? { inactiveReason } : {}),
  };
}

/**
 * Validate an external provider. Structural errors (bad type/auth enums,
 * non-string credential, non-secure URL schemes, unknown hostTemplate
 * placeholders) stay fatal. MISSING INFO (empty workspaceId / modelsUrl /
 * baseUrl after an unset bare `${VAR}` resolved empty) sets `inactiveReason`
 * instead — the provider is skipped at discovery with that reason and routed
 * as a clean 404, never a boot crash. A `regions`-only provider (no baseUrl,
 * no hostTemplate) is valid: the regions carry the endpoints; provider-level
 * `modelsUrl` may then be absent.
 */
function validateExternalProvider(key: string, raw: unknown): ExternalProviderConfig {
  const where = `config.providers.${key}`;
  assert(isRecord(raw), `${where} must be an object`);
  const ptype = raw.type;
  assert(
    VALID_EXTERNAL_TYPES.includes(ptype as (typeof VALID_EXTERNAL_TYPES)[number]),
    `${where}.type must be one of ${VALID_EXTERNAL_TYPES.join(", ")}`,
  );
  const flatCredential =
    raw.credential === undefined ? "" : assertString(raw.credential, `${where}.credential`);
  const auth = raw.auth;
  assert(
    VALID_AUTH_STYLES.includes(auth as ProviderAuthStyle),
    `${where}.auth must be one of ${VALID_AUTH_STYLES.join(", ")}`,
  );

  // Credential pool: an input `credentials` array wins over the flat form; the
  // flat form normalizes to a one-entry "default" pool. Empty entries are
  // filtered; an entirely-empty pool deactivates the provider (appended AFTER
  // the host/URL reasons below so those stay first).
  const credentials: readonly CredentialPoolEntry[] =
    raw.credentials !== undefined
      ? validateCredentialPool(raw.credentials, `${where}.credentials`)
      : flatCredential === ""
        ? []
        : [{ credential: flatCredential, label: DEFAULT_POOL_LABEL }];

  // Optional structural strings: present non-string fails fast. `hostTemplate`
  // presence is tracked from the string value (the only shape that builds an
  // origin); `workspaceId`/`region` may be absent when no placeholder needs
  // them, but a wrong-typed value is always a config error.
  const hostTemplate =
    raw.hostTemplate === undefined
      ? undefined
      : assertString(raw.hostTemplate, `${where}.hostTemplate`);
  const basePath =
    raw.basePath === undefined ? undefined : assertString(raw.basePath, `${where}.basePath`);
  const workspaceId =
    raw.workspaceId === undefined
      ? undefined
      : assertString(raw.workspaceId, `${where}.workspaceId`);
  const region = raw.region === undefined ? undefined : assertString(raw.region, `${where}.region`);
  const baseUrlInput =
    raw.baseUrl === undefined ? undefined : assertString(raw.baseUrl, `${where}.baseUrl`);

  // Regions map: validate + PRESERVE (each region independently skippable).
  // Built on a null prototype so an operator-supplied key can never touch
  // Object.prototype; dangerous keys are rejected outright.
  let regions: Record<string, ExternalProviderRegion> | undefined;
  if (raw.regions !== undefined) {
    assert(isRecord(raw.regions), `${where}.regions must be an object`);
    const map: Record<string, ExternalProviderRegion> = Object.create(null);
    for (const [regionKey, rawRegion] of Object.entries(raw.regions)) {
      assertSafeMapKey(regionKey, `${where}.regions`);
      map[regionKey] = validateExternalProviderRegion(key, regionKey, rawRegion);
    }
    regions = map;
  }

  let inactiveReason: string | undefined;
  if (hostTemplate !== undefined) {
    // workspaceId must be a string; an EMPTY one (unset env ref) deactivates
    // the provider rather than silently substituting "" into the host.
    if (workspaceId === undefined) {
      throw new ConfigError(
        `${where}.workspaceId must be a string (required when hostTemplate is set)`,
      );
    }
    if (workspaceId === "") {
      inactiveReason ??= `${where}.workspaceId is empty (unset env ref?) — cannot build provider host`;
    }
    // Every {placeholder} in the template must be a known key (typo => fatal)
    // with a string value; an empty value deactivates the provider.
    for (const match of hostTemplate.matchAll(/\{([^}]+)\}/g)) {
      const placeholder = match[1] as string;
      assert(
        placeholder === "workspaceId" || placeholder === "region",
        `${where}.hostTemplate has unknown placeholder {${placeholder}} (expected {workspaceId} or {region})`,
      );
      const value = placeholder === "workspaceId" ? workspaceId : region;
      assert(
        typeof value === "string",
        `${where}.${placeholder} must be a string (required by hostTemplate placeholder {${placeholder}})`,
      );
      if (value === "") {
        inactiveReason ??= `${where}.${placeholder} is empty (unset env ref?) — cannot build provider host`;
      }
    }
  } else if (raw.baseUrl !== undefined || regions === undefined) {
    // Flat-endpoint provider (or one whose baseUrl is explicitly present):
    // a NON-EMPTY baseUrl must be a secure URL (structural); an empty/absent
    // one is missing info — fatal only for providers with no regions.
    const baseUrl = assertString(baseUrlInput, `${where}.baseUrl`);
    if (baseUrl === "") {
      if (regions === undefined) {
        inactiveReason ??= `${where}.baseUrl is empty (unset env ref?) — provider inactive`;
      }
    } else {
      assert(
        isSecureExternalUrl(baseUrl),
        `${where}.baseUrl must be an https:// URL (http:// allowed only for localhost)`,
      );
    }
  }

  // Provider-level modelsUrl: required for single-endpoint providers; may be
  // absent (=> "") for regions-only providers, where each region has its own.
  let modelsUrl = "";
  if (raw.modelsUrl !== undefined || regions === undefined) {
    modelsUrl = assertString(raw.modelsUrl, `${where}.modelsUrl`);
    if (modelsUrl === "") {
      inactiveReason ??= `${where}.modelsUrl is empty (unset env ref?) — provider inactive`;
    } else {
      assert(
        isSecureExternalUrl(modelsUrl),
        `${where}.modelsUrl must be an https:// discovery URL (http:// allowed only for localhost)`,
      );
    }
  }

  // Empty pool = missing info (all env refs unset) — deactivate, never fatal.
  if (credentials.length === 0) {
    inactiveReason ??= `${where} credential pool is empty (unset env ref?) — provider inactive`;
  }

  assert(
    raw.accountScoped === undefined || typeof raw.accountScoped === "boolean",
    `${where}.accountScoped must be a boolean`,
  );
  // countTokens / strictTools are per-type switches, read only on one translation
  // path (router.ts: countTokens for type "anthropic", strictTools for type
  // "openai"). Assert their TYPE the same way accountScoped is, so a quoted
  // "true" fails fast instead of validating and silently disabling the feature.
  assert(
    raw.countTokens === undefined || typeof raw.countTokens === "boolean",
    `${where}.countTokens must be a boolean`,
  );
  assert(
    raw.strictTools === undefined || typeof raw.strictTools === "boolean",
    `${where}.strictTools must be a boolean`,
  );
  assert(
    raw.passthroughOutputConfig === undefined || typeof raw.passthroughOutputConfig === "boolean",
    `${where}.passthroughOutputConfig must be a boolean`,
  );
  assert(
    raw.mapThinkingDisabledToLow === undefined || typeof raw.mapThinkingDisabledToLow === "boolean",
    `${where}.mapThinkingDisabledToLow must be a boolean`,
  );
  assert(
    raw.sanitizeUnsupportedServerTools === undefined ||
      typeof raw.sanitizeUnsupportedServerTools === "boolean",
    `${where}.sanitizeUnsupportedServerTools must be a boolean`,
  );
  assert(
    raw.defaultOutputConfigEffort === undefined ||
      VALID_OUTPUT_CONFIG_EFFORTS.includes(raw.defaultOutputConfigEffort as OutputConfigEffort),
    `${where}.defaultOutputConfigEffort must be one of ${VALID_OUTPUT_CONFIG_EFFORTS.join(", ")}`,
  );

  const zaiWire =
    raw.zaiWire === undefined ? undefined : validateZaiWire(raw.zaiWire, `${where}.zaiWire`);
  const contextWindows =
    raw.contextWindows === undefined
      ? undefined
      : validateContextWindows(raw.contextWindows, `${where}.contextWindows`);

  return {
    type: ptype as "anthropic" | "openai",
    credential: credentials.length > 0 ? (credentials[0] as CredentialPoolEntry).credential : "",
    credentials,
    auth: auth as ProviderAuthStyle,
    baseUrl: (baseUrlInput ?? "").replace(/\/+$/, ""),
    ...(hostTemplate !== undefined ? { hostTemplate } : {}),
    ...(basePath !== undefined ? { basePath } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(region !== undefined ? { region } : {}),
    countTokens: raw.countTokens === true,
    ...(raw.strictTools === true ? { strictTools: true } : {}),
    ...(raw.passthroughOutputConfig === true ? { passthroughOutputConfig: true } : {}),
    ...(raw.mapThinkingDisabledToLow === true ? { mapThinkingDisabledToLow: true } : {}),
    ...(raw.sanitizeUnsupportedServerTools === true
      ? { sanitizeUnsupportedServerTools: true }
      : {}),
    ...(raw.defaultOutputConfigEffort !== undefined
      ? { defaultOutputConfigEffort: raw.defaultOutputConfigEffort as OutputConfigEffort }
      : {}),
    ...(raw.accountScoped === true ? { accountScoped: true } : {}),
    ...(zaiWire !== undefined ? { zaiWire } : {}),
    ...(contextWindows !== undefined && contextWindows.length > 0 ? { contextWindows } : {}),
    modelsUrl,
    ...(regions !== undefined ? { regions } : {}),
    ...(inactiveReason !== undefined ? { inactiveReason } : {}),
  };
}

function validateExternalProviders(
  providers: Record<string, unknown>,
): Record<string, ExternalProviderConfig> {
  const external: Record<string, ExternalProviderConfig> = Object.create(null);
  for (const [key, rawProvider] of Object.entries(providers)) {
    if (key === "bedrock") continue;
    assertSafeMapKey(key, "config.providers");
    external[key] = validateExternalProvider(key, rawProvider);
  }
  return external;
}

/**
 * Validate the optional `chatPage` block. Absent → disabled (unchanged
 * default); a present block must be an object whose `enabled`, when present,
 * is a boolean — a wrong type fails fast instead of silently coercing false.
 */
function validateChatPage(raw: unknown): ChatPageConfig {
  if (raw === undefined) return { enabled: false };
  assert(isRecord(raw), "config.chatPage must be an object");
  assert(
    raw.enabled === undefined || typeof raw.enabled === "boolean",
    "config.chatPage.enabled must be a boolean",
  );
  return { enabled: raw.enabled === true };
}

function validateLogging(raw: unknown): LoggingConfig {
  assert(raw === undefined || isRecord(raw), "config.logging must be an object");
  const rawLogging: Record<string, unknown> = isRecord(raw) ? raw : {};
  assert(
    rawLogging.enabled === undefined || typeof rawLogging.enabled === "boolean",
    "config.logging.enabled must be a boolean",
  );
  const rawTimeout = rawLogging.captureTimeoutMs;
  const captureTimeoutMs =
    typeof rawTimeout === "number" && Number.isInteger(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : DEFAULT_LOG_CAPTURE_TIMEOUT_MS;
  const rawCompression = isRecord(rawLogging.compression) ? rawLogging.compression : {};
  const rawMinAge = rawCompression.minAgeMinutes;
  const rawCapture = isRecord(rawLogging.capture) ? rawLogging.capture : {};
  // Bounded integer option: an absent/invalid value falls back to `dflt`.
  const intOption = (
    v: unknown,
    dflt: number,
    min: number,
    max = Number.MAX_SAFE_INTEGER,
  ): number => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : dflt);
  return {
    enabled: rawLogging.enabled === true,
    dir: stringOrDefault(rawLogging.dir, "./logs"),
    systemDir: stringOrDefault(rawLogging.systemDir, "system"),
    sessionDir: stringOrDefault(rawLogging.sessionDir, "sessions"),
    captureTimeoutMs,
    compression: {
      enabled: rawCompression.enabled !== false,
      minAgeMinutes:
        typeof rawMinAge === "number" && Number.isInteger(rawMinAge) && rawMinAge >= 0
          ? rawMinAge
          : DEFAULT_LOG_COMPRESSION.minAgeMinutes,
    },
    capture: {
      systemPrompts:
        typeof rawCapture.systemPrompts === "boolean"
          ? rawCapture.systemPrompts
          : DEFAULT_LOG_CAPTURE.systemPrompts,
      chatTurns:
        typeof rawCapture.chatTurns === "boolean"
          ? rawCapture.chatTurns
          : DEFAULT_LOG_CAPTURE.chatTurns,
      upstreamErrors:
        typeof rawCapture.upstreamErrors === "boolean"
          ? rawCapture.upstreamErrors
          : DEFAULT_LOG_CAPTURE.upstreamErrors,
    },
    retentionDays: intOption(rawLogging.retentionDays, DEFAULT_LOG_RETENTION_DAYS, 0),
    maxTurnBytes: intOption(rawLogging.maxTurnBytes, DEFAULT_LOG_MAX_TURN_BYTES, 1),
    inFlightBudgetBytes: intOption(
      rawLogging.inFlightBudgetBytes,
      DEFAULT_LOG_IN_FLIGHT_BUDGET_BYTES,
      1,
    ),
    indexFlushMs: intOption(rawLogging.indexFlushMs, DEFAULT_LOG_INDEX_FLUSH_MS, 1),
    // zstd levels are 1..22; anything else would throw at compress time.
    zstdLevel: intOption(rawLogging.zstdLevel, DEFAULT_LOG_ZSTD_LEVEL, 1, 22),
  };
}

/**
 * Validate the optional `virtualModels` block (docs/VIRTUAL_MODELS.md). Missing-info
 * tolerant: an entry is DROPPED (not fatal) when it is not a string, fails
 * `parseCanonicalId`, or nests a `virtual.` id; a tier left empty is dropped;
 * an emptied block returns undefined. Config order is preserved verbatim —
 * availability filtering happens at routing time, never here (a UI save must
 * not shrink tiers).
 */
function validateVirtualModels(
  raw: unknown,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (raw === undefined) return undefined;
  assert(isRecord(raw), "config.virtualModels must be an object");
  const out: Record<string, readonly string[]> = Object.create(null);
  for (const [tier, entries] of Object.entries(raw)) {
    assertSafeMapKey(tier, "config.virtualModels");
    assert(Array.isArray(entries), `config.virtualModels["${tier}"] must be an array`);
    const kept: string[] = [];
    for (const entry of entries) {
      if (typeof entry !== "string") continue;
      let parsed: CanonicalId;
      try {
        parsed = parseCanonicalId(entry);
      } catch {
        continue;
      }
      if (parsed.provider === "virtual") continue; // no nested tiers
      kept.push(entry);
    }
    if (kept.length > 0) out[tier] = kept;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validate the optional `experiments` block (tier name → candidate canonical
 * id → weight). STRUCTURAL type errors fail fast (non-object block/weights,
 * non-number weight). SEMANTIC problems degrade with a load warning (see
 * {@link droppedExperimentWarnings}): an unknown tier, a candidate that is
 * not one of the tier's configured ids, a negative/non-integer weight, or a
 * tier with no positive weight is dropped — the rest of the block (and the
 * boot) proceeds. Zero weights are kept (they serialize round-trip) but
 * never arm a session.
 */
function validateExperiments(
  raw: unknown,
  virtualModels: Readonly<Record<string, readonly string[]>> | undefined,
): Readonly<Record<string, Readonly<Record<string, number>>>> | undefined {
  if (raw === undefined) return undefined;
  assert(isRecord(raw), "config.experiments must be an object");
  const out: Record<string, Record<string, number>> = Object.create(null);
  for (const [tier, weightsRaw] of Object.entries(raw)) {
    assertSafeMapKey(tier, "config.experiments");
    assert(isRecord(weightsRaw), `config.experiments["${tier}"] must be an object`);
    const candidates = virtualModels?.[tier];
    if (candidates === undefined) continue; // unknown tier — dropped (warned at load)
    const kept: Record<string, number> = Object.create(null);
    let hasPositive = false;
    for (const [candidate, weight] of Object.entries(weightsRaw)) {
      assertSafeMapKey(candidate, `config.experiments["${tier}"]`);
      assert(
        typeof weight === "number",
        `config.experiments["${tier}"]["${candidate}"] must be a number`,
      );
      if (!candidates.includes(candidate)) continue; // unknown candidate — dropped
      if (!Number.isInteger(weight) || weight < 0) continue; // invalid weight — dropped
      kept[candidate] = weight;
      if (weight > 0) hasPositive = true;
    }
    if (hasPositive) out[tier] = kept;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validate `maxFailoverAttempts`: absent → default; otherwise a positive
 * integer (bounded to 16 so a typo can't turn one request into an unbounded
 * retry storm).
 */
function validateMaxFailoverAttempts(raw: unknown): number {
  if (raw === undefined) return DEFAULT_FAILOVER_ATTEMPTS;
  assert(
    typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 16,
    "config.maxFailoverAttempts must be an integer in [1, 16]",
  );
  return raw;
}

/**
 * Validate the optional `tokenOptimization` block. Absent block → undefined
 * (disabled, nothing serialized). A present block is normalized over
 * {@link DEFAULT_TOKEN_OPTIMIZATION}; wrong types / non-integer or negative
 * numbers are STRUCTURAL errors and fail fast. The A/B experiment weights
 * (`experimentActiveWeight` / `experimentControlWeight`) are optional
 * non-negative integers: absent stays absent (no experiment, byte-identical
 * round-trip); zero is kept and never arms; the all-zero / set-but-disabled
 * cases degrade with a load warning (see {@link tokenOptimizationWarnings}).
 */
function validateTokenOptimization(raw: unknown): TokenOptimizationConfig | undefined {
  if (raw === undefined) return undefined;
  assert(isRecord(raw), "config.tokenOptimization must be an object");
  const boolField = (name: string, dflt: boolean): boolean => {
    const v = (raw as Record<string, unknown>)[name];
    assert(
      v === undefined || typeof v === "boolean",
      `config.tokenOptimization.${name} must be a boolean`,
    );
    return v === undefined ? dflt : v;
  };
  const intField = (name: string, dflt: number, min: number): number => {
    const v = (raw as Record<string, unknown>)[name];
    if (v === undefined) return dflt;
    assert(
      typeof v === "number" && Number.isInteger(v) && v >= min,
      `config.tokenOptimization.${name} must be an integer >= ${min}`,
    );
    return v;
  };
  const weightField = (name: string): number | undefined => {
    const v = (raw as Record<string, unknown>)[name];
    if (v === undefined) return undefined;
    assert(
      typeof v === "number" && Number.isInteger(v) && v >= 0,
      `config.tokenOptimization.${name} must be a non-negative integer`,
    );
    return v;
  };
  const experimentActiveWeight = weightField("experimentActiveWeight");
  const experimentControlWeight = weightField("experimentControlWeight");
  return {
    enabled: boolField("enabled", DEFAULT_TOKEN_OPTIMIZATION.enabled),
    compactAboveTokens: intField(
      "compactAboveTokens",
      DEFAULT_TOKEN_OPTIMIZATION.compactAboveTokens,
      1,
    ),
    keepRecentAssistantTurns: intField(
      "keepRecentAssistantTurns",
      DEFAULT_TOKEN_OPTIMIZATION.keepRecentAssistantTurns,
      0,
    ),
    pruneOldToolResults: boolField(
      "pruneOldToolResults",
      DEFAULT_TOKEN_OPTIMIZATION.pruneOldToolResults,
    ),
    maxOldToolResultChars: intField(
      "maxOldToolResultChars",
      DEFAULT_TOKEN_OPTIMIZATION.maxOldToolResultChars,
      0,
    ),
    stripOldThinking: boolField("stripOldThinking", DEFAULT_TOKEN_OPTIMIZATION.stripOldThinking),
    ...(experimentActiveWeight !== undefined ? { experimentActiveWeight } : {}),
    ...(experimentControlWeight !== undefined ? { experimentControlWeight } : {}),
  };
}

/**
 * Load warnings for the token-optimizer A/B knobs (non-fatal; surfaced in
 * `loadWarnings` like {@link droppedExperimentWarnings}): weights set while
 * the optimizer is `enabled: false` are never read, and an experiment whose
 * weights are all zero can never draw a control arm (every session runs
 * active) — both are reported so an operator does not believe an experiment
 * is running when it is not.
 */
function tokenOptimizationWarnings(config: ProxyConfig): string[] {
  const block = config.tokenOptimization;
  if (block === undefined) return [];
  const set = [
    block.experimentActiveWeight !== undefined ? "experimentActiveWeight" : null,
    block.experimentControlWeight !== undefined ? "experimentControlWeight" : null,
  ].filter((name): name is string => name !== null);
  if (set.length === 0) return [];
  const warnings: string[] = [];
  if (!block.enabled) {
    warnings.push(
      `tokenOptimization.${set.join("/")} is set but ignored while tokenOptimization.enabled is false (the A/B experiment is only read when the optimizer is enabled)`,
    );
  }
  if ((block.experimentActiveWeight ?? 0) === 0 && (block.experimentControlWeight ?? 0) === 0) {
    warnings.push(
      "tokenOptimization experiment weights are all zero — no arm can be selected; the optimizer runs active for every session",
    );
  }
  return warnings;
}

/** Validate a parsed object into a typed, frozen ProxyConfig. */
export function validateConfig(raw: unknown): ProxyConfig {
  assert(isRecord(raw), "Config root must be an object");

  const server = validateServer(raw.server);
  const inboundAuth = validateInboundAuth(raw.inboundAuth);

  assert(
    VALID_REGION_KEYS.includes(raw.primaryRegion as RegionKey),
    `config.primaryRegion must be one of ${VALID_REGION_KEYS.join(", ")}`,
  );
  const primaryRegion = raw.primaryRegion as RegionKey;

  assert(
    VALID_PROFILE_PREFERENCES.includes(raw.profilePreference as ProfilePreference),
    `config.profilePreference must be one of ${VALID_PROFILE_PREFERENCES.join(", ")}`,
  );

  // refreshIntervalMinutes — bounded so a typo (e.g. 600000) can't effectively
  // disable refresh, and 0/negative can't produce a hot-spin interval.
  assert(
    typeof raw.refreshIntervalMinutes === "number" &&
      Number.isFinite(raw.refreshIntervalMinutes) &&
      raw.refreshIntervalMinutes >= 1 &&
      raw.refreshIntervalMinutes <= 1440,
    "config.refreshIntervalMinutes must be a number in [1, 1440]",
  );

  assert(
    typeof raw.claudeFallbackToMantle === "boolean",
    "config.claudeFallbackToMantle must be a boolean",
  );

  const regions = validateRegions(raw.regions, primaryRegion);

  assert(isRecord(raw.providers), "config.providers must be an object");
  // An absent bedrock block disables Bedrock (external providers only).
  const bedrock =
    raw.providers.bedrock === undefined
      ? undefined
      : validateBedrockProvider(raw.providers.bedrock);
  const external = validateExternalProviders(raw.providers);
  const virtualModels = validateVirtualModels(raw.virtualModels);
  const experiments = validateExperiments(raw.experiments, virtualModels);

  assert(
    raw.stickySessions === undefined || typeof raw.stickySessions === "boolean",
    "config.stickySessions must be a boolean",
  );
  assert(
    raw.servingChangePing === undefined || typeof raw.servingChangePing === "boolean",
    "config.servingChangePing must be a boolean",
  );
  const chatPage = validateChatPage(raw.chatPage);
  const tokenOptimization = validateTokenOptimization(raw.tokenOptimization);

  const config: ProxyConfig = {
    server,
    inboundAuth,
    primaryRegion,
    profilePreference: raw.profilePreference as ProfilePreference,
    refreshIntervalMinutes: raw.refreshIntervalMinutes,
    claudeFallbackToMantle: raw.claudeFallbackToMantle,
    regions,
    providers: { ...(bedrock ? { bedrock } : {}), external },
    logging: validateLogging(raw.logging),
    chatPage,
    limits: validateLimits(raw.limits),
    maxFailoverAttempts: validateMaxFailoverAttempts(raw.maxFailoverAttempts),
    servingChangePing: raw.servingChangePing === true,
    // Sticky affinity defaults ON; only an explicit `false` disables it.
    stickySessions: raw.stickySessions !== false,
    ...(tokenOptimization !== undefined ? { tokenOptimization } : {}),
    ...(virtualModels !== undefined ? { virtualModels } : {}),
    ...(experiments !== undefined ? { experiments } : {}),
  };
  return Object.freeze(config);
}

/**
 * Validate the optional `limits` block (SEC-4). Absent block or absent field
 * falls back to `DEFAULT_REQUEST_LIMITS`. Each provided value must be a positive
 * integer.
 */
function validateLimits(raw: unknown): RequestLimits {
  if (raw === undefined) return DEFAULT_REQUEST_LIMITS;
  assert(isRecord(raw), "config.limits must be an object");
  const pos = (v: unknown, name: string, dflt: number): number => {
    if (v === undefined) return dflt;
    assert(
      typeof v === "number" && Number.isInteger(v) && v > 0,
      `config.limits.${name} must be a positive integer`,
    );
    return v;
  };
  return {
    maxMessages: pos(raw.maxMessages, "maxMessages", DEFAULT_REQUEST_LIMITS.maxMessages),
    maxContentBlocksPerMessage: pos(
      raw.maxContentBlocksPerMessage,
      "maxContentBlocksPerMessage",
      DEFAULT_REQUEST_LIMITS.maxContentBlocksPerMessage,
    ),
    maxTools: pos(raw.maxTools, "maxTools", DEFAULT_REQUEST_LIMITS.maxTools),
  };
}

/** Resolve a concrete AWS region for a region key. */
export function awsRegionForKey(config: ProxyConfig, key: RegionKey): string {
  const match = config.regions.find((r) => r.key === key);
  if (!match) throw new ConfigError(`No AWS region configured for key "${key}"`);
  return match.awsRegion;
}

/**
 * Map a canonical-id profilePrefix to a concrete AWS region (DESIGN §5.2).
 * "global" resolves to the configured primary region.
 */
export function awsRegionForPrefix(config: ProxyConfig, profilePrefix: string): string {
  if (profilePrefix === "global") return awsRegionForKey(config, config.primaryRegion);
  if (profilePrefix === "us" || profilePrefix === "eu") {
    return awsRegionForKey(config, profilePrefix);
  }
  throw new ConfigError(`Unknown profilePrefix "${profilePrefix}" (expected global | us | eu)`);
}

/** Substitute {region} in a templated host string. */
export function hostForRegion(template: string, awsRegion: string): string {
  return template.replaceAll("{region}", awsRegion);
}

/**
 * Shared load body: interpolate → parse → validate. Bare `${VAR}` refs whose
 * env var is unset/empty resolve to "" and land in `missing` (the caller
 * decides how to surface them). Structural errors still throw.
 */
async function configFromText(
  rawText: string,
  env: Record<string, string | undefined>,
  missing: Set<string>,
  sourceLabel: string,
): Promise<ProxyConfig> {
  const interpolated = interpolateEnv(stripJsonComments(rawText), env, missing);
  let parsed: unknown;
  try {
    parsed = JSON.parse(interpolated);
  } catch (err) {
    throw new ConfigError(`${sourceLabel} is not valid JSON after processing`, { cause: err });
  }
  const validated = validateConfig(parsed);
  const vmWarnings = droppedVirtualEntryWarnings(parsed, validated);
  for (const w of vmWarnings) console.warn(`config: ${w}`);
  // A per-type provider field set on the wrong `type` validates but is NEVER
  // read (router.ts wires each field per-type) — report each so an operator
  // does not believe a feature is on when it never runs. Non-fatal: the repo
  // degrades rather than fails on misplaced info.
  const misplaced = misplacedProviderFieldWarnings(validated);
  for (const w of misplaced) console.warn(`config: ${w}`);
  const expWarnings = droppedExperimentWarnings(parsed, validated);
  for (const w of expWarnings) console.warn(`config: ${w}`);
  const optimizerWarnings = tokenOptimizationWarnings(validated);
  for (const w of optimizerWarnings) console.warn(`config: ${w}`);
  // The 0.0.0.0 bind warning was already logged by validateServer; it is
  // surfaced here too so /status.json, /api/config/status, and doctor see it.
  const hostWarnings = serverHostWarnings(validated);
  const warnings = [
    ...(missing.size > 0 ? [...missing].sort() : []),
    ...hostWarnings,
    ...misplaced,
    ...expWarnings,
    ...optimizerWarnings,
    ...vmWarnings,
  ];
  if (missing.size > 0) {
    const names = [...missing].sort().join(", ");
    console.warn(`config: unset env var(s) resolved empty: ${names}`);
  }
  if (warnings.length > 0) {
    return Object.freeze({ ...validated, loadWarnings: warnings });
  }
  return validated;
}

/** Load warning for a config whose server.host binds every interface. */
function serverHostWarnings(config: ProxyConfig): string[] {
  return config.server.host === "0.0.0.0"
    ? [
        "server.host is 0.0.0.0 (binds all network interfaces) — prefer 127.0.0.1 or ${BIND_IP}; reserve 0.0.0.0 for the container",
      ]
    : [];
}

/**
 * Report provider fields that are read by exactly one provider `type` and were
 * set on a provider of a different type — they validate but are silently
 * ignored (see `router.ts`: `countTokens` is wired only for type "anthropic";
 * `strictTools` and `zaiWire` only for type "openai"). Returns one message per
 * misplaced field naming the field, the provider, and the reason. Emitted as
 * load warnings (non-fatal) by {@link configFromText}, so they surface in
 * /status.json, /api/config/status, and doctor.
 */
function misplacedProviderFieldWarnings(config: ProxyConfig): string[] {
  const warnings: string[] = [];
  for (const [key, p] of Object.entries(config.providers.external)) {
    if (p.type !== "openai" && p.zaiWire !== undefined) {
      warnings.push(
        `providers.${key}.zaiWire is set but ignored on a type "${p.type}" provider (zaiWire is only read for type "openai")`,
      );
    }
    if (p.type !== "openai" && p.strictTools === true) {
      warnings.push(
        `providers.${key}.strictTools is set but ignored on a type "${p.type}" provider (strictTools is only read for type "openai")`,
      );
    }
    if (p.type !== "anthropic" && p.countTokens === true) {
      warnings.push(
        `providers.${key}.countTokens is set but ignored on a type "${p.type}" provider (countTokens is only read for type "anthropic")`,
      );
    }
    if (p.type !== "anthropic" && p.passthroughOutputConfig === true) {
      warnings.push(
        `providers.${key}.passthroughOutputConfig is set but ignored on a type "${p.type}" provider (passthroughOutputConfig is only read for type "anthropic")`,
      );
    }
    if (p.type !== "anthropic" && p.mapThinkingDisabledToLow === true) {
      warnings.push(
        `providers.${key}.mapThinkingDisabledToLow is set but ignored on a type "${p.type}" provider (mapThinkingDisabledToLow is only read for type "anthropic")`,
      );
    } else if (
      p.type === "anthropic" &&
      p.mapThinkingDisabledToLow === true &&
      p.passthroughOutputConfig !== true
    ) {
      warnings.push(
        `providers.${key}.mapThinkingDisabledToLow is set but ignored (it is only read for type "anthropic" providers with passthroughOutputConfig: true)`,
      );
    }
    if (p.type !== "anthropic" && p.sanitizeUnsupportedServerTools === true) {
      warnings.push(
        `providers.${key}.sanitizeUnsupportedServerTools is set but ignored on a type "${p.type}" provider (sanitizeUnsupportedServerTools is only read for type "anthropic")`,
      );
    }
    if (
      p.defaultOutputConfigEffort !== undefined &&
      !(p.type === "anthropic" && p.passthroughOutputConfig === true)
    ) {
      warnings.push(
        `providers.${key}.defaultOutputConfigEffort is set but ignored (it is only read for type "anthropic" providers with passthroughOutputConfig: true)`,
      );
    }
  }
  return warnings;
}

/**
 * Load warnings for virtualModels entries dropped by validation — unparseable
 * ids, nested `virtual.` tiers, non-strings (load-time only; validateConfig
 * stays warning-free). Returned so configFromText both logs them and surfaces
 * them in `loadWarnings` (/status.json, /api/config/status, doctor). The root
 * cause of an empty-after-interpolation entry is already covered by the
 * missing-env warning.
 */
function droppedVirtualEntryWarnings(parsed: unknown, validated: ProxyConfig): string[] {
  if (!isRecord(parsed) || !isRecord(parsed.virtualModels)) return [];
  const warnings: string[] = [];
  for (const [tier, entries] of Object.entries(parsed.virtualModels)) {
    if (!Array.isArray(entries)) continue; // structural — validateConfig already threw
    const kept = validated.virtualModels?.[tier] ?? [];
    for (const entry of entries) {
      if (typeof entry === "string" && kept.includes(entry)) continue;
      const label = typeof entry === "string" ? `"${entry}"` : JSON.stringify(entry);
      warnings.push(`virtualModels["${tier}"] dropped unusable entry ${label}`);
    }
  }
  return warnings;
}

/**
 * Load warnings for `experiments` entries dropped by validation (unknown
 * tier, unknown/invalid candidate entry, tier with no positive weight) —
 * mirrors {@link warnDroppedVirtualEntries}, but also lands in `loadWarnings`
 * so it surfaces in /status.json, /api/config/status, and doctor.
 */
function droppedExperimentWarnings(parsed: unknown, validated: ProxyConfig): string[] {
  if (!isRecord(parsed) || !isRecord(parsed.experiments)) return [];
  const warnings: string[] = [];
  for (const [tier, weightsRaw] of Object.entries(parsed.experiments)) {
    if (!isRecord(weightsRaw)) continue; // structural — validateConfig already threw
    if (validated.virtualModels?.[tier] === undefined) {
      warnings.push(`experiments["${tier}"] dropped — unknown virtual tier`);
      continue;
    }
    const kept = validated.experiments?.[tier];
    if (kept === undefined) {
      warnings.push(`experiments["${tier}"] dropped — no valid positive weights`);
      continue;
    }
    for (const candidate of Object.keys(weightsRaw)) {
      if (!(candidate in kept)) {
        warnings.push(
          `experiments["${tier}"] dropped entry "${candidate}" — not a tier candidate or invalid weight`,
        );
      }
    }
  }
  return warnings;
}

/**
 * Load, interpolate, and validate config from a JSONC file. Strict: a missing
 * file throws (callers wanting boot resilience use {@link loadConfigResilient}
 * instead). Missing env info is non-fatal — see {@link configFromText}.
 * @param path Path to the config file.
 * @param env  Environment used for ${ENV} interpolation (defaults to Bun.env).
 */
export async function loadConfig(
  path: string,
  env: Record<string, string | undefined> = Bun.env,
): Promise<ProxyConfig> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new ConfigError(`Config file not found: ${path}`);
  }
  return configFromText(await file.text(), env, new Set(), `Config file ${path}`);
}

/**
 * Last-resort raw config for {@link loadConfigResilient}: boots a zero-provider
 * proxy (Bedrock absent ⇒ disabled; no external providers) with logging off
 * (a read-only filesystem must not add a fatal path) and NO inbound key —
 * validation mints an ephemeral one. Exported for tests.
 */
export const DEFAULT_CONFIG_RAW: Record<string, unknown> = Object.freeze({
  server: Object.freeze({ host: "127.0.0.1", port: 8787 }),
  inboundAuth: Object.freeze({ keys: Object.freeze([]) }),
  primaryRegion: "us",
  profilePreference: "global",
  refreshIntervalMinutes: 60,
  claudeFallbackToMantle: false,
  regions: Object.freeze([Object.freeze({ key: "us", awsRegion: "us-east-1" })]),
  providers: Object.freeze({}),
  logging: Object.freeze({ enabled: false }),
  chatPage: Object.freeze({ enabled: true }),
});

/** Which fallback tier {@link loadConfigResilient} served a config from. */
export type ConfigBootSource = "file" | "copied-example" | "example-memory" | "default";

/** stat() a path without throwing; undefined when absent (or stat itself fails). */
function statFile(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

export interface ResilientConfigLoad {
  readonly config: ProxyConfig;
  readonly source: ConfigBootSource;
}

/**
 * Boot-resilient config load — the server's entry point. Never fails for
 * missing files or missing environment info; only structural errors in an
 * EXISTING config file propagate (a broken operator edit should still be loud).
 *
 * Tiers, in order: the config file itself → copy config.example.jsonc next to
 * it (best effort, skipped on read-only fs / directory at the path) → the
 * example in memory → {@link DEFAULT_CONFIG_RAW} (zero providers).
 *
 * A DIRECTORY at `path` is the Docker bind-mount artifact (compose creates one
 * when the host file is missing) — never written through; reported so the
 * operator can fix it host-side.
 */
export async function loadConfigResilient(
  path: string,
  env: Record<string, string | undefined> = Bun.env,
): Promise<ResilientConfigLoad> {
  const stat = statFile(path);
  if (stat?.isFile()) {
    return { config: await loadConfig(path, env), source: "file" };
  }

  if (stat?.isDirectory()) {
    console.warn(
      `config: ${path} is a directory (Docker bind-mount artifact? delete it on the host and re-create the file) — not writing through it`,
    );
  } else {
    console.warn(`config: ${path} not found`);
  }

  const examplePath = join(dirname(path), "config.example.jsonc");
  if (statFile(examplePath)?.isFile()) {
    const exampleText = await Bun.file(examplePath).text();
    // Best-effort seed so the next boot (and the CLI) find a real file; a
    // read-only fs or a directory at `path` just falls back to in-memory.
    if (!stat) {
      try {
        copyFileSync(examplePath, path);
        console.warn(`config: created ${path} from config.example.jsonc`);
        return { config: await loadConfig(path, env), source: "copied-example" };
      } catch {
        console.warn(`config: could not create ${path} from example — loading example in memory`);
      }
    }
    console.warn("config: loading config.example.jsonc in memory (no file written)");
    const config = await configFromText(exampleText, env, new Set(), "config.example.jsonc");
    return { config, source: "example-memory" };
  }

  console.warn("config: no config file or example found — booting a minimal built-in config");
  return { config: validateConfig(DEFAULT_CONFIG_RAW), source: "default" };
}

/**
 * Build a reverse map from an env value to its `${VAR}` reference, for secret-
 * preserving serialization. Only vars with a unique, non-empty value are
 * included (ambiguous shared values are skipped to avoid mis-substitution).
 * Longer values first so the most specific match wins during replacement.
 */
function buildEnvRefMap(env: Record<string, string | undefined>): [string, string][] {
  const byValue = new Map<string, string[]>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    const list = byValue.get(value) ?? [];
    list.push(name);
    byValue.set(value, list);
  }
  const pairs: [string, string][] = [];
  for (const [value, names] of byValue) {
    if (names.length === 1) pairs.push([value, `\${${names[0]}}`]);
  }
  // Replace longer literals first (avoids partial shadowing).
  pairs.sort((a, b) => b[0].length - a[0].length);
  return pairs;
}

/**
 * Restore a single-value field: if the whole string exactly equals a known env
 * value, return its `${VAR}` reference. Exact-match is safe even for short
 * values (no substring collisions). Used for credential / workspaceId / keys.
 */
function restoreExact(s: string, refs: [string, string][]): string {
  for (const [value, ref] of refs) {
    if (s === value) return ref;
  }
  return s;
}

/** A value eligible for component-boundary restoration: one plain URL token
 *  (letters, digits, `_`, `-`) — never a scheme, domain, path, or query
 *  syntax, so it can only ever match a whole host label / path segment /
 *  query value, never an arbitrary literal URL substring. */
const EMBEDDABLE_ENV_VALUE = /^[A-Za-z0-9_-]+$/;

/**
 * Restore composite fields (e.g. a modelsUrl that embeds `${WORKSPACE_ID}`)
 * by replacing known env values with their refs ONLY at URL component
 * boundaries: the value must be a single plain token >= 8 chars and must be
 * delimited by URL separators (` . : / @ ? & = `) or string edges. This stops
 * a literal URL substring from being rewritten into `${VAR}` (an env value
 * like `api.example` or a fragment inside a longer token is ignored).
 *
 * Limitation: provenance is not recorded, so a literal URL component that
 * happens to exactly equal an env value is indistinguishable from an
 * env-sourced one and is still restored; env values containing URL syntax
 * (dots, slashes, etc.) are left literal (never restored).
 */
function restoreEmbedded(s: string, refs: [string, string][]): string {
  let out = s;
  for (const [value, ref] of refs) {
    if (value.length < 8 || !EMBEDDABLE_ENV_VALUE.test(value) || !out.includes(value)) continue;
    const pattern = new RegExp(`(^|[.:/@?&=])${value}(?=$|[.:/@?#&=])`, "g");
    out = out.replace(pattern, (_match, prefix: string) => `${prefix}${ref}`);
  }
  return out;
}

/**
 * Serialize a validated ProxyConfig back to the raw config-file object shape.
 *
 * When `env` is provided, credential / workspaceId / inbound keys that came from
 * `${ENV}` interpolation are written back as their `${VAR}` references instead
 * of the resolved literal secret (exact-match), and composite fields like
 * modelsUrl have embedded env values restored — so a UI save preserves
 * env-driven config and never persists a secret meant to live in the
 * environment. Values not sourced from env are written literally (LAN pod).
 */
export function serializeConfig(
  config: ProxyConfig,
  env?: Record<string, string | undefined>,
): Record<string, unknown> {
  const refs = env ? buildEnvRefMap(env) : [];
  const exact = (s: string): string => (refs.length ? restoreExact(s, refs) : s);
  const embed = (s: string): string => (refs.length ? restoreEmbedded(s, refs) : s);

  /**
   * Pool serialization rule: a one-entry pool with the default (or no) label
   * AND no display name round-trips as a flat `credential:` — byte-identical
   * to every existing single-key config, so a UI save churns nothing. A
   * labeled/named singleton or a multi-entry pool serializes as a
   * `credentials` array (labels + names preserved, secrets restored to
   * ${VAR} refs per entry). An empty pool round-trips as `credential: ""`
   * (the "${VAR:-}" unset form — next boot still loads).
   */
  const serializePool = (pool: readonly CredentialPoolEntry[]): Record<string, unknown> => {
    if (pool.length === 0) return { credential: "" };
    if (pool.length === 1) {
      const only = pool[0] as CredentialPoolEntry;
      if (
        (only.label === undefined || only.label === DEFAULT_POOL_LABEL) &&
        only.name === undefined
      ) {
        return { credential: exact(only.credential) };
      }
    }
    return {
      credentials: pool.map((e) => ({
        credential: exact(e.credential),
        ...(e.label ? { label: e.label } : {}),
        ...(e.name ? { name: e.name } : {}),
      })),
    };
  };

  // Bedrock is optional: an absent block serializes with no `bedrock` key, and
  // a present-with-empty credential round-trips as "" (never as a strict
  // `${VAR}` ref — buildEnvRefMap skips empty env values, so the next boot of
  // a key-less setup still loads).
  const providers: Record<string, unknown> = {};
  if (config.providers.bedrock) {
    providers.bedrock = {
      type: "bedrock",
      credential: exact(config.providers.bedrock.credential),
      hosts: {
        converse: config.providers.bedrock.hosts.converse,
        mantle: config.providers.bedrock.hosts.mantle,
        control: config.providers.bedrock.hosts.control,
      },
    };
  }
  for (const [key, p] of Object.entries(config.providers.external)) {
    // Regions round-trip in full (secrets restored to ${VAR} refs like the
    // provider level); computed `inactiveReason` is never written.
    const regions = p.regions
      ? Object.fromEntries(
          Object.entries(p.regions).map(([regionKey, r]) => [
            regionKey,
            {
              modelsUrl: embed(r.modelsUrl),
              ...(r.hostTemplate ? { hostTemplate: r.hostTemplate } : {}),
              ...(r.basePath ? { basePath: r.basePath } : {}),
              ...(r.workspaceId !== undefined ? { workspaceId: exact(r.workspaceId) } : {}),
              ...(r.region !== undefined ? { region: r.region } : {}),
              // Region-owned pool (absent = inherit the provider pool: emit nothing).
              ...(r.credentials !== undefined ? serializePool(r.credentials) : {}),
              ...(r.billingMode ? { billingMode: r.billingMode } : {}),
            },
          ]),
        )
      : undefined;
    providers[key] = {
      type: p.type,
      ...serializePool(p.credentials),
      auth: p.auth,
      // Fields validation requires for this provider's shape are ALWAYS
      // emitted — including when they resolved EMPTY (a degraded provider:
      // unset env ref). Omitting an empty-but-required field would make the
      // UI round-trip (GET -> POST) trip the absent-field structural assert,
      // so an operator could not save the config at all. Genuinely absent
      // fields (no hostTemplate, regions-only shapes) stay omitted.
      ...((p.baseUrl !== "" || p.regions === undefined) && p.baseUrl !== undefined
        ? { baseUrl: p.baseUrl }
        : {}),
      ...(p.hostTemplate ? { hostTemplate: p.hostTemplate } : {}),
      ...(p.basePath ? { basePath: p.basePath } : {}),
      ...(p.workspaceId !== undefined ? { workspaceId: exact(p.workspaceId) } : {}),
      ...(p.region !== undefined ? { region: p.region } : {}),
      countTokens: p.countTokens,
      ...(p.strictTools ? { strictTools: true } : {}),
      ...(p.passthroughOutputConfig ? { passthroughOutputConfig: true } : {}),
      ...(p.mapThinkingDisabledToLow ? { mapThinkingDisabledToLow: true } : {}),
      ...(p.sanitizeUnsupportedServerTools ? { sanitizeUnsupportedServerTools: true } : {}),
      ...(p.defaultOutputConfigEffort
        ? { defaultOutputConfigEffort: p.defaultOutputConfigEffort }
        : {}),
      ...(p.accountScoped ? { accountScoped: true } : {}),
      // zaiWire regex sources round-trip verbatim (model research, not a secret).
      ...(p.zaiWire ? { zaiWire: p.zaiWire } : {}),
      // Context-window guard rules round-trip verbatim (operator data, not secrets).
      ...(p.contextWindows ? { contextWindows: p.contextWindows } : {}),
      ...(p.modelsUrl !== "" || p.regions === undefined ? { modelsUrl: embed(p.modelsUrl) } : {}),
      ...(regions ? { regions } : {}),
    };
  }
  return {
    server: { host: config.server.host, port: config.server.port },
    inboundAuth: {
      keys: config.inboundAuth.keys.map((k) =>
        // Save path: an ephemeral key is a process artifact — write the bare
        // ref so it is never persisted and the next boot re-mints. Display
        // path (no env): keep the literal so the operator can copy it.
        env !== undefined && isEphemeralInboundKey(k) ? "${PROXY_INBOUND_KEY}" : exact(k),
      ),
    },
    primaryRegion: config.primaryRegion,
    profilePreference: config.profilePreference,
    refreshIntervalMinutes: config.refreshIntervalMinutes,
    claudeFallbackToMantle: config.claudeFallbackToMantle,
    regions: config.regions.map((r) => ({ key: r.key, awsRegion: r.awsRegion })),
    providers,
    maxFailoverAttempts: config.maxFailoverAttempts,
    servingChangePing: config.servingChangePing,
    // Tier lists round-trip verbatim (model ids are not secrets; availability
    // filtering happens at routing time, never at serialization).
    ...(config.virtualModels ? { virtualModels: config.virtualModels } : {}),
    // Sticky affinity defaults ON: only an explicit `false` is written, so an
    // unchanged config round-trips byte-identical.
    ...(config.stickySessions === false ? { stickySessions: false } : {}),
    // Experiment weights round-trip verbatim (operator routing data, not secrets).
    ...(config.experiments ? { experiments: config.experiments } : {}),
    // Absent block stays absent; a present block round-trips in full (defaults
    // already materialized by validation).
    ...(config.tokenOptimization ? { tokenOptimization: { ...config.tokenOptimization } } : {}),
    logging: {
      enabled: config.logging.enabled,
      dir: config.logging.dir,
      systemDir: config.logging.systemDir,
      sessionDir: config.logging.sessionDir,
      captureTimeoutMs: config.logging.captureTimeoutMs,
      compression: {
        enabled: config.logging.compression.enabled,
        // Accepted-and-ignored: preserved verbatim so a UI save never drops a
        // key an on-disk config still carries.
        minAgeMinutes: config.logging.compression.minAgeMinutes,
      },
      capture: {
        systemPrompts: config.logging.capture.systemPrompts,
        chatTurns: config.logging.capture.chatTurns,
        upstreamErrors: config.logging.capture.upstreamErrors,
      },
      retentionDays: config.logging.retentionDays,
      maxTurnBytes: config.logging.maxTurnBytes,
      inFlightBudgetBytes: config.logging.inFlightBudgetBytes,
      indexFlushMs: config.logging.indexFlushMs,
      zstdLevel: config.logging.zstdLevel,
    },
    chatPage: { enabled: config.chatPage.enabled },
    limits: {
      maxMessages: config.limits.maxMessages,
      maxContentBlocksPerMessage: config.limits.maxContentBlocksPerMessage,
      maxTools: config.limits.maxTools,
    },
  };
}

/**
 * Persist a validated config to a plain-JSON file.
 *
 * Writes in place (single full-buffer write) rather than temp+rename. This is
 * required for bind-mounted config files (the common Docker case): the mount is
 * the file inode itself, so a sibling temp+rename would fail on a non-writable
 * parent directory and would detach the mount even if it succeeded. The content
 * is serialized fully in memory first, so a failed serialize never truncates
 * the existing file.
 *
 * `env` (defaults to Bun.env) is used to restore `${ENV}` references for
 * secrets so a save never bakes an env-sourced secret into the file.
 *
 * Note: writes JSON (not JSONC) — comments in the original file are not
 * preserved, which is expected once the file is UI-managed.
 */
export async function saveConfig(
  path: string,
  config: ProxyConfig,
  env: Record<string, string | undefined> = Bun.env,
): Promise<void> {
  const json = `${JSON.stringify(serializeConfig(config, env), null, 2)}\n`;
  await Bun.write(path, json);
}
