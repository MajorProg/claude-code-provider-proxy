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

import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { copyFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  EPHEMERAL_INBOUND_KEY_PREFIX,
  generateEphemeralInboundKey,
  isEphemeralInboundKey,
  isPlaceholderInboundKey,
} from "./auth/inbound.ts";
import {
  isReasoningEffort,
  type ProviderReasoningConfig,
  REASONING_EFFORT_LADDER,
  REASONING_WIRES,
  type ReasoningEffort,
  type ReasoningWire,
  resolveProviderReasoning,
  type ThinkingDisabledPolicy,
} from "./effort.ts";
import { ConfigError } from "./errors.ts";
import { logger } from "./logging/logger.ts";
import { compileModelBlocklist, isBlockedCanonicalId } from "./model/blocklist.ts";
import { type CanonicalId, parseCanonicalId } from "./model/canonical-id.ts";
import {
  FILE_REF_SENTINEL,
  readSecret,
  type SecretInput,
  type SecretRef,
  secretEnvRef,
} from "./secrets.ts";
import type { TlsConfig } from "./tls.ts";

export type { TlsConfig };
export { EPHEMERAL_INBOUND_KEY_PREFIX, generateEphemeralInboundKey, isEphemeralInboundKey };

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

/**
 * Provider ids (and clone `cloneOf` targets) must be canonical-id-safe: no
 * dots (the canonical id delimiter) or whitespace. Hyphens/underscores are
 * common in provider ids (e.g. "deepseek-max", "zai-explicit").
 */
const PROVIDER_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Fields a clone entry may declare; everything else is inherited from its base. */
const CLONE_ALLOWED_FIELDS: ReadonlySet<string> = new Set(["cloneOf", "reasoning", "name"]);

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
  readonly credential: SecretInput;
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
  readonly credential: SecretInput;
  readonly label?: string;
  /**
   * Optional human-readable account/plan name (e.g. "Chimera Developer 2") —
   * display-only metadata for the Providers UI; never used for matching,
   * logging identity (that's `label`), or the cooldown store.
   */
  readonly name?: string;
}

/**
 * Validation-time marker table + collected legacy-env warnings. `table` is
 * empty for `validateConfig(raw)` calls (plain strings are literals); it is
 * populated by `configFromText` from `interpolateEnvTracked`.
 */
interface ValidationContext {
  readonly table: readonly MarkerEntry[];
  readonly legacyEnvSecrets: Set<string>;
  /** `admin_keys_unusable:<VAR>` warnings from a degraded admin block. */
  readonly adminKeyWarnings: string[];
}

/** Parse a secret field, recording plain `${VAR}` refs as legacy warnings. */
function parseSecretFieldWithContext(raw: string, ctx: ValidationContext): SecretInput {
  const parsed = parseSecretField(raw, ctx.table);
  if (typeof parsed !== "string" && parsed.kind === "env") {
    ctx.legacyEnvSecrets.add(parsed.envVar);
  }
  return parsed;
}

/** Normalize a `SecretInput` to a structured ref (plain strings -> literal). */
function toSecretRef(secret: SecretInput): SecretRef {
  return typeof secret === "string" ? { kind: "literal", value: secret } : secret;
}

/** Derived label for a legacy raw-string inbound key: `key-<sha256:8>`. */
function derivedKeyLabel(secret: SecretRef): string {
  const material =
    secret.kind === "literal"
      ? secret.value
      : "path" in secret
        ? secret.path
        : `\${${secret.envVar}}`;
  return `key-${createHash("sha256").update(material).digest("hex").slice(0, 8)}`;
}

/** Literal inbound keys filtered like before (empty / placeholder / ephemeral). */
function isFilteredLiteralSecret(secret: SecretRef): boolean {
  if (secret.kind !== "literal") return false;
  const value = secret.value;
  return value === "" || isPlaceholderInboundKey(value) || isEphemeralInboundKey(value);
}

/**
 * A `keyFile` entry whose decoded path is empty (an unset `${PATH_VAR}` path
 * reference) can never resolve to a readable file — unusable at load.
 */
function isEmptyFilePathSecret(secret: SecretRef): boolean {
  return secret.kind === "file" && "path" in secret && secret.path.length === 0;
}

/**
 * True when an inbound key entry is unusable at load:
 * - an env ref (`${VAR}` or `${NAME_FILE}`) whose env var was missing/empty
 *   (process env is fixed at runtime, so it can never resolve), or
 * - a plain env ref whose already-set env value is the shipped placeholder or
 *   a stale process-minted `ccpp-ephemeral-…` key.
 * Such entries must not suppress ephemeral key minting. A literal-path file
 * ref (keyFile/credentialFile) or a file ref whose env var points at a
 * missing/loose file still STAYS (runtime fail-closed / rotation; a file that
 * later contains a placeholder/ephemeral value is rejected at auth time).
 */
function isUnusableEnvSecret(secret: SecretRef, table: readonly MarkerEntry[]): boolean {
  if (secret.kind === "literal" || "path" in secret) return false;
  const entry = table.find((e) => e.name === secret.envVar);
  if (entry === undefined || entry.resolved === "") return true;
  return (
    secret.kind === "env" &&
    (isPlaceholderInboundKey(entry.resolved) || isEphemeralInboundKey(entry.resolved))
  );
}

/** Parse an optional positive-integer config field. */
function optionalPositiveInt(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined;
  assert(
    typeof value === "number" && Number.isInteger(value) && value > 0,
    `${path} must be a positive integer`,
  );
  return value;
}

/** Parse an optional reasoning-effort ladder value. */
function optionalReasoningEffort(value: unknown, path: string): ReasoningEffort | undefined {
  if (value === undefined) return undefined;
  assert(
    REASONING_EFFORT_LADDER.includes(value as ReasoningEffort),
    `${path} must be one of ${REASONING_EFFORT_LADDER.join(", ")}`,
  );
  return value as ReasoningEffort;
}

/** Decode an optional string field's tracked markers; undefined stays absent. */
function decodeOptionalString(
  value: unknown,
  path: string,
  ctx: ValidationContext,
): string | undefined {
  return value === undefined ? undefined : decodeMarkers(assertString(value, path), ctx.table);
}

/**
 * Parse a provider credential source: exactly one of `credential` (secret
 * field: literal / `${VAR}` / `${VAR_FILE}`) or `credentialFile` (a literal
 * path or `${PATH_VAR}` path interpolation -> file-path ref). Returns
 * undefined when neither field is present (flat providers default to empty).
 */
function validateProviderCredentialField(
  raw: Record<string, unknown>,
  where: string,
  ctx: ValidationContext,
): SecretInput | undefined {
  if (raw.credential !== undefined && raw.credentialFile !== undefined) {
    throw new ConfigError(`${where} must set only one of credential or credentialFile`);
  }
  if (raw.credentialFile !== undefined) {
    const rawPath = assertString(raw.credentialFile, `${where}.credentialFile`);
    return { kind: "file", path: decodeMarkers(rawPath, ctx.table) };
  }
  if (raw.credential === undefined) return undefined;
  const rawCredential = assertString(raw.credential, `${where}.credential`);
  return parseSecretFieldWithContext(rawCredential, ctx);
}

/**
 * Normalize a raw `credentials` array (unknown shape) into a pool: keep record
 * entries with a non-empty credential; non-records / empty literal credentials
 * are dropped (missing-info tolerance); env/file refs stay (resolved at call
 * time); labels and names kept verbatim when non-empty strings.
 */
function validateCredentialPool(
  raw: unknown,
  path: string,
  ctx: ValidationContext,
): CredentialPoolEntry[] {
  assert(Array.isArray(raw), `${path} must be an array`);
  const pool: CredentialPoolEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry: unknown = raw[i];
    assert(isRecord(entry), `${path}[${i}] must be an object`);
    const where = `${path}[${i}]`;
    const parsed = validateProviderCredentialField(entry, where, ctx);
    // Preserve the historical structural error when neither field is present.
    const credential = parsed ?? assertString(entry.credential, `${where}.credential`);
    if (credential === "") continue;
    const rawLabel = entry.label;
    const label = typeof rawLabel === "string" ? decodeMarkers(rawLabel, ctx.table) : rawLabel;
    const rawName = entry.name;
    const name = typeof rawName === "string" ? decodeMarkers(rawName, ctx.table) : rawName;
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
function validateModelRegexList(
  raw: unknown,
  path: string,
  ctx: ValidationContext,
): readonly string[] {
  if (raw === undefined) return [];
  assert(Array.isArray(raw), `${path} must be an array of regex strings`);
  const out: string[] = [];
  for (const entry of raw) {
    assert(
      typeof entry === "string" && entry.length > 0,
      `${path} entries must be non-empty strings`,
    );
    const decoded = decodeMarkers(entry, ctx.table);
    assert(decoded.length > 0, `${path} entries must be non-empty strings`);
    assertSafeRegexSource(decoded, path);
    out.push(decoded);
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
function validateZaiWire(raw: unknown, path: string, ctx: ValidationContext): ZaiWireConfig {
  assert(isRecord(raw), `${path} must be an object`);
  return {
    forcedThinkingModels: validateModelRegexList(
      raw.forcedThinkingModels,
      `${path}.forcedThinkingModels`,
      ctx,
    ),
    reasoningEffortModels: validateModelRegexList(
      raw.reasoningEffortModels,
      `${path}.reasoningEffortModels`,
      ctx,
    ),
  };
}

/**
 * Validate the optional per-provider `contextWindows` rules. Structural:
 * every entry must be an object with a non-empty RegExp pattern that compiles
 * and a positive-integer `tokens` — a typo fails fast (like zaiWire regexes)
 * rather than silently never matching.
 */
function validateContextWindows(
  raw: unknown,
  path: string,
  ctx: ValidationContext,
): readonly ContextWindowRule[] {
  if (raw === undefined) return [];
  assert(Array.isArray(raw), `${path} must be an array of {pattern, tokens} objects`);
  const out: ContextWindowRule[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry: unknown = raw[i];
    assert(isRecord(entry), `${path}[${i}] must be an object`);
    const pattern = assertNonEmptyString(
      decodeMarkers(assertNonEmptyString(entry.pattern, `${path}[${i}].pattern`), ctx.table),
      `${path}[${i}].pattern`,
    );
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
  readonly credential?: SecretInput;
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
  readonly credential: SecretInput;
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
   * Resolved reasoning-effort capability (design §1.4, R4–R7): `wire` names the
   * provider-side effort field (or `"none"`), `effortMap` is the complete
   * canonical→wire map (defaults filled), `defaultEffort` is the provider
   * default, and `thinkingDisabled` is the disabled-thinking policy. Always
   * present on a validated external provider (derived from an explicit
   * `reasoning` block, legacy flags / `zaiWire`, or `"none"` when none of
   * those is set); the raw user block is what serialization round-trips.
   */
  readonly reasoning?: ProviderReasoningConfig;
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
   * Clone provider (design §1.7): id of the external base provider this entry
   * inherits its transport/credential/capability fields from. Present only on
   * a clone entry (absent on a normal provider). A clone's canonical ids use
   * the clone's own provider id; cooldown/quota/serving-account state keys by
   * the base `credentialScope` (`cloneOf ?? provider`).
   */
  readonly cloneOf?: string;
  /**
   * Optional display-only label for a clone provider (never routing-visible,
   * never sent upstream). Only meaningful together with `cloneOf`.
   */
  readonly name?: string;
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
 *   is content-addressed, so N turns under one surface cost one copy. OFF by
 *   default (R21): prompt/instruction content is an explicit opt-in.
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

/**
 * Default capture policy (R21): every capture module OFF. Capture is an
 * explicit opt-in; the always-on request-metadata row (spec §4.2) still lands
 * whenever `logging.enabled` is true, independent of these switches.
 */
export const DEFAULT_LOG_CAPTURE: LogCaptureConfig = {
  systemPrompts: false,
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
 * One normalized inbound key (spec §1.2): a caller identity label, the secret
 * resolved at request time (literal / `${VAR}` env ref / file ref), and
 * optional per-key limits + default reasoning effort.
 */
export interface InboundKeyEntry {
  readonly label: string;
  readonly secret: SecretRef;
  /** Positive-int input-token ceiling for this key. */
  readonly contextWindowTokens?: number;
  /** Positive-int ceiling for a request's `max_tokens`. */
  readonly maxOutputTokens?: number;
  /** Per-key default reasoning effort (R6). */
  readonly defaultEffort?: ReasoningEffort;
}

/**
 * Inbound auth: keys Claude Code presents (via `Authorization: Bearer` or
 * `x-api-key`). Raw string entries are accepted (legacy) and normalized to
 * labeled entries with a derived `key-<sha256:8>` label. When no usable key
 * remains, validation mints a single EPHEMERAL labeled key and marks it — auth
 * stays enforced, the key changes on every restart/reload, and it is never
 * persisted.
 */
export interface InboundAuthConfig {
  readonly keys: readonly InboundKeyEntry[];
  /** Present only when `keys` holds a key minted this process. */
  readonly ephemeralKey?: true;
}

/**
 * One admin-listener credential (spec §1.5, R23): caller label plus the secret
 * resolved at request time (literal / `${VAR}` env ref / file ref). Parsed with
 * the same `key`/`keyFile` rules as inbound entries, without inference limits.
 */
export interface AdminKeyEntry {
  readonly label: string;
  readonly secret: SecretRef;
}

/**
 * Admin listener block (spec §1.5, R23): separate management listener + admin
 * credential. `port` defaults to {@link DEFAULT_ADMIN_PORT}; `host` defaults to
 * the server bind resolution; `tls` is optional here (the listener enforces
 * TLS on non-loopback binds, inheriting `server.tls` when absent). `keys`
 * requires at least one usable entry — there is no ephemeral admin key.
 */
export interface AdminConfig {
  readonly port: number;
  readonly host?: string;
  readonly tls?: TlsConfig;
  readonly keys: readonly AdminKeyEntry[];
}

/** Default admin listener port (inference stays 8787). */
export const DEFAULT_ADMIN_PORT = 8788;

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
  readonly server: {
    readonly host: string;
    readonly port: number;
    /**
     * Optional dual-listener mode: when set (requires `tls`), `port` serves
     * the inference surface over plain HTTP while this port serves the same
     * inference surface over HTTPS using `server.tls` (explicit Owner choice
     * for LAN home clients whose settings stay unchanged).
     */
    readonly tlsPort?: number;
    readonly tls?: TlsConfig;
  };
  readonly inboundAuth: InboundAuthConfig;
  /** Optional admin listener config (R23); absent = no admin listener. */
  readonly admin?: AdminConfig;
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
   * Canonical-id glob blocklist (R2): `*` any sequence, `?` one character,
   * anchored full-string, case-sensitive. A matching id never routes (404
   * `Model "<id>" is blocked by configuration`), is filtered from virtual-tier
   * candidates (reason "blocked by policy") and discovered-model listings.
   * Optional; an empty array is allowed. Frozen after validation.
   */
  readonly blockedModels?: readonly string[];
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

/** One tracked interpolation marker: `${NAME}` or `${NAME_FILE}`. */
export interface MarkerEntry {
  readonly name: string;
  readonly resolved: string;
  readonly isFile: boolean;
  /** Present for `${NAME_FILE:-default}`: the default path (used when unset). */
  readonly fallback?: string;
  /** For `${NAME_FILE:-default}`: whether the env var supplied the path. */
  readonly fromEnv?: boolean;
}

const ENV_MARKER_PREFIX = "\u0000ccpp-env:";
const FILES_MARKER_PREFIX = "\u0000ccpp-files:";
const MARKER_TOKEN_PREFIX = "\u0000ccpp-";

/** Original `${NAME_FILE:-default}` text for refs produced from a fallback form. */
const secretRefOrigins = new WeakMap<SecretRef, string>();

/** Escape a string for insertion inside a JSON string literal. */
function escapeJsonString(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/**
 * Replace ${ENV_VAR} / ${ENV_VAR:-default} tokens, TRACKING the ones that must
 * stay references:
 *
 * - `${NAME_FILE}` (name ends `_FILE`) is NOT resolved: it becomes the file
 *   sentinel token `\u0000ccpp-file:NAME_FILE\u0000` (escaped for JSON source),
 *   and a `{name, resolved, isFile:true}` table entry is recorded. The file is
 *   read at call time (`readSecret` / `resolveSecret`).
 * - Bare `${NAME}` becomes the marker token `\u0000ccpp-env:<index>\u0000` with a
 *   `{name, resolved, isFile:false}` table entry. Secret positions turn that
 *   marker into an env `SecretRef` resolved at call time (with a legacy
 *   warning); non-secret fields resolve it via `decodeMarkers`. An unset/empty
 *   bare var resolves empty and its name is added to `missing`.
 * - `${VAR:-default}` resolves inline at load (bash-like default; empty default
 *   is the "configured but inactive" form), preserving the historical behavior.
 *
 * Env values never enter the returned JSON text for tracked refs — only the
 * marker tokens do (escaped for the surrounding JSON string). Default text is
 * file-source and inserted verbatim; a substituted env value is JSON-escaped.
 */
export function interpolateEnvTracked(
  text: string,
  env: Record<string, string | undefined>,
  missing: Set<string>,
): { text: string; table: MarkerEntry[] } {
  const table: MarkerEntry[] = [];
  const interpolated = text.replace(
    ENV_REF,
    (_match, name: string, fallback: string | undefined) => {
      const value = env[name] ?? "";
      const hasValue = value !== "";
      if (name.endsWith("_FILE")) {
        if (fallback !== undefined) {
          const index = table.length;
          table.push({
            name,
            resolved: hasValue ? value : fallback,
            isFile: true,
            fallback,
            fromEnv: hasValue,
          });
          return escapeJsonString(`${FILES_MARKER_PREFIX}${index}\u0000`);
        }
        table.push({ name, resolved: hasValue ? value : "", isFile: true });
        return escapeJsonString(`${FILE_REF_SENTINEL}${name}\u0000`);
      }
      if (fallback !== undefined) {
        return hasValue ? escapeJsonString(value) : fallback;
      }
      if (!hasValue) missing.add(name);
      const index = table.length;
      table.push({ name, resolved: hasValue ? value : "", isFile: false });
      return escapeJsonString(`${ENV_MARKER_PREFIX}${index}\u0000`);
    },
  );
  return { text: interpolated, table };
}

/**
 * Resolve tracked markers in a NON-secret string field (URLs, paths, ids...)
 * to their resolved text. Markers must never leak into a validated config.
 */
export function decodeMarkers(s: string, table: readonly MarkerEntry[]): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const start = s.indexOf(MARKER_TOKEN_PREFIX, i);
    if (start === -1) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, start);
    const end = s.indexOf("\u0000", start + 1);
    if (end === -1) {
      out += s.slice(start);
      break;
    }
    const token = s.slice(start + 1, end);
    if (token.startsWith("ccpp-env:")) {
      out += table[Number(token.slice("ccpp-env:".length))]?.resolved ?? "";
    } else if (token.startsWith("ccpp-file:")) {
      const name = token.slice("ccpp-file:".length);
      out += table.find((e) => e.isFile && e.name === name)?.resolved ?? "";
    } else if (token.startsWith("ccpp-files:")) {
      out += table[Number(token.slice("ccpp-files:".length))]?.resolved ?? "";
    }
    i = end + 1;
  }
  return out;
}

/**
 * Parse a SECRET field's interpolated text: a single env/file marker becomes a
 * `SecretRef` (env ref / file ref), plain text stays a literal string, and a
 * mixture of marker + text (or a malformed marker) is rejected.
 */
export function parseSecretField(raw: string, table: readonly MarkerEntry[]): SecretInput {
  const hasMarker =
    raw.includes(FILE_REF_SENTINEL) ||
    raw.includes(ENV_MARKER_PREFIX) ||
    raw.includes(FILES_MARKER_PREFIX);
  if (!hasMarker) return raw;
  if (raw.startsWith(FILE_REF_SENTINEL) && raw.endsWith("\u0000")) {
    const name = raw.slice(FILE_REF_SENTINEL.length, -1);
    if (name.length > 0 && !name.includes("\u0000")) return { kind: "file", envVar: name };
  }
  if (raw.startsWith(FILES_MARKER_PREFIX) && raw.endsWith("\u0000")) {
    const indexText = raw.slice(FILES_MARKER_PREFIX.length, -1);
    if (indexText.length > 0 && Number.isInteger(Number(indexText))) {
      const entry = table[Number(indexText)];
      if (entry !== undefined && entry.fallback !== undefined) {
        const ref: SecretRef =
          entry.fromEnv === true
            ? { kind: "file", envVar: entry.name }
            : { kind: "file", path: entry.fallback };
        secretRefOrigins.set(ref, `\${${entry.name}:-${entry.fallback}}`);
        return ref;
      }
    }
  }
  if (raw.startsWith(ENV_MARKER_PREFIX) && raw.endsWith("\u0000")) {
    const indexText = raw.slice(ENV_MARKER_PREFIX.length, -1);
    if (indexText.length > 0 && Number.isInteger(Number(indexText))) {
      const entry = table[Number(indexText)];
      if (entry !== undefined) return { kind: "env", envVar: entry.name };
    }
  }
  throw new ConfigError(
    "secret value must be a single ${VAR}/${VAR_FILE} reference or plain text, not a mixture",
  );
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

/**
 * Validate a `tls` block (`{certFile, keyFile}`): both must be non-empty
 * strings after `${ENV}` path marker decoding (paths may be `${ENV}` path
 * references, not secret values). The files themselves are read at startup by
 * `loadTlsMaterial` (src/tls.ts), which raises an actionable ConfigError.
 */
function validateTls(raw: unknown, where: string, ctx: ValidationContext): TlsConfig {
  assert(isRecord(raw), `${where} must be an object`);
  const certFile = decodeMarkers(
    assertNonEmptyString(raw.certFile, `${where}.certFile`),
    ctx.table,
  );
  assert(certFile.length > 0, `${where}.certFile must be a non-empty string`);
  const keyFile = decodeMarkers(assertNonEmptyString(raw.keyFile, `${where}.keyFile`), ctx.table);
  assert(keyFile.length > 0, `${where}.keyFile must be a non-empty string`);
  return { certFile, keyFile };
}

function validateServer(
  raw: unknown,
  ctx: ValidationContext,
): { host: string; port: number; tlsPort?: number; tls?: TlsConfig } {
  assert(isRecord(raw), "config.server must be an object");
  const host = assertNonEmptyString(
    decodeMarkers(assertNonEmptyString(raw.host, "config.server.host"), ctx.table),
    "config.server.host",
  );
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
  const tls = raw.tls === undefined ? undefined : validateTls(raw.tls, "config.server.tls", ctx);
  let tlsPort: number | undefined;
  if (raw.tlsPort !== undefined) {
    assert(
      typeof raw.tlsPort === "number" &&
        Number.isInteger(raw.tlsPort) &&
        raw.tlsPort > 0 &&
        raw.tlsPort < 65536,
      "config.server.tlsPort must be an integer in (0, 65536)",
    );
    assert(
      tls !== undefined,
      "config.server.tlsPort requires config.server.tls (dual HTTP/HTTPS inference listeners)",
    );
    assert(raw.tlsPort !== port, "config.server.tlsPort must differ from config.server.port");
    tlsPort = raw.tlsPort;
  }
  return {
    host,
    port,
    ...(tlsPort !== undefined ? { tlsPort } : {}),
    ...(tls !== undefined ? { tls } : {}),
  };
}

/**
 * Validate inbound auth entries into normalized `InboundKeyEntry`s (spec §1.2).
 *
 * - Raw strings are legacy entries: normalized to a derived `key-<sha256:8>`
 *   label; empty/placeholder/ephemeral literal values are filtered as before.
 * - Objects take `{label, key|keyFile, contextWindowTokens?, maxOutputTokens?,
 *   defaultEffort?}`: label must be non-empty and unique, exactly one of
 *   key/keyFile, limits positive ints, defaultEffort on the ladder.
 * - Env/file refs STAY when their env var is set (file read failures are
 *   runtime: auth fail-closed 401 / rotation, never a load error). Env refs
 *   whose env var is missing/empty at load can never resolve and are dropped
 *   for the ephemeral decision (warnings still emitted).
 * - When no entry remains an EPHEMERAL labeled key is minted so `keys` is
 *   always non-empty and auth is never bypassed (`extractInboundCredential`
 *   can never produce ""); the `ephemeralKey` marker is preserved.
 */
function validateInboundAuth(raw: unknown, ctx: ValidationContext): InboundAuthConfig {
  assert(isRecord(raw), "config.inboundAuth must be an object");
  assert(Array.isArray(raw.keys), "config.inboundAuth.keys must be an array");
  const kept: InboundKeyEntry[] = [];
  const seenLabels = new Set<string>();
  for (let i = 0; i < raw.keys.length; i++) {
    const item: unknown = raw.keys[i];
    const where = `config.inboundAuth.keys[${i}]`;
    if (typeof item === "string") {
      const parsed = parseSecretFieldWithContext(item, ctx);
      const secret = toSecretRef(parsed);
      if (isFilteredLiteralSecret(secret) || isUnusableEnvSecret(secret, ctx.table)) continue;
      kept.push({ label: derivedKeyLabel(secret), secret });
      continue;
    }
    assert(isRecord(item), `${where} must be a string or an object`);
    assert(typeof item.label === "string", `${where}.label must be a non-empty string`);
    const label = decodeMarkers(item.label, ctx.table);
    assert(label.length > 0, `${where}.label must be a non-empty string`);
    assert(!seenLabels.has(label), `${where}.label "${label}" is not unique`);
    seenLabels.add(label);
    const hasKey = item.key !== undefined;
    const hasKeyFile = item.keyFile !== undefined;
    assert(hasKey !== hasKeyFile, `${where} must set exactly one of key or keyFile`);
    let secret: SecretRef;
    if (hasKey) {
      const parsed = parseSecretFieldWithContext(assertString(item.key, `${where}.key`), ctx);
      secret = toSecretRef(parsed);
    } else {
      const rawPath = assertString(item.keyFile, `${where}.keyFile`);
      secret = { kind: "file", path: decodeMarkers(rawPath, ctx.table) };
    }
    if (
      isFilteredLiteralSecret(secret) ||
      isEmptyFilePathSecret(secret) ||
      isUnusableEnvSecret(secret, ctx.table)
    ) {
      continue;
    }
    const contextWindowTokens = optionalPositiveInt(
      item.contextWindowTokens,
      `${where}.contextWindowTokens`,
    );
    const maxOutputTokens = optionalPositiveInt(item.maxOutputTokens, `${where}.maxOutputTokens`);
    const defaultEffort = optionalReasoningEffort(item.defaultEffort, `${where}.defaultEffort`);
    kept.push({
      label,
      secret,
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    });
  }
  if (kept.length === 0) {
    return {
      keys: [
        { label: "ephemeral", secret: { kind: "literal", value: generateEphemeralInboundKey() } },
      ],
      ephemeralKey: true,
    };
  }
  return { keys: kept };
}

/**
 * Env-var names behind tracked interpolation markers inside a raw string field
 * (used to name a degraded admin keyFile reference in load warnings).
 */
function markerVarNames(raw: string, table: readonly MarkerEntry[]): string[] {
  const names: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf(MARKER_TOKEN_PREFIX, i);
    if (start === -1) break;
    const end = raw.indexOf("\u0000", start + 1);
    if (end === -1) break;
    const token = raw.slice(start + 1, end);
    if (token.startsWith("ccpp-env:")) {
      const name = table[Number(token.slice("ccpp-env:".length))]?.name;
      if (name !== undefined) names.push(name);
    } else if (token.startsWith("ccpp-file:")) {
      names.push(token.slice("ccpp-file:".length));
    } else if (token.startsWith("ccpp-files:")) {
      const name = table[Number(token.slice("ccpp-files:".length))]?.name;
      if (name !== undefined) names.push(name);
    }
    i = end + 1;
  }
  return names;
}

/**
 * Validate the optional `admin` listener block (spec §1.5, R23): port 1..65535
 * (default {@link DEFAULT_ADMIN_PORT}), optional decoded host, optional `tls`,
 * and a list of keyed admin entries `{label, key|keyFile}`.
 *
 * Missing-info degradation: when every entry is filtered solely because its
 * referenced env var/path is unset (e.g. the example's `keyFile:
 * "${ADMIN_KEY_FILE}"` with ADMIN_KEY_FILE unset), the admin block degrades to
 * `undefined` (no admin listener) plus an `admin_keys_unusable:<VAR>` load
 * warning — boot never fails on missing info. Malformed entries, unusable
 * literal keys (empty/placeholder/ephemeral), duplicate labels, and an explicit
 * `keys: []` remain structural errors.
 */
function validateAdmin(raw: unknown, ctx: ValidationContext): AdminConfig | undefined {
  assert(isRecord(raw), "config.admin must be an object");
  let port = DEFAULT_ADMIN_PORT;
  if (raw.port !== undefined) {
    assert(
      typeof raw.port === "number" &&
        Number.isInteger(raw.port) &&
        raw.port > 0 &&
        raw.port < 65536,
      "config.admin.port must be an integer in (0, 65536)",
    );
    port = raw.port;
  }
  let host: string | undefined;
  if (raw.host !== undefined) {
    host = decodeMarkers(assertNonEmptyString(raw.host, "config.admin.host"), ctx.table);
    assert(host.length > 0, "config.admin.host must be a non-empty string");
  }
  const tls = raw.tls === undefined ? undefined : validateTls(raw.tls, "config.admin.tls", ctx);
  assert(Array.isArray(raw.keys), "config.admin.keys must be an array");
  const kept: AdminKeyEntry[] = [];
  const seenLabels = new Set<string>();
  const missingVars: string[] = [];
  let invalidEntries = 0;
  for (let i = 0; i < raw.keys.length; i++) {
    const item: unknown = raw.keys[i];
    const where = `config.admin.keys[${i}]`;
    assert(isRecord(item), `${where} must be an object`);
    assert(typeof item.label === "string", `${where}.label must be a non-empty string`);
    const label = decodeMarkers(item.label, ctx.table);
    assert(label.length > 0, `${where}.label must be a non-empty string`);
    assert(!seenLabels.has(label), `${where}.label "${label}" is not unique`);
    seenLabels.add(label);
    const hasKey = item.key !== undefined;
    const hasKeyFile = item.keyFile !== undefined;
    assert(hasKey !== hasKeyFile, `${where} must set exactly one of key or keyFile`);
    let secret: SecretRef;
    let rawKeyFile: string | undefined;
    if (hasKey) {
      const parsed = parseSecretFieldWithContext(assertString(item.key, `${where}.key`), ctx);
      secret = toSecretRef(parsed);
    } else {
      rawKeyFile = assertString(item.keyFile, `${where}.keyFile`);
      secret = { kind: "file", path: decodeMarkers(rawKeyFile, ctx.table) };
    }
    if (isFilteredLiteralSecret(secret)) {
      invalidEntries++;
      continue;
    }
    if (isEmptyFilePathSecret(secret)) {
      const fromMarker = rawKeyFile === undefined ? [] : markerVarNames(rawKeyFile, ctx.table);
      if (fromMarker.length > 0) missingVars.push(...fromMarker);
      else invalidEntries++;
      continue;
    }
    if ("envVar" in secret) {
      const entry = ctx.table.find((e) => e.name === secret.envVar);
      if (entry === undefined || entry.resolved === "") {
        missingVars.push(secret.envVar);
        continue;
      }
      if (
        secret.kind === "env" &&
        (isPlaceholderInboundKey(entry.resolved) || isEphemeralInboundKey(entry.resolved))
      ) {
        invalidEntries++;
        continue;
      }
    }
    kept.push({ label, secret });
  }
  if (kept.length === 0) {
    if (raw.keys.length === 0 || invalidEntries > 0 || missingVars.length === 0) {
      assert(false, "config.admin.keys must contain at least one usable key entry");
    }
    for (const name of [...new Set(missingVars)].sort()) {
      ctx.adminKeyWarnings.push(`admin_keys_unusable:${name}`);
    }
    return undefined;
  }
  return {
    port,
    ...(host !== undefined ? { host } : {}),
    ...(tls !== undefined ? { tls } : {}),
    keys: kept,
  };
}

function validateRegions(
  raw: unknown,
  primaryRegion: RegionKey,
  ctx: ValidationContext,
): RegionConfig[] {
  assert(Array.isArray(raw) && raw.length > 0, "config.regions must be a non-empty array");
  const regions: RegionConfig[] = [];
  const seenKeys = new Set<string>();
  for (const r of raw) {
    assert(isRecord(r), "config.regions entries must be objects");
    assert(
      VALID_REGION_KEYS.includes(r.key as RegionKey),
      `config.regions[].key must be one of ${VALID_REGION_KEYS.join(", ")}`,
    );
    const awsRegion = assertNonEmptyString(
      decodeMarkers(assertNonEmptyString(r.awsRegion, "config.regions[].awsRegion"), ctx.table),
      "config.regions[].awsRegion",
    );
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

function validateBedrockProvider(raw: unknown, ctx: ValidationContext): BedrockProviderConfig {
  assert(isRecord(raw), "config.providers.bedrock must be an object");
  // Credential may be empty (=> Bedrock disabled; see BedrockProviderConfig).
  const credential = validateProviderCredentialField(raw, "config.providers.bedrock", ctx);
  assert(credential !== undefined, "config.providers.bedrock.credential must be a string");
  assert(isRecord(raw.hosts), "config.providers.bedrock.hosts must be an object");
  const converseRaw = raw.hosts.converse;
  const converse =
    typeof converseRaw === "string" ? decodeMarkers(converseRaw, ctx.table) : converseRaw;
  const mantleRaw = raw.hosts.mantle;
  const mantle = typeof mantleRaw === "string" ? decodeMarkers(mantleRaw, ctx.table) : mantleRaw;
  assert(
    typeof converse === "string" && converse.includes("{region}"),
    "config.providers.bedrock.hosts.converse must be a string containing {region}",
  );
  assert(
    typeof mantle === "string" && mantle.includes("{region}"),
    "config.providers.bedrock.hosts.mantle must be a string containing {region}",
  );
  // Control-plane host is optional; default to the standard Bedrock endpoint.
  const controlRaw = raw.hosts.control ?? DEFAULT_BEDROCK_HOSTS.control;
  const control =
    typeof controlRaw === "string" ? decodeMarkers(controlRaw, ctx.table) : controlRaw;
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
  ctx: ValidationContext,
): ExternalProviderRegion {
  const where = `config.providers.${providerKey}.regions.${regionKey}`;
  assert(isRecord(raw), `${where} must be an object`);
  let inactiveReason: string | undefined;

  // Optional structural strings: a present non-string fails fast, never
  // silently ignored (an ignored workspaceId/region/basePath would change the
  // built origin without telling the operator).
  const hostTemplate = decodeOptionalString(raw.hostTemplate, `${where}.hostTemplate`, ctx);
  const basePath = decodeOptionalString(raw.basePath, `${where}.basePath`, ctx);
  const workspaceId = decodeOptionalString(raw.workspaceId, `${where}.workspaceId`, ctx);
  const region = decodeOptionalString(raw.region, `${where}.region`, ctx);

  // modelsUrl is the region's discovery endpoint: required, secure — but an
  // EMPTY string (env ref resolved empty) deactivates just this region.
  const modelsUrl = decodeMarkers(assertString(raw.modelsUrl, `${where}.modelsUrl`), ctx.table);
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
  // `credential`/`credentialFile`) makes this region OWN a pool; ABSENT =
  // inherit the provider pool. A present-but-empty pool deactivates the region.
  let credentials: readonly CredentialPoolEntry[] | undefined;
  if (
    raw.credentials !== undefined ||
    raw.credential !== undefined ||
    raw.credentialFile !== undefined
  ) {
    let pool: CredentialPoolEntry[];
    if (raw.credentials !== undefined) {
      pool = validateCredentialPool(raw.credentials, `${where}.credentials`, ctx);
    } else {
      const flat = validateProviderCredentialField(raw, where, ctx) ?? "";
      pool = flat === "" ? [] : [{ credential: flat, label: DEFAULT_POOL_LABEL }];
    }
    if (pool.length === 0) {
      inactiveReason ??= `${where} credential pool is empty (unset env ref?) — region inactive`;
    }
    credentials = pool;
  }
  const billingMode =
    typeof raw.billingMode === "string"
      ? decodeMarkers(raw.billingMode, ctx.table)
      : raw.billingMode;
  if (billingMode !== undefined) {
    assert(
      VALID_BILLING_MODES.includes(billingMode as (typeof VALID_BILLING_MODES)[number]),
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
    ...(billingMode !== undefined ? { billingMode: billingMode as "token-plan" | "payg" } : {}),
    ...(inactiveReason !== undefined ? { inactiveReason } : {}),
  };
}

/** Raw explicit `reasoning` block preserved for serialization round-trips. */
interface RawProviderReasoningConfig {
  readonly wire: ReasoningWire;
  readonly effortMap?: Readonly<Partial<Record<ReasoningEffort, ReasoningEffort>>>;
  readonly defaultEffort?: ReasoningEffort;
  readonly thinkingDisabled?: ThinkingDisabledPolicy;
}

const VALID_THINKING_DISABLED_POLICIES: readonly ThinkingDisabledPolicy[] = [
  "passthrough",
  "to-low",
  "reject",
];

/**
 * Raw explicit `reasoning` blocks keyed by their resolved capability object
 * (same WeakMap-provenance pattern as `secretRefOrigins`): validation resolves
 * the capability with defaults filled, while serialization must write back the
 * ORIGINAL fields the operator declared (a partial effortMap stays partial, and
 * a capability derived from legacy flags/zaiWire emits no `reasoning` block).
 */
const explicitReasoningInputs = new WeakMap<ProviderReasoningConfig, RawProviderReasoningConfig>();

/**
 * Capability objects produced by this module's resolution (the identity check
 * lets an already-validated provider object be re-validated, e.g. a config
 * built from `config.providers.external.<id>`; a resolved `wire: "none"`
 * capability carries the identity placeholder map, which an operator-supplied
 * raw block must never be allowed to specify).
 */
const resolvedReasoningCapabilities = new WeakSet<ProviderReasoningConfig>();

/**
 * Validate an explicit raw `reasoning: {wire, effortMap?, defaultEffort?,
 * thinkingDisabled?}` block (structural errors fail fast with `${where}.reasoning…`
 * paths; the wire must match the provider type) and resolve it via
 * `resolveProviderReasoning`. The original user fields are recorded for
 * serialization.
 */
function validateExplicitReasoning(
  raw: unknown,
  ptype: "anthropic" | "openai",
  where: string,
): ProviderReasoningConfig {
  if (
    typeof raw === "object" &&
    raw !== null &&
    resolvedReasoningCapabilities.has(raw as ProviderReasoningConfig)
  ) {
    return raw as ProviderReasoningConfig;
  }
  const path = `${where}.reasoning`;
  assert(isRecord(raw), `${path} must be an object`);
  const wireRaw = raw.wire;
  assert(
    typeof wireRaw === "string" && REASONING_WIRES.includes(wireRaw as ReasoningWire),
    `${path}.wire must be one of ${REASONING_WIRES.join(", ")}`,
  );
  const wire = wireRaw as ReasoningWire;
  if (wire === "openai_reasoning_effort") {
    assert(
      ptype === "openai",
      `${path}.wire "${wire}" requires provider type "openai" (got "${ptype}")`,
    );
  } else if (wire === "anthropic_reasoning_effort" || wire === "output_config") {
    assert(
      ptype === "anthropic",
      `${path}.wire "${wire}" requires provider type "anthropic" (got "${ptype}")`,
    );
  }

  let effortMap: Partial<Record<ReasoningEffort, ReasoningEffort>> | undefined;
  if (raw.effortMap !== undefined) {
    assert(wire !== "none", `${path}.effortMap is not allowed when wire is "none"`);
    assert(isRecord(raw.effortMap), `${path}.effortMap must be an object`);
    const entries: Partial<Record<ReasoningEffort, ReasoningEffort>> = {};
    for (const [key, value] of Object.entries(raw.effortMap)) {
      assert(isReasoningEffort(key), `${path}.effortMap has unknown level "${key}"`);
      assert(
        isReasoningEffort(value),
        `${path}.effortMap.${key} must be one of ${REASONING_EFFORT_LADDER.join(", ")}`,
      );
      entries[key] = value;
    }
    effortMap = entries;
  }

  let defaultEffort: ReasoningEffort | undefined;
  if (raw.defaultEffort !== undefined) {
    assert(wire !== "none", `${path}.defaultEffort is not allowed when wire is "none"`);
    assert(
      isReasoningEffort(raw.defaultEffort),
      `${path}.defaultEffort must be one of ${REASONING_EFFORT_LADDER.join(", ")}`,
    );
    defaultEffort = raw.defaultEffort;
  }

  let thinkingDisabled: ThinkingDisabledPolicy | undefined;
  if (raw.thinkingDisabled !== undefined) {
    assert(
      typeof raw.thinkingDisabled === "string" &&
        VALID_THINKING_DISABLED_POLICIES.includes(raw.thinkingDisabled as ThinkingDisabledPolicy),
      `${path}.thinkingDisabled must be one of ${VALID_THINKING_DISABLED_POLICIES.join(", ")}`,
    );
    thinkingDisabled = raw.thinkingDisabled as ThinkingDisabledPolicy;
    assert(
      !(thinkingDisabled === "to-low" && wire === "none"),
      `${path}.thinkingDisabled "to-low" requires an effort wire (wire is "none")`,
    );
  }

  const rawBlock: RawProviderReasoningConfig = {
    wire,
    ...(effortMap !== undefined ? { effortMap } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(thinkingDisabled !== undefined ? { thinkingDisabled } : {}),
  };
  const resolved = resolveProviderReasoning({
    type: ptype,
    reasoning: rawBlock,
  }) as ProviderReasoningConfig;
  resolvedReasoningCapabilities.add(resolved);
  explicitReasoningInputs.set(resolved, rawBlock);
  return resolved;
}

/**
 * Resolve an external provider's reasoning capability (design §1.4): an
 * explicit `reasoning` block wins (validated structurally); otherwise legacy
 * flags / `zaiWire` map to the equivalent capability, ignoring fields misplaced
 * on the other provider type (mirrors misplacedProviderFieldWarnings); with
 * none of those the capability is `wire: "none"` (explicit effort → 400).
 */
function resolveExternalProviderReasoning(
  raw: Record<string, unknown>,
  ptype: "anthropic" | "openai",
  defaultOutputConfigEffort: unknown,
  where: string,
): ProviderReasoningConfig {
  if (raw.reasoning !== undefined) {
    return validateExplicitReasoning(raw.reasoning, ptype, where);
  }
  const legacy: Record<string, unknown> = {
    type: ptype,
    ...(ptype === "openai" && raw.zaiWire !== undefined ? { zaiWire: raw.zaiWire } : {}),
    ...(ptype === "anthropic" && raw.passthroughOutputConfig === true
      ? {
          passthroughOutputConfig: true,
          ...(raw.mapThinkingDisabledToLow === true ? { mapThinkingDisabledToLow: true } : {}),
          ...(defaultOutputConfigEffort !== undefined ? { defaultOutputConfigEffort } : {}),
        }
      : {}),
  };
  const resolved = resolveProviderReasoning(legacy) as ProviderReasoningConfig;
  resolvedReasoningCapabilities.add(resolved);
  return resolved;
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
function validateExternalProvider(
  key: string,
  raw: unknown,
  ctx: ValidationContext,
): ExternalProviderConfig {
  const where = `config.providers.${key}`;
  assert(isRecord(raw), `${where} must be an object`);
  const ptype = typeof raw.type === "string" ? decodeMarkers(raw.type, ctx.table) : raw.type;
  assert(
    VALID_EXTERNAL_TYPES.includes(ptype as (typeof VALID_EXTERNAL_TYPES)[number]),
    `${where}.type must be one of ${VALID_EXTERNAL_TYPES.join(", ")}`,
  );
  const flatCredential = validateProviderCredentialField(raw, where, ctx) ?? "";
  const auth = typeof raw.auth === "string" ? decodeMarkers(raw.auth, ctx.table) : raw.auth;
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
      ? validateCredentialPool(raw.credentials, `${where}.credentials`, ctx)
      : flatCredential === ""
        ? []
        : [{ credential: flatCredential, label: DEFAULT_POOL_LABEL }];

  // Optional structural strings: present non-string fails fast. `hostTemplate`
  // presence is tracked from the string value (the only shape that builds an
  // origin); `workspaceId`/`region` may be absent when no placeholder needs
  // them, but a wrong-typed value is always a config error.
  const hostTemplate = decodeOptionalString(raw.hostTemplate, `${where}.hostTemplate`, ctx);
  const basePath = decodeOptionalString(raw.basePath, `${where}.basePath`, ctx);
  const workspaceId = decodeOptionalString(raw.workspaceId, `${where}.workspaceId`, ctx);
  const region = decodeOptionalString(raw.region, `${where}.region`, ctx);
  const baseUrlInput = decodeOptionalString(raw.baseUrl, `${where}.baseUrl`, ctx);

  // Regions map: validate + PRESERVE (each region independently skippable).
  // Built on a null prototype so an operator-supplied key can never touch
  // Object.prototype; dangerous keys are rejected outright.
  let regions: Record<string, ExternalProviderRegion> | undefined;
  if (raw.regions !== undefined) {
    assert(isRecord(raw.regions), `${where}.regions must be an object`);
    const map: Record<string, ExternalProviderRegion> = Object.create(null);
    for (const [regionKey, rawRegion] of Object.entries(raw.regions)) {
      assertSafeMapKey(regionKey, `${where}.regions`);
      map[regionKey] = validateExternalProviderRegion(key, regionKey, rawRegion, ctx);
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
    modelsUrl = decodeMarkers(assertString(raw.modelsUrl, `${where}.modelsUrl`), ctx.table);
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
  const defaultOutputConfigEffort =
    typeof raw.defaultOutputConfigEffort === "string"
      ? decodeMarkers(raw.defaultOutputConfigEffort, ctx.table)
      : raw.defaultOutputConfigEffort;
  assert(
    defaultOutputConfigEffort === undefined ||
      VALID_OUTPUT_CONFIG_EFFORTS.includes(defaultOutputConfigEffort as OutputConfigEffort),
    `${where}.defaultOutputConfigEffort must be one of ${VALID_OUTPUT_CONFIG_EFFORTS.join(", ")}`,
  );

  const zaiWire =
    raw.zaiWire === undefined ? undefined : validateZaiWire(raw.zaiWire, `${where}.zaiWire`, ctx);
  const contextWindows =
    raw.contextWindows === undefined
      ? undefined
      : validateContextWindows(raw.contextWindows, `${where}.contextWindows`, ctx);
  const providerType = ptype as "anthropic" | "openai";
  const reasoning = resolveExternalProviderReasoning(
    raw,
    providerType,
    defaultOutputConfigEffort,
    where,
  );

  return {
    type: providerType,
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
    ...(defaultOutputConfigEffort !== undefined
      ? { defaultOutputConfigEffort: defaultOutputConfigEffort as OutputConfigEffort }
      : {}),
    ...(raw.accountScoped === true ? { accountScoped: true } : {}),
    ...(zaiWire !== undefined ? { zaiWire } : {}),
    reasoning,
    ...(contextWindows !== undefined && contextWindows.length > 0 ? { contextWindows } : {}),
    modelsUrl,
    ...(regions !== undefined ? { regions } : {}),
    ...(inactiveReason !== undefined ? { inactiveReason } : {}),
  };
}

/**
 * Validate a clone provider entry (design §1.7): `{cloneOf, reasoning?, name?}`
 * only. A clone inherits every transport/credential/capability field from its
 * base provider BY REFERENCE (so the credential pool object is literally the
 * base's pool), may override only `reasoning` (validated against the inherited
 * `type`) and an optional display `name`, and may not declare any inherited
 * field (structural error naming the field). Chains are rejected: the base
 * must be a non-clone external provider.
 */
function validateCloneProvider(
  key: string,
  raw: Record<string, unknown>,
  bases: Record<string, ExternalProviderConfig>,
  rawEntries: Map<string, Record<string, unknown>>,
  ctx: ValidationContext,
): ExternalProviderConfig {
  const where = `config.providers.${key}`;
  const cloneOfRaw =
    typeof raw.cloneOf === "string" ? decodeMarkers(raw.cloneOf, ctx.table) : raw.cloneOf;
  assert(
    typeof cloneOfRaw === "string" && cloneOfRaw.length > 0,
    `${where}.cloneOf must be a non-empty provider id`,
  );
  assert(
    PROVIDER_ID_PATTERN.test(cloneOfRaw),
    `${where}.cloneOf "${cloneOfRaw}" must match ^[a-zA-Z0-9_-]+$`,
  );
  // Chains (including a self-reference) are rejected against the RAW entries:
  // a clone already validated earlier in this pass is present in `bases`, so
  // the raw check must run first.
  assert(
    rawEntries.get(cloneOfRaw)?.cloneOf === undefined,
    `${where}.cloneOf "${cloneOfRaw}" is itself a clone (clone chains are not allowed)`,
  );
  const base = bases[cloneOfRaw];
  if (base === undefined) {
    if (cloneOfRaw === "bedrock") {
      throw new ConfigError(`${where}.cloneOf must reference an external provider, not "bedrock"`);
    }
    throw new ConfigError(`${where}.cloneOf references unknown base provider "${cloneOfRaw}"`);
  }
  for (const field of Object.keys(raw)) {
    assert(
      CLONE_ALLOWED_FIELDS.has(field),
      `${where}.${field} cannot be declared on a clone provider (it inherits from "${cloneOfRaw}"; only cloneOf, reasoning, name are allowed)`,
    );
  }
  let name: string | undefined;
  if (raw.name !== undefined) {
    assert(
      typeof raw.name === "string" && raw.name.length > 0,
      `${where}.name must be a non-empty string`,
    );
    name = raw.name;
  }
  // A clone without its own `reasoning` block inherits the base capability
  // object; a declared block is validated against the inherited provider type.
  const reasoning =
    raw.reasoning !== undefined
      ? validateExplicitReasoning(raw.reasoning, base.type, where)
      : base.reasoning;
  return {
    ...base,
    cloneOf: cloneOfRaw,
    ...(name !== undefined ? { name } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

function validateExternalProviders(
  providers: Record<string, unknown>,
  ctx: ValidationContext,
): Record<string, ExternalProviderConfig> {
  const external: Record<string, ExternalProviderConfig> = Object.create(null);
  const rawEntries = new Map<string, Record<string, unknown>>();
  for (const [key, rawProvider] of Object.entries(providers)) {
    if (key === "bedrock") continue;
    assertSafeMapKey(key, "config.providers");
    assert(
      PROVIDER_ID_PATTERN.test(key),
      `config.providers key "${key}" must match ^[a-zA-Z0-9_-]+$`,
    );
    assert(isRecord(rawProvider), `config.providers.${key} must be an object`);
    rawEntries.set(key, rawProvider);
  }
  // Base providers validate first (a clone may reference a base declared later
  // in the object); clones validate second, seeing the raw entry set so a
  // reference to another clone is reported as a chain rather than unknown.
  for (const [key, rawProvider] of rawEntries) {
    if (rawProvider.cloneOf === undefined) {
      external[key] = validateExternalProvider(key, rawProvider, ctx);
    }
  }
  for (const [key, rawProvider] of rawEntries) {
    if (rawProvider.cloneOf !== undefined) {
      external[key] = validateCloneProvider(key, rawProvider, external, rawEntries, ctx);
    }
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

function validateLogging(raw: unknown, ctx: ValidationContext): LoggingConfig {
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
  const decodeDir = (value: unknown): unknown =>
    typeof value === "string" ? decodeMarkers(value, ctx.table) : value;
  // Bounded integer option: an absent/invalid value falls back to `dflt`.
  const intOption = (
    v: unknown,
    dflt: number,
    min: number,
    max = Number.MAX_SAFE_INTEGER,
  ): number => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : dflt);
  return {
    enabled: rawLogging.enabled === true,
    dir: stringOrDefault(decodeDir(rawLogging.dir), "./logs"),
    systemDir: stringOrDefault(decodeDir(rawLogging.systemDir), "system"),
    sessionDir: stringOrDefault(decodeDir(rawLogging.sessionDir), "sessions"),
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
 * Validate the optional `blockedModels` block (R2). Structural errors fail
 * fast: the block must be an array of non-empty strings, and each glob is
 * compiled (≤ 256 chars) so an invalid pattern is rejected with a
 * `config.blockedModels[i]` message. The validated array is frozen so the
 * compiled-matcher cache can key on its identity.
 */
function validateBlockedModels(
  raw: unknown,
  ctx: ValidationContext,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  assert(Array.isArray(raw), "config.blockedModels must be an array");
  const decoded = raw.map((entry, index) => {
    assert(typeof entry === "string", `config.blockedModels[${index}] must be a non-empty string`);
    return decodeMarkers(entry, ctx.table);
  });
  const frozen = Object.freeze(decoded);
  compileModelBlocklist(frozen); // validates non-empty / max length (ConfigError)
  return frozen;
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
  ctx: ValidationContext,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (raw === undefined) return undefined;
  assert(isRecord(raw), "config.virtualModels must be an object");
  const out: Record<string, readonly string[]> = Object.create(null);
  for (const [tierRaw, entries] of Object.entries(raw)) {
    const tier = decodeMarkers(tierRaw, ctx.table);
    assertSafeMapKey(tier, "config.virtualModels");
    assert(Array.isArray(entries), `config.virtualModels["${tier}"] must be an array`);
    const kept: string[] = [];
    for (const entry of entries) {
      if (typeof entry !== "string") continue;
      const decoded = decodeMarkers(entry, ctx.table);
      let parsed: CanonicalId;
      try {
        parsed = parseCanonicalId(decoded);
      } catch {
        continue;
      }
      if (parsed.provider === "virtual") continue; // no nested tiers
      kept.push(decoded);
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
  ctx: ValidationContext,
): Readonly<Record<string, Readonly<Record<string, number>>>> | undefined {
  if (raw === undefined) return undefined;
  assert(isRecord(raw), "config.experiments must be an object");
  const out: Record<string, Record<string, number>> = Object.create(null);
  for (const [tierRaw, weightsRaw] of Object.entries(raw)) {
    const tier = decodeMarkers(tierRaw, ctx.table);
    assertSafeMapKey(tier, "config.experiments");
    assert(isRecord(weightsRaw), `config.experiments["${tier}"] must be an object`);
    const candidates = virtualModels?.[tier];
    if (candidates === undefined) continue; // unknown tier — dropped (warned at load)
    const kept: Record<string, number> = Object.create(null);
    let hasPositive = false;
    for (const [candidateRaw, weight] of Object.entries(weightsRaw)) {
      const candidate = decodeMarkers(candidateRaw, ctx.table);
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
  return validateConfigWithContext(raw, {
    table: [],
    legacyEnvSecrets: new Set(),
    adminKeyWarnings: [],
  });
}

/** Tracked-interpolation validation (configFromText passes the marker table). */
function validateConfigWithContext(raw: unknown, ctx: ValidationContext): ProxyConfig {
  assert(isRecord(raw), "Config root must be an object");

  const server = validateServer(raw.server, ctx);
  const inboundAuth = validateInboundAuth(raw.inboundAuth, ctx);
  const admin = raw.admin === undefined ? undefined : validateAdmin(raw.admin, ctx);
  if (server.tlsPort !== undefined && admin !== undefined) {
    assert(
      server.tlsPort !== admin.port,
      "config.server.tlsPort must differ from config.admin.port",
    );
  }

  const primaryRegionRaw =
    typeof raw.primaryRegion === "string"
      ? decodeMarkers(raw.primaryRegion, ctx.table)
      : raw.primaryRegion;
  assert(
    VALID_REGION_KEYS.includes(primaryRegionRaw as RegionKey),
    `config.primaryRegion must be one of ${VALID_REGION_KEYS.join(", ")}`,
  );
  const primaryRegion = primaryRegionRaw as RegionKey;

  const profilePreferenceRaw =
    typeof raw.profilePreference === "string"
      ? decodeMarkers(raw.profilePreference, ctx.table)
      : raw.profilePreference;
  assert(
    VALID_PROFILE_PREFERENCES.includes(profilePreferenceRaw as ProfilePreference),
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

  const regions = validateRegions(raw.regions, primaryRegion, ctx);

  assert(isRecord(raw.providers), "config.providers must be an object");
  // An absent bedrock block disables Bedrock (external providers only).
  const bedrock =
    raw.providers.bedrock === undefined
      ? undefined
      : validateBedrockProvider(raw.providers.bedrock, ctx);
  const external = validateExternalProviders(raw.providers, ctx);
  const blockedModels = validateBlockedModels(raw.blockedModels, ctx);
  const virtualModels = validateVirtualModels(raw.virtualModels, ctx);
  const experiments = validateExperiments(raw.experiments, virtualModels, ctx);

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
    ...(admin !== undefined ? { admin } : {}),
    primaryRegion,
    profilePreference: profilePreferenceRaw as ProfilePreference,
    refreshIntervalMinutes: raw.refreshIntervalMinutes,
    claudeFallbackToMantle: raw.claudeFallbackToMantle,
    regions,
    providers: { ...(bedrock ? { bedrock } : {}), external },
    logging: validateLogging(raw.logging, ctx),
    chatPage,
    limits: validateLimits(raw.limits),
    maxFailoverAttempts: validateMaxFailoverAttempts(raw.maxFailoverAttempts),
    servingChangePing: raw.servingChangePing === true,
    // Sticky affinity defaults ON; only an explicit `false` disables it.
    stickySessions: raw.stickySessions !== false,
    ...(tokenOptimization !== undefined ? { tokenOptimization } : {}),
    ...(blockedModels !== undefined ? { blockedModels } : {}),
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
  const { text: interpolated, table } = interpolateEnvTracked(
    stripJsonComments(rawText),
    env,
    missing,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(interpolated);
  } catch (err) {
    throw new ConfigError(`${sourceLabel} is not valid JSON after processing`, { cause: err });
  }
  const ctx: ValidationContext = { table, legacyEnvSecrets: new Set(), adminKeyWarnings: [] };
  const validated = validateConfigWithContext(parsed, ctx);
  const legacySecretWarnings = [...ctx.legacyEnvSecrets]
    .sort()
    .map((name) => `legacy_env_secret:${name}`);
  const secretEnvMissingWarnings = [
    ...new Set(
      table
        .filter((entry) => entry.isFile && entry.resolved === "")
        .map((entry) => `secret_env_missing:${entry.name}`),
    ),
  ];
  const vmWarnings = droppedVirtualEntryWarnings(parsed, validated, table);
  for (const w of vmWarnings) console.warn(`config: ${w}`);
  // A per-type provider field set on the wrong `type` validates but is NEVER
  // read (router.ts wires each field per-type) — report each so an operator
  // does not believe a feature is on when it never runs. Non-fatal: the repo
  // degrades rather than fails on misplaced info.
  const misplaced = misplacedProviderFieldWarnings(validated);
  for (const w of misplaced) console.warn(`config: ${w}`);
  const expWarnings = droppedExperimentWarnings(parsed, validated, table);
  for (const w of expWarnings) console.warn(`config: ${w}`);
  const optimizerWarnings = tokenOptimizationWarnings(validated);
  for (const w of optimizerWarnings) console.warn(`config: ${w}`);
  const blockedWarnings = blockedModelWarnings(validated);
  for (const w of blockedWarnings) console.warn(`config: ${w}`);
  for (const w of ctx.adminKeyWarnings) console.warn(`config: ${w}`);
  // The 0.0.0.0 bind warning was already logged by validateServer; it is
  // surfaced here too so /status.json, /api/config/status, and doctor see it.
  const hostWarnings = serverHostWarnings(validated);
  const warnings = [
    ...(missing.size > 0 ? [...missing].sort() : []),
    ...legacySecretWarnings,
    ...secretEnvMissingWarnings,
    ...ctx.adminKeyWarnings,
    ...hostWarnings,
    ...misplaced,
    ...expWarnings,
    ...optimizerWarnings,
    ...blockedWarnings,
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
function droppedVirtualEntryWarnings(
  parsed: unknown,
  validated: ProxyConfig,
  table: readonly MarkerEntry[],
): string[] {
  if (!isRecord(parsed) || !isRecord(parsed.virtualModels)) return [];
  const warnings: string[] = [];
  for (const [tierRaw, entries] of Object.entries(parsed.virtualModels)) {
    if (!Array.isArray(entries)) continue; // structural — validateConfig already threw
    const tier = decodeMarkers(tierRaw, table);
    const kept = validated.virtualModels?.[tier] ?? [];
    for (const entry of entries) {
      const decoded = typeof entry === "string" ? decodeMarkers(entry, table) : entry;
      if (typeof decoded === "string" && kept.includes(decoded)) continue;
      const label = typeof decoded === "string" ? `"${decoded}"` : JSON.stringify(decoded);
      warnings.push(`virtualModels["${tier}"] dropped unusable entry ${label}`);
    }
  }
  return warnings;
}

/**
 * Load warnings for `blockedModels` interactions (non-fatal): a virtualModels
 * tier that references a blocked candidate, and a blocked glob that matches a
 * configured provider's canonical prefix (every model of that provider is
 * blocked). Emitted by {@link configFromText} into `loadWarnings`.
 */
function blockedModelWarnings(config: ProxyConfig): string[] {
  const globs = config.blockedModels;
  if (globs === undefined || globs.length === 0) return [];
  const warnings: string[] = [];
  for (const [tier, entries] of Object.entries(config.virtualModels ?? {})) {
    for (const entry of entries) {
      if (isBlockedCanonicalId(entry, globs)) {
        warnings.push(`blockedModels: virtualModels["${tier}"] references blocked "${entry}"`);
      }
    }
  }
  const matchesProvider = (prefixes: readonly string[]): boolean =>
    prefixes.some((prefix) => isBlockedCanonicalId(prefix, globs));
  for (const [key, provider] of Object.entries(config.providers.external)) {
    const backend = provider.type === "anthropic" ? "anthropic" : "openai";
    const profilePrefixes = provider.regions ? Object.keys(provider.regions) : ["global"];
    if (matchesProvider(profilePrefixes.map((prefix) => `${key}.${backend}.${prefix}.`))) {
      warnings.push(`blockedModels matches provider "${key}"`);
    }
  }
  if (config.providers.bedrock !== undefined) {
    const prefixes: string[] = [];
    for (const region of config.regions) {
      prefixes.push(`bedrock.converse.${region.key}.`, `bedrock.mantle.${region.key}.`);
    }
    if (matchesProvider(prefixes)) {
      warnings.push('blockedModels matches provider "bedrock"');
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
function droppedExperimentWarnings(
  parsed: unknown,
  validated: ProxyConfig,
  table: readonly MarkerEntry[],
): string[] {
  if (!isRecord(parsed) || !isRecord(parsed.experiments)) return [];
  const warnings: string[] = [];
  for (const [tierRaw, weightsRaw] of Object.entries(parsed.experiments)) {
    if (!isRecord(weightsRaw)) continue; // structural — validateConfig already threw
    const tier = decodeMarkers(tierRaw, table);
    if (validated.virtualModels?.[tier] === undefined) {
      warnings.push(`experiments["${tier}"] dropped — unknown virtual tier`);
      continue;
    }
    const kept = validated.experiments?.[tier];
    if (kept === undefined) {
      warnings.push(`experiments["${tier}"] dropped — no valid positive weights`);
      continue;
    }
    for (const candidateRaw of Object.keys(weightsRaw)) {
      const candidate = decodeMarkers(candidateRaw, table);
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

/** Literal value of an incoming secret field (plain string or literal ref), or undefined for refs. */
function literalSecretValue(secret: SecretInput): string | undefined {
  if (typeof secret === "string") return secret;
  return secret.kind === "literal" ? secret.value : undefined;
}

/** Identifier-only context for restore warnings (never secret values). */
interface SecretRefContext {
  readonly provider: string;
  readonly label: string;
}

/**
 * Restore the current SecretRef when an incoming literal equals the current
 * secret's call-time resolved value (display GET → save POST round-trip).
 * Refs in the incoming config (e.g. credentialFile path refs) stay as-is, and
 * changed values stay the new literal. If a ref-backed secret does NOT match
 * the live resolved value (e.g. a file rotated between GET and POST), the
 * literal is kept but a warn (provider/label only — never the value) records
 * that the ref was dropped.
 */
function restoreSecretInput(
  currentSecret: SecretInput,
  incomingSecret: SecretInput,
  context: SecretRefContext,
  env?: Record<string, string | undefined>,
): SecretInput {
  const incoming = literalSecretValue(incomingSecret);
  if (incoming === undefined) return incomingSecret;
  if (typeof currentSecret === "string" || currentSecret.kind === "literal") return incomingSecret;
  const resolved = readSecret(currentSecret, env).value ?? "";
  if (incoming === resolved) return currentSecret;
  logger.warn("secret ref did not match live value; saving literal", {
    provider: context.provider,
    label: context.label,
  });
  return incomingSecret;
}

/** Match next pool entries (positionally, then by label/name) and restore refs. */
function restorePool(
  currentPool: readonly CredentialPoolEntry[],
  nextPool: readonly CredentialPoolEntry[],
  provider: string,
  env?: Record<string, string | undefined>,
  labelPrefix = "",
): CredentialPoolEntry[] {
  return nextPool.map((entry, index) => {
    const positional = currentPool[index];
    const currentEntry =
      positional !== undefined && positional.label === entry.label && positional.name === entry.name
        ? positional
        : currentPool.find((c) => c.label === entry.label && c.name === entry.name);
    if (currentEntry === undefined) return entry;
    const credential = restoreSecretInput(
      currentEntry.credential,
      entry.credential,
      { provider, label: `${labelPrefix}${entry.label ?? `unnamed-#${index + 1}`}` },
      env,
    );
    return credential === entry.credential ? entry : { ...entry, credential };
  });
}

/**
 * Match inbound entries by label, with a legacy-raw-string fallback (display
 * loses the ref, so the derived label changes; match by resolved value shape).
 */
function restoreInboundKeys(
  currentKeys: readonly InboundKeyEntry[],
  nextKeys: readonly InboundKeyEntry[],
  env?: Record<string, string | undefined>,
): InboundKeyEntry[] {
  const used = new Set<number>();
  return nextKeys.map((entry) => {
    let matchedIndex = -1;
    for (let i = 0; i < currentKeys.length; i++) {
      const candidate = currentKeys[i] as InboundKeyEntry;
      if (!used.has(i) && candidate.label === entry.label) {
        matchedIndex = i;
        break;
      }
    }
    if (matchedIndex === -1 && isLegacyStringEntry(entry)) {
      const incomingValue = literalSecretValue(entry.secret);
      if (incomingValue !== undefined) {
        for (let i = 0; i < currentKeys.length; i++) {
          const candidate = currentKeys[i] as InboundKeyEntry;
          if (used.has(i) || !isLegacyStringEntry(candidate)) continue;
          if ((readSecret(candidate.secret, env).value ?? "") === incomingValue) {
            matchedIndex = i;
            break;
          }
        }
      }
    }
    if (matchedIndex === -1) return entry;
    used.add(matchedIndex);
    const currentEntry = currentKeys[matchedIndex] as InboundKeyEntry;
    const secret = restoreSecretInput(
      currentEntry.secret,
      entry.secret,
      { provider: "inbound", label: currentEntry.label },
      env,
    );
    if (secret === entry.secret && currentEntry.label === entry.label) return entry;
    return { ...entry, label: currentEntry.label, secret: toSecretRef(secret) };
  });
}

/**
 * Restore secret refs for admin key entries by label across the display→save
 * hop (same contract as {@link restoreInboundKeys}; label-match only — admin
 * entries always carry an explicit label and have no legacy string form).
 */
function restoreAdminKeys(
  currentKeys: readonly AdminKeyEntry[],
  nextKeys: readonly AdminKeyEntry[],
  env?: Record<string, string | undefined>,
): AdminKeyEntry[] {
  const used = new Set<number>();
  return nextKeys.map((entry) => {
    let matchedIndex = -1;
    for (let i = 0; i < currentKeys.length; i++) {
      const candidate = currentKeys[i] as AdminKeyEntry;
      if (!used.has(i) && candidate.label === entry.label) {
        matchedIndex = i;
        break;
      }
    }
    if (matchedIndex === -1) return entry;
    used.add(matchedIndex);
    const currentEntry = currentKeys[matchedIndex] as AdminKeyEntry;
    const secret = restoreSecretInput(
      currentEntry.secret,
      entry.secret,
      { provider: "admin", label: currentEntry.label },
      env,
    );
    if (secret === entry.secret) return entry;
    return { ...entry, secret: toSecretRef(secret) };
  });
}

/**
 * Preserve secret refs across the display→save hop: GET /api/config returns
 * resolved values, and a UI save posts them back as plain literals. For every
 * provider/bedrock/pool/region credential and inbound key whose incoming raw
 * value equals the current config's resolved secret value, restore the current
 * SecretRef — so `${NAME_FILE}`/`${VAR}` refs and credentialFile/keyFile paths
 * survive and resolved secrets are never persisted. Changed values stay literal.
 */
export function preserveSecretRefsFrom(
  current: ProxyConfig,
  next: ProxyConfig,
  env?: Record<string, string | undefined>,
): ProxyConfig {
  const bedrockNext = next.providers.bedrock;
  const bedrockCurrent = current.providers.bedrock;
  let bedrock = bedrockNext;
  if (bedrockNext !== undefined && bedrockCurrent !== undefined) {
    bedrock = {
      ...bedrockNext,
      credential: restoreSecretInput(
        bedrockCurrent.credential,
        bedrockNext.credential,
        { provider: "bedrock", label: "credential" },
        env,
      ),
    };
  }
  const external: Record<string, ExternalProviderConfig> = Object.create(null);
  // Base providers first: clones inherit the RESTORED base fields (pool/regions
  // object references) in the second pass, so a shared pool stays one object.
  for (const [key, p] of Object.entries(next.providers.external)) {
    if (p.cloneOf !== undefined) continue;
    const cur = current.providers.external[key];
    if (cur === undefined) {
      external[key] = p;
      continue;
    }
    const credentials = restorePool(cur.credentials, p.credentials, key, env);
    let regions: Record<string, ExternalProviderRegion> | undefined;
    if (p.regions !== undefined) {
      const restoredRegions: Record<string, ExternalProviderRegion> = Object.create(null);
      for (const [regionKey, r] of Object.entries(p.regions)) {
        const curRegion = cur.regions?.[regionKey];
        if (
          curRegion === undefined ||
          curRegion.credentials === undefined ||
          r.credentials === undefined
        ) {
          restoredRegions[regionKey] = r;
          continue;
        }
        const regionCredentials = restorePool(
          curRegion.credentials,
          r.credentials,
          key,
          env,
          `${regionKey}:`,
        );
        let restoredRegion: ExternalProviderRegion = { ...r, credentials: regionCredentials };
        const firstRegionCredential = regionCredentials[0];
        if (firstRegionCredential !== undefined) {
          restoredRegion = { ...restoredRegion, credential: firstRegionCredential.credential };
        }
        restoredRegions[regionKey] = restoredRegion;
      }
      regions = restoredRegions;
    }
    external[key] = {
      ...p,
      credentials,
      credential:
        credentials.length > 0 ? (credentials[0] as CredentialPoolEntry).credential : p.credential,
      ...(regions !== undefined ? { regions } : {}),
    };
  }
  for (const [key, p] of Object.entries(next.providers.external)) {
    if (p.cloneOf === undefined) continue;
    // Validation guarantees a clone's base is a configured non-clone external
    // provider, so the restored base exists in this map.
    const base = external[p.cloneOf] as ExternalProviderConfig;
    // Rebuild the clone from the RESTORED base so shared fields stay shared,
    // keeping the clone-only overrides (identity, display name, reasoning).
    external[key] = {
      ...base,
      cloneOf: p.cloneOf,
      ...(p.name !== undefined ? { name: p.name } : {}),
      ...(p.reasoning !== undefined ? { reasoning: p.reasoning } : {}),
      ...(p.inactiveReason !== undefined ? { inactiveReason: p.inactiveReason } : {}),
    };
  }
  const keys = restoreInboundKeys(current.inboundAuth.keys, next.inboundAuth.keys, env);
  const admin =
    next.admin === undefined
      ? undefined
      : current.admin === undefined
        ? next.admin
        : {
            ...next.admin,
            keys: restoreAdminKeys(current.admin.keys, next.admin.keys, env),
          };
  return Object.freeze({
    ...next,
    inboundAuth: { ...next.inboundAuth, keys },
    ...(admin !== undefined ? { admin } : {}),
    providers: {
      ...(bedrock !== undefined ? { bedrock } : {}),
      external,
    },
  });
}

/** Serialized shape of a provider credential: `credential` or `credentialFile`. */
interface SerializedSecretField {
  readonly field: "credential" | "credentialFile";
  readonly value: string;
}

/**
 * Serialize one provider secret: env/file `${VAR}` refs round-trip verbatim;
 * a literal-path file ref (keyFile/credentialFile origin) becomes a
 * `credentialFile`; literals keep the historical exact env-value restoration.
 */
function serializeSecretInput(
  secret: SecretInput,
  exact: (s: string) => string,
  displayRef?: (secret: SecretRef) => string,
): SerializedSecretField {
  if (typeof secret === "string" || secret.kind === "literal") {
    return {
      field: "credential",
      value: exact(typeof secret === "string" ? secret : secret.value),
    };
  }
  const origin = secretRefOrigins.get(secret);
  if (displayRef !== undefined) {
    if ("path" in secret && origin === undefined) {
      return { field: "credentialFile", value: exact(secret.path) };
    }
    return { field: "credential", value: displayRef(secret) };
  }
  if (origin !== undefined) return { field: "credential", value: origin };
  if ("path" in secret) return { field: "credentialFile", value: exact(secret.path) };
  return { field: "credential", value: secretEnvRef(secret) ?? "" };
}

/** A legacy raw-string inbound entry (no extras, derived label) stays a string. */
function isLegacyStringEntry(entry: InboundKeyEntry): boolean {
  if (
    entry.contextWindowTokens !== undefined ||
    entry.maxOutputTokens !== undefined ||
    entry.defaultEffort !== undefined
  ) {
    return false;
  }
  const derived = entry.label === derivedKeyLabel(entry.secret);
  return derived && (!("path" in entry.secret) || secretRefOrigins.has(entry.secret));
}

/** Options for {@link serializeConfig}. */
export interface SerializeConfigOptions {
  /**
   * Display mode (GET /api/config): resolve env/file secret refs to their
   * call-time values via readSecret (missing/unreadable → ""). Default
   * (false) is the save path: refs are written back verbatim so resolved
   * values are never persisted.
   */
  readonly resolveSecrets?: boolean;
}

/**
 * Serialize a validated ProxyConfig back to the raw config-file object shape.
 *
 * Save mode (default): secret refs (`${VAR}`, `${NAME_FILE}`, credentialFile/
 * keyFile paths) are written back verbatim from their SecretRefs, never as
 * resolved values; composite fields like modelsUrl have embedded env values
 * restored (exact / component-boundary matching when `env` is provided) — so
 * a UI save preserves env-driven config and never persists a secret meant to
 * live in the environment. Values not sourced from env are written literally
 * (LAN pod). Display mode (`resolveSecrets: true`) resolves refs instead.
 */
export function serializeConfig(
  config: ProxyConfig,
  env?: Record<string, string | undefined>,
  options?: SerializeConfigOptions,
): Record<string, unknown> {
  const resolveSecrets = options?.resolveSecrets === true;
  // Display mode never restores ${VAR} refs (it shows resolved values instead).
  const refs = env && !resolveSecrets ? buildEnvRefMap(env) : [];
  const exact = (s: string): string => (refs.length ? restoreExact(s, refs) : s);
  const embed = (s: string): string => (refs.length ? restoreEmbedded(s, refs) : s);
  // Display-mode resolver: call-time read with the provided env (or process.env).
  const displayRef = resolveSecrets
    ? (secret: SecretRef): string => readSecret(secret, env).value ?? ""
    : undefined;

  /**
   * Pool serialization rule: a one-entry pool with the default (or no) label
   * AND no display name round-trips as a flat credential field — byte-identical
   * to every existing single-key config, so a UI save churns nothing. A
   * labeled/named singleton or a multi-entry pool serializes as a
   * `credentials` array (labels + names preserved, secrets restored to refs /
   * credentialFile per entry). An empty pool round-trips as `credential: ""`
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
        const serialized = serializeSecretInput(only.credential, exact, displayRef);
        return { [serialized.field]: serialized.value };
      }
    }
    return {
      credentials: pool.map((e) => {
        const serialized = serializeSecretInput(e.credential, exact, displayRef);
        return {
          [serialized.field]: serialized.value,
          ...(e.label ? { label: e.label } : {}),
          ...(e.name ? { name: e.name } : {}),
        };
      }),
    };
  };

  /** TLS path serialization: refs restored via `exact` (paths are not secrets). */
  const serializeTls = (tls: TlsConfig): Record<string, unknown> => ({
    certFile: exact(tls.certFile),
    keyFile: exact(tls.keyFile),
  });

  /** Admin key serialization: always an object `{label, key|keyFile}`. */
  const serializeAdminKey = (entry: AdminKeyEntry): Record<string, unknown> => {
    const secret = entry.secret;
    const origin = secretRefOrigins.get(secret);
    const out: Record<string, unknown> = { label: entry.label };
    if (secret.kind === "literal") out.key = exact(secret.value);
    else if ("path" in secret && origin === undefined) out.keyFile = exact(secret.path);
    else if (displayRef !== undefined) out.key = displayRef(secret);
    else if (origin !== undefined) out.key = origin;
    else out.key = secretEnvRef(secret) ?? "";
    return out;
  };

  /** Inbound key serialization: ephemeral/legacy strings, objects otherwise. */
  const serializeInboundKey = (entry: InboundKeyEntry): string | Record<string, unknown> => {
    const secret = entry.secret;
    const origin = secretRefOrigins.get(secret);
    if (secret.kind === "literal" && isEphemeralInboundKey(secret.value)) {
      // Save path: an ephemeral key is a process artifact — write the bare ref
      // so it is never persisted and the next boot re-mints. Display path:
      // keep the literal so the operator can copy it.
      return !resolveSecrets && env !== undefined ? "${PROXY_INBOUND_KEY}" : secret.value;
    }
    if (isLegacyStringEntry(entry)) {
      if (secret.kind === "literal") return exact(secret.value);
      if (displayRef !== undefined) return displayRef(secret);
      if (origin !== undefined) return origin;
      return secretEnvRef(secret) ?? "";
    }
    const out: Record<string, unknown> = { label: entry.label };
    if (secret.kind === "literal") out.key = exact(secret.value);
    else if ("path" in secret && origin === undefined) out.keyFile = exact(secret.path);
    else if (displayRef !== undefined) out.key = displayRef(secret);
    else if (origin !== undefined) out.key = origin;
    else out.key = secretEnvRef(secret) ?? "";
    if (entry.contextWindowTokens !== undefined) {
      out.contextWindowTokens = entry.contextWindowTokens;
    }
    if (entry.maxOutputTokens !== undefined) out.maxOutputTokens = entry.maxOutputTokens;
    if (entry.defaultEffort !== undefined) out.defaultEffort = entry.defaultEffort;
    return out;
  };

  // Bedrock is optional: an absent block serializes with no `bedrock` key, and
  // a present-with-empty credential round-trips as "" (never as a strict
  // `${VAR}` ref — buildEnvRefMap skips empty env values, so the next boot of
  // a key-less setup still loads).
  const providers: Record<string, unknown> = {};
  if (config.providers.bedrock) {
    const bedrockSecret = serializeSecretInput(
      config.providers.bedrock.credential,
      exact,
      displayRef,
    );
    providers.bedrock = {
      type: "bedrock",
      [bedrockSecret.field]: bedrockSecret.value,
      hosts: {
        converse: config.providers.bedrock.hosts.converse,
        mantle: config.providers.bedrock.hosts.mantle,
        control: config.providers.bedrock.hosts.control,
      },
    };
  }
  for (const [key, p] of Object.entries(config.providers.external)) {
    // A clone round-trips in its RAW clone-only shape (design §1.7): inherited
    // transport/credential fields are never re-emitted and the base's secret
    // refs are not duplicated. Only an explicit clone `reasoning` block (one
    // that differs from the inherited base capability object) is emitted.
    if (p.cloneOf !== undefined) {
      const base = config.providers.external[p.cloneOf];
      const reasoningRaw =
        p.reasoning !== undefined && p.reasoning !== base?.reasoning
          ? explicitReasoningInputs.get(p.reasoning)
          : undefined;
      providers[key] = {
        cloneOf: p.cloneOf,
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(reasoningRaw !== undefined ? { reasoning: reasoningRaw } : {}),
      };
      continue;
    }
    // An explicit `reasoning` block round-trips with the ORIGINAL user fields
    // (partial effortMap stays partial); legacy-derived capabilities emit none.
    const reasoningRaw =
      p.reasoning !== undefined ? explicitReasoningInputs.get(p.reasoning) : undefined;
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
      ...(reasoningRaw !== undefined ? { reasoning: reasoningRaw } : {}),
      // Context-window guard rules round-trip verbatim (operator data, not secrets).
      ...(p.contextWindows ? { contextWindows: p.contextWindows } : {}),
      ...(p.modelsUrl !== "" || p.regions === undefined ? { modelsUrl: embed(p.modelsUrl) } : {}),
      ...(regions ? { regions } : {}),
    };
  }
  return {
    server: {
      host: config.server.host,
      port: config.server.port,
      ...(config.server.tlsPort !== undefined ? { tlsPort: config.server.tlsPort } : {}),
      ...(config.server.tls ? { tls: serializeTls(config.server.tls) } : {}),
    },
    inboundAuth: {
      keys: config.inboundAuth.keys.map(serializeInboundKey),
    },
    ...(config.admin !== undefined
      ? {
          admin: {
            port: config.admin.port,
            ...(config.admin.host !== undefined ? { host: config.admin.host } : {}),
            ...(config.admin.tls !== undefined ? { tls: serializeTls(config.admin.tls) } : {}),
            keys: config.admin.keys.map(serializeAdminKey),
          },
        }
      : {}),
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
    // Blocklist globs round-trip verbatim (operator routing policy, not secrets).
    ...(config.blockedModels ? { blockedModels: config.blockedModels } : {}),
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
