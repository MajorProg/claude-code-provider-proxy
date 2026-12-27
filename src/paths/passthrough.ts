/**
 * Path P — Claude native Anthropic passthrough (DESIGN §6.1).
 *
 * Both bedrock-runtime and bedrock-mantle expose `/anthropic/v1/messages` which
 * accept and return native Anthropic Messages, including streaming SSE, thinking
 * blocks, tool use, vision, and prompt caching. For Claude models we therefore
 * forward the request body nearly unchanged — rewriting the `model` field to the
 * resolved invocation id and stripping the handful of Claude Code ↔
 * Anthropic-public-API extensions the passthrough targets reject (see
 * `withModel` / `stripUnsupportedToolFields`) — and relay the response
 * byte-for-byte. No intermediate representation is involved.
 */
import { type OutputConfigEffort, VALID_OUTPUT_CONFIG_EFFORTS } from "../config.ts";
import { BadRequestError } from "../errors.ts";
import { buildAnthropicHeaders, type HeaderReader, postJson } from "../http/upstream.ts";
import { logger } from "../logging/logger.ts";
import type { RouteTarget } from "../router.ts";
import { keepAliveTee } from "../stream/keepalive-tee.ts";
import {
  assertUpstreamOk,
  type JsonObject,
  PASSTHROUGH_RELAY_HEADERS,
  relayHeadersFrom,
} from "./relay.ts";

/**
 * Top-level request fields the native-Anthropic passthrough targets reject.
 *
 * These are Claude Code ↔ Anthropic-public-API extensions that Bedrock's
 * `/anthropic/v1/messages` route (and most external Anthropic-compatible
 * providers) do not accept, failing with `400 <field>: Extra inputs are not
 * permitted`:
 *   - `context_management` — Anthropic's server-side context-editing/compaction
 *     config; unsupported upstream, dropping it just leaves context unmanaged
 *     server-side (Claude Code still manages the window client-side).
 *   - `output_config` — Anthropic structured-output/format config, unsupported
 *     by Bedrock and most external providers (rejected as
 *     `output_config.format`); dropping it falls back to normal free-form
 *     output. EXCEPTION: a provider that live-verifies `output_config` support
 *     (e.g. Meta Model API, where `output_config.effort` sets the reasoning
 *     effort) opts in via `passthroughOutputConfig`; for those the field is
 *     forwarded instead of stripped. Default = strip.
 *
 * Same rationale as the `anthropic-beta` header drop: unconditional removal
 * rather than a maintained allowlist, since none of the default passthrough
 * targets implement these and the set drifts as Claude Code evolves. Add new
 * offenders here as they surface.
 */
const ALWAYS_UNSUPPORTED_TOP_LEVEL_FIELDS = ["context_management"] as const;
const OUTPUT_CONFIG_FIELD = "output_config";

/**
 * Proxy extension field (never part of the Anthropic wire): an effort-ladder
 * value (`low|medium|high|xhigh|max`) a client may send instead of — or in
 * addition to — `output_config.effort`. ALWAYS stripped from outbound bodies
 * on this path (Anthropic-compatible providers reject unknown top-level
 * fields); on `passthroughOutputConfig` targets a valid value is mapped onto
 * `output_config.effort` when the client did not already set one. (The z.ai
 * OpenAI wire consumes the same field on Path M — see mantle.ts.)
 */
const CCPP_EFFORT_FIELD = "ccpp_reasoning_effort";
const CCPP_EXTENSION_PREFIX = "ccpp_";
/** Single shared valid-effort domain (config.ts), never a second hand-maintained list. */
const VALID_EFFORTS: ReadonlySet<string> = new Set<string>(VALID_OUTPUT_CONFIG_EFFORTS);
/** Max chars of an invalid effort value kept in the log line (never echo attacker text unbounded). */
const INVALID_EFFORT_LOG_MAX = 64;
/** Bounded set of recently-logged invalid effort values so a bad client can't spam the log. */
const INVALID_EFFORT_LOGGED = new Set<string>();
const INVALID_EFFORT_LOGGED_MAX = 64;

/** Per-target request sanitization switches (from the route's provider capabilities). */
export interface RequestSanitizeOptions {
  /** Keep top-level `output_config` (provider accepts it) instead of stripping. */
  readonly passthroughOutputConfig?: boolean;
  /**
   * Rewrite `thinking: {type: "disabled"}` to `output_config.effort: "low"`
   * (the thinking field is dropped) for reasoning endpoints that reject
   * disabled thinking with a 400.
   */
  readonly mapThinkingDisabledToLow?: boolean;
  /**
   * Strip fields unsupported endpoints reject from server-side `web_search_*`
   * tools (`max_uses`/`allowed_domains`/`blocked_domains`) and drop
   * unsupported `web_fetch_*` server tools. See
   * ExternalProviderConfig.sanitizeUnsupportedServerTools.
   */
  readonly sanitizeUnsupportedServerTools?: boolean;
  /**
   * Default `output_config.effort` (from provider config) applied when the
   * client set neither `output_config.effort` nor a valid
   * `ccpp_reasoning_effort`. Only honored together with
   * `passthroughOutputConfig`.
   */
  readonly defaultOutputConfigEffort?: OutputConfigEffort;
}

/** True for a plain (non-null, non-array) object. */
function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the inbound body explicitly disables reasoning (`thinking.type === "disabled"`). */
function isThinkingDisabled(thinking: unknown): boolean {
  return isPlainObject(thinking) && thinking.type === "disabled";
}

/**
 * Remove `defer_loading` (top level and nested under `custom`) from one tool
 * schema. Returns the same object when there is nothing to strip, so callers can
 * use identity to decide whether the request changed.
 */
function stripToolLoadingHints(tool: JsonObject): JsonObject {
  let t = tool;

  if ("defer_loading" in t) {
    const { defer_loading: _dropped, ...rest } = t;
    t = rest;
  }

  const custom = t.custom;
  if (isPlainObject(custom) && "defer_loading" in custom) {
    const { defer_loading: _dropped, ...customRest } = custom;
    t = { ...t, custom: customRest };
  }

  return t;
}

/**
 * Fields of an Anthropic server-side `web_search_*` tool that Meta Model API
 * live-verifiably rejects (probed 2026-12-27 against api.meta.ai): `max_uses`
 * fails with 400 `web_search field 'max_uses' is not supported`, and
 * `allowed_domains` / `blocked_domains` each fail with 400 "`tools[0]` did not
 * match any supported type". `user_location` and `citations` are accepted and
 * kept. Stripping only these keeps the (supported) server search usable —
 * the bare `web_search_20250305` tool returns 200 with server_tool_use.
 */
const WEB_SEARCH_UNSUPPORTED_FIELDS = ["max_uses", "allowed_domains", "blocked_domains"] as const;

/**
 * Sanitize one server-side tool for targets that implement them only
 * partially (opt-in `sanitizeUnsupportedServerTools`). Returns null to drop
 * the tool entirely, or the same object when nothing changed.
 *
 * - `web_search_*`: strip the fields listed above.
 * - `web_fetch_*`: Meta rejects every shape probed (`web_fetch_20250910` /
 *   `_20250305` / `_20250219`, bare / +max_uses / +citations /
 *   +max_content_tokens — all 400 "`tools[0]` did not match any supported
 *   type"), so no field stripping can make it work; dropping the tool lets
 *   the rest of the request proceed instead of failing it wholesale.
 *   (Claude Code's client-side WebFetch custom tool is unaffected.)
 * - anything else: untouched.
 */
function sanitizeServerTool(tool: JsonObject): JsonObject | null {
  const type = typeof tool.type === "string" ? tool.type : "";
  if (type.startsWith("web_fetch_")) return null;
  if (!type.startsWith("web_search_")) return tool;

  let t = tool;
  for (const field of WEB_SEARCH_UNSUPPORTED_FIELDS) {
    if (field in t) {
      const { [field]: _dropped, ...rest } = t;
      t = rest;
    }
  }
  return t;
}

/**
 * Log an invalid `ccpp_reasoning_effort` value once per distinct (truncated)
 * value: a misbehaving client must not be able to spam the log with arbitrary
 * strings, and the value echoed is bounded.
 */
function logInvalidEffort(rawEffort: unknown): void {
  const value = typeof rawEffort === "string" ? rawEffort : JSON.stringify(rawEffort);
  const truncated =
    value.length > INVALID_EFFORT_LOG_MAX ? `${value.slice(0, INVALID_EFFORT_LOG_MAX)}…` : value;
  if (INVALID_EFFORT_LOGGED.has(truncated)) return;
  INVALID_EFFORT_LOGGED.add(truncated);
  if (INVALID_EFFORT_LOGGED.size > INVALID_EFFORT_LOGGED_MAX) {
    const oldest = INVALID_EFFORT_LOGGED.values().next().value;
    if (oldest !== undefined) INVALID_EFFORT_LOGGED.delete(oldest);
  }
  logger.warn("ccpp_reasoning_effort_invalid_ladder_value", { effort: truncated });
}

/**
 * Strip request fields the upstream native-Anthropic route rejects but that are
 * safe to omit, plus the opt-in capability rewrites.
 *
 * Shapes cleaned:
 *   - top-level extension fields (see `ALWAYS_UNSUPPORTED_TOP_LEVEL_FIELDS`;
 *     `output_config` is kept for `passthroughOutputConfig` targets);
 *   - every `ccpp_*` proxy request extension (effort ladder, request id, …);
 *   - `thinking: {type: "disabled"}` → `output_config.effort: "low"` for
 *     `mapThinkingDisabledToLow` + `passthroughOutputConfig` targets;
 *   - `defer_loading` (deferred/lazy tool loading) — a Claude Code tool-schema
 *     field Bedrock rejects as `tools.N.custom.defer_loading`. Claude Code has
 *     placed it both at the tool top level and nested under `custom` across
 *     versions, so we remove both. Dropping it only disables a loading hint; the
 *     tool itself is forwarded unchanged.
 *
 * Mirrors the header-side `anthropic-beta` drop: these are Claude Code ↔
 * Anthropic-public-API niceties that the passthrough targets do not implement.
 */
function stripUnsupportedFields(
  body: Record<string, unknown>,
  options: RequestSanitizeOptions = {},
): Record<string, unknown> {
  let next = body;

  // The proxy's own `ccpp_*` request extensions (effort ladder, request id, …)
  // are NEVER forwarded — unknown top-level fields are rejected upstream. Drop
  // every `ccpp_*` field in ONE pass, capturing `ccpp_reasoning_effort` first
  // so a valid ladder value can be mapped below. An invalid value is logged
  // (truncated + deduped) and ignored, never forwarded.
  const rawEffort = next[CCPP_EFFORT_FIELD];
  let ccppEffort: OutputConfigEffort | undefined;
  if (typeof rawEffort === "string" && VALID_EFFORTS.has(rawEffort)) {
    ccppEffort = rawEffort as OutputConfigEffort;
  } else if (rawEffort !== undefined) {
    logInvalidEffort(rawEffort);
  }
  const ccppKeys = Object.keys(next).filter((key) => key.startsWith(CCPP_EXTENSION_PREFIX));
  if (ccppKeys.length > 0) {
    const withoutExtensions: Record<string, unknown> = {};
    for (const key of Object.keys(next)) {
      if (!key.startsWith(CCPP_EXTENSION_PREFIX)) withoutExtensions[key] = next[key];
    }
    next = withoutExtensions;
  }

  // Top-level extension fields. `output_config` is stripped unless the target
  // opted in (provider accepts it — e.g. Meta Model API's effort control).
  const strippedFields: readonly string[] = options.passthroughOutputConfig
    ? ALWAYS_UNSUPPORTED_TOP_LEVEL_FIELDS
    : [...ALWAYS_UNSUPPORTED_TOP_LEVEL_FIELDS, OUTPUT_CONFIG_FIELD];
  for (const field of strippedFields) {
    if (field in next) {
      const { [field]: _dropped, ...rest } = next;
      next = rest;
    }
  }

  // Clients that disable thinking send `thinking: {type: "disabled"}`. Some
  // reasoning endpoints reject disabled reasoning outright (Meta: 400
  // "reasoning_effort 'none' is not supported"); for those (opt-in flag) map it
  // to the lowest effort instead: drop `thinking` and set
  // `output_config.effort: "low"` unless the client already chose an effort.
  //
  // Effort precedence (highest first): the client's own `output_config.effort`
  // > a valid `ccpp_reasoning_effort` extension > the thinking-disabled "low"
  // rewrite > the provider's `defaultOutputConfigEffort`. The extension and
  // the provider default are only honored on `passthroughOutputConfig`
  // targets (the only ones that accept `output_config` at all); the disabled
  // rewrite needs BOTH `mapThinkingDisabledToLow` AND `passthroughOutputConfig`
  // (otherwise it would re-introduce a stripped field), and the provider
  // default is never injected when the client explicitly disabled thinking.
  const thinkingDisabledRequested = isThinkingDisabled(next.thinking);
  const thinkingDisabled =
    options.mapThinkingDisabledToLow === true &&
    options.passthroughOutputConfig === true &&
    thinkingDisabledRequested;
  if (thinkingDisabled) {
    const { thinking: _thinking, ...rest } = next;
    next = rest;
  }
  const existingConfig = next[OUTPUT_CONFIG_FIELD];
  const existingEffort =
    isPlainObject(existingConfig) && typeof existingConfig.effort === "string"
      ? existingConfig.effort
      : undefined;
  const resolvedEffort =
    existingEffort ??
    (options.passthroughOutputConfig ? ccppEffort : undefined) ??
    (thinkingDisabled ? "low" : undefined) ??
    (options.passthroughOutputConfig && !thinkingDisabledRequested
      ? options.defaultOutputConfigEffort
      : undefined);
  if (resolvedEffort !== undefined && existingEffort === undefined) {
    const baseConfig = isPlainObject(existingConfig) ? existingConfig : {};
    next = { ...next, [OUTPUT_CONFIG_FIELD]: { ...baseConfig, effort: resolvedEffort } };
  }

  // Per-tool `defer_loading` (top level and nested under `custom`), plus the
  // opt-in server-tool sanitization (unsupported `web_search_*` fields
  // stripped; unsupported `web_fetch_*` tools dropped — see sanitizeServerTool).
  const tools = next.tools;
  if (Array.isArray(tools)) {
    let toolsChanged = false;
    let droppedServerTools = 0;
    const sanitized: unknown[] = [];
    for (const tool of tools) {
      if (!isPlainObject(tool)) {
        sanitized.push(tool);
        continue;
      }
      let cleaned: JsonObject | null = stripToolLoadingHints(tool);
      if (cleaned !== tool) toolsChanged = true;
      if (options.sanitizeUnsupportedServerTools === true) {
        const serverCleaned = sanitizeServerTool(cleaned);
        if (serverCleaned === null) {
          toolsChanged = true;
          droppedServerTools += 1;
          continue;
        }
        if (serverCleaned !== cleaned) toolsChanged = true;
        cleaned = serverCleaned;
      }
      sanitized.push(cleaned);
    }
    if (droppedServerTools > 0) {
      logger.debug("dropped unsupported web_fetch server tools for passthrough target", {
        dropped: droppedServerTools,
      });
    }
    if (toolsChanged) next = { ...next, tools: sanitized };
  }

  return next;
}

/**
 * Content-block types Claude Code's inline-tools / mid-conversation-tool-changes
 * betas use to deliver tool updates mid-conversation.
 */
const INLINE_TOOL_BLOCK_TYPES = new Set(["tool_addition", "tool_removal"]);

/**
 * Normalize Claude Code's inline tool changes for third-party Anthropic-
 * compatible providers (DeepSeek, z.ai).
 *
 * With the `inline-tools-2026-09-15` / `mid-conversation-tool-changes-2026-07-01`
 * betas active, Claude Code inserts a synthetic `role: "system"` message whose
 * content is an array of `tool_addition` / `tool_removal` blocks:
 *
 *   { type: "tool_addition", tool: { type: "tool_definition", definition: {...} } }
 *   { type: "tool_removal",  tool: { type: "tool_reference", name: "..." } }
 *
 * Native Anthropic implements that shape; the external Anthropic-compatible
 * providers implement only part of it (measured against api.deepseek.com):
 *   - `tool_addition` + `tool_definition` → 422 `unknown variant
 *     `tool_definition`, expected `tool_reference``;
 *   - `tool_addition` + `tool_reference` → accepted, but only when the named
 *     tool is already declared in `tools[]` (otherwise 400 "references unknown
 *     tool");
 *   - `tool_removal` → not a known content block at all (422).
 *
 * Rewrite to the subset they do support — the same shape Claude Code itself
 * falls back to when the inline-tools beta is refused: hoist every inline
 * definition into `tools[]`, point each addition at it by reference, and drop
 * removals (there is no per-turn tool set upstream to prune; the tool simply
 * stays declared for the rest of the request).
 *
 * Native Anthropic and Bedrock traffic must NOT be normalized here — they
 * implement the original shape — so callers gate this on `externalAnthropic`.
 */
function hoistInlineToolBlocks(body: JsonObject): JsonObject {
  const messages = body.messages;
  if (!Array.isArray(messages)) return body;

  const definitions = new Map<string, JsonObject>();
  let changed = false;
  const outbound: unknown[] = [];

  for (const message of messages) {
    if (!isPlainObject(message) || !Array.isArray(message.content)) {
      outbound.push(message);
      continue;
    }

    const kept: unknown[] = [];
    let messageChanged = false;
    for (const block of message.content) {
      if (
        !isPlainObject(block) ||
        typeof block.type !== "string" ||
        !INLINE_TOOL_BLOCK_TYPES.has(block.type)
      ) {
        kept.push(block);
        continue;
      }

      changed = true;
      messageChanged = true;
      const tool = isPlainObject(block.tool) ? block.tool : undefined;
      const definition = isPlainObject(tool?.definition) ? tool.definition : undefined;
      const name =
        typeof definition?.name === "string"
          ? definition.name
          : typeof tool?.name === "string"
            ? tool.name
            : undefined;

      if (block.type === "tool_addition") {
        // Definition-carrying blocks are hoisted into `tools[]`; reference-only
        // additions just need the tool to be declared there.
        if (definition && name !== undefined && !definitions.has(name)) {
          definitions.set(name, definition);
        }
        // An unnamed addition cannot be resolved upstream — drop it.
        if (name !== undefined) {
          kept.push({ ...block, tool: { type: "tool_reference", name } });
        }
      }

      // `tool_removal`: unsupported upstream (422); dropping it keeps the tool
      // declared for this request only, which is the closest representable shape.
    }

    // A carrier message that held nothing but inline tool changes has no payload
    // left, and an empty content array is itself invalid upstream.
    if (kept.length === 0 && message.content.length > 0) continue;
    outbound.push(messageChanged ? { ...message, content: kept } : message);
  }

  if (!changed) return body;

  const existing = Array.isArray(body.tools) ? body.tools : [];
  const declared = new Set(
    existing.map((tool) =>
      isPlainObject(tool) && typeof tool.name === "string" ? tool.name : undefined,
    ),
  );
  const hoisted: unknown[] = [];
  for (const [name, definition] of definitions) {
    if (!declared.has(name)) hoisted.push(stripToolLoadingHints(definition));
  }

  const tools =
    hoisted.length > 0 || Array.isArray(body.tools) ? [...existing, ...hoisted] : undefined;
  return tools === undefined
    ? { ...body, messages: outbound }
    : { ...body, messages: outbound, tools };
}

/**
 * Rewrite a single `\0` escape in a JSON-Schema `pattern` string to the
 * portable `\x00` form — but only when the backslash is a real escape start
 * (an EVEN run of backslashes immediately before it). `\\0` (an escaped
 * backslash followed by a literal `0`) is left alone: rewriting it would turn
 * "literal backslash, then 0" into "literal backslash, then x00", changing the
 * validation semantics. Octal-looking `\012` escapes are left exactly as sent.
 */
function rewriteNulEscape(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\" && pattern[i + 1] === "0" && !/[0-9]/.test(pattern[i + 2] ?? "")) {
      let run = 0;
      for (let j = i; j >= 0 && pattern[j] === "\\"; j--) run++;
      if (run % 2 === 1) {
        out += "\\x00";
        i += 2;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Deep-rewrite the one non-portable regex escape that fails whole requests on
 * the external Anthropic-compatible providers.
 *
 * A JSON-Schema `pattern` is compiled by the *provider*, not by us. `\0` (NUL)
 * is a legal ECMAScript escape but not a legal escape in the provider's engine,
 * and DeepSeek rejects the entire request when it meets one:
 *
 *   400 Invalid schema for function 'mcp__control-mcp__agent_mint':
 *       "^\\/[^\\0]+$" is not a "regex"
 *
 * `\x00` means the same thing and is accepted (measured against
 * api.deepseek.com; `\012`-style octal escapes are rejected there too), so this
 * rewrites the escape rather than dropping the pattern — a value-level,
 * semantics-preserving repair. Only `\0` not followed by a digit is touched, so
 * an octal-looking `\012` is left exactly as sent rather than being silently
 * reinterpreted into a different character.
 *
 * Nothing else is rewritten. Other constructs are either accepted by that
 * validator (a lookahead was measured to pass) or are genuinely different
 * expressions upstream, where guessing a replacement would change validation
 * semantics. Those are the MCP server's bug to fix, and `chimera-control-mcp`'s
 * schema test guards its own surface against them.
 */
function rewriteNulEscapes(value: unknown, onRewrite: () => void): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((child) => {
      const rewritten = rewriteNulEscapes(child, onRewrite);
      if (rewritten !== child) changed = true;
      return rewritten;
    });
    return changed ? next : value;
  }

  if (!isPlainObject(value)) return value;

  let changed = false;
  const next: JsonObject = {};
  for (const [key, child] of Object.entries(value)) {
    let out = child;
    if (key === "pattern" && typeof child === "string") {
      const replaced = rewriteNulEscape(child);
      if (replaced !== child) {
        onRewrite();
        out = replaced;
      }
    } else {
      out = rewriteNulEscapes(child, onRewrite);
    }
    if (out !== child) changed = true;
    next[key] = out;
  }
  return changed ? next : value;
}

/**
 * Apply `rewriteNulEscapes` to every tool schema in the request, for external
 * Anthropic-compatible targets only. Returns the original body when nothing
 * was rewritten, so the caller's single-clone accounting (PC6) still holds.
 */
function normalizeExternalToolPatterns(body: JsonObject): JsonObject {
  const tools = body.tools;
  if (!Array.isArray(tools)) return body;

  let rewrites = 0;
  const next = rewriteNulEscapes(tools, () => {
    rewrites += 1;
  });
  if (rewrites === 0) return body;

  logger.debug("rewrote non-portable \\0 escapes in tool schema patterns", { rewrites });
  return { ...body, tools: next };
}

/**
 * Rewrite the `model` field and strip request fields the passthrough targets
 * reject (see `stripUnsupportedFields`).
 *
 * PC6: this is a near-verbatim path, so avoid redundant O(body) copies. We clone
 * the caller's body AT MOST ONCE: `stripUnsupportedFields` already returns a
 * fresh object only when it actually dropped a field (otherwise the original),
 * so — to always set `model` without mutating the shared `parsed` body the
 * logging tee reads (TC9) — we mutate the stripped object in place only when it
 * is a fresh clone, and otherwise make the single shallow clone here.
 */
export function withModel(
  body: Record<string, unknown>,
  invocationId: string,
  options: RequestSanitizeOptions & { readonly externalAnthropic?: boolean } = {},
): Record<string, unknown> {
  let stripped = stripUnsupportedFields(body, options);
  if (options.externalAnthropic) {
    // Hoist first, so definitions that arrived inline are repaired too.
    stripped = normalizeExternalToolPatterns(hoistInlineToolBlocks(stripped));
  }
  if (stripped !== body) {
    // `stripped` is already a fresh, non-shared clone — safe to mutate in place.
    stripped.model = invocationId;
    return stripped;
  }
  // Nothing was stripped; make exactly one shallow clone to set `model` without
  // touching the shared caller body.
  return { ...body, model: invocationId };
}

/**
 * Handle a `/v1/messages` request for a Claude model via passthrough.
 *
 * @param route     Resolved passthrough target (must be translationPath "passthrough").
 * @param inbound   Inbound request headers (for anthropic-version).
 * @param bearer    Outbound Bedrock bearer credential.
 * @param parsed    The inbound request body, already parsed once by the caller.
 * @returns A Response mirroring the upstream (JSON or SSE stream) to relay to the client.
 */
export async function handlePassthroughMessages(
  route: RouteTarget,
  inbound: HeaderReader,
  bearer: string,
  parsed: JsonObject,
  authStyle: "x-api-key" | "bearer" = "x-api-key",
  signal?: AbortSignal,
): Promise<Response> {
  const streaming = parsed.stream === true;
  const outboundBody = JSON.stringify(withModel(parsed, route.invocationId, route));
  const headers = buildAnthropicHeaders(inbound, bearer, authStyle);
  const url = streaming ? route.streamPath : route.path;

  // PC2: a message body is NEVER replayed on a status code — streaming OR
  // non-streaming. A 5xx/429 the upstream returns AFTER it has begun (or
  // finished) processing the request (e.g. a 502/504 emitted once the model
  // generated) would be replayed as a second, double-billed generation, so
  // `retryTransientStatus` is off on both faces. Pre-response CONNECTION errors
  // (thrown before any response) are still retried regardless — they are
  // independent of this flag.
  //
  // `retryRateLimit: false`: 429s are the failover engine's business — a rate
  // limit is a decision about the credential/account, not a transport blip, so
  // re-sending the same body on the same throttled key just hammers the limiter.
  const opts = {
    ...(signal ? { signal } : {}),
    retryTransientStatus: false,
    retryRateLimit: false,
  };
  const upstream = await postJson(url, headers, outboundBody, opts);

  // Relay upstream errors with their body preserved (DESIGN §9.1).
  await assertUpstreamOk(upstream, route);

  // Relay response — including SSE — with upstream content-type + cache-control.
  const relayHeaders = relayHeadersFrom(upstream, PASSTHROUGH_RELAY_HEADERS);
  // P1: for a streaming passthrough, wrap the verbatim upstream body in a
  // byte-preserving keep-alive idle-tee. Path P injects no synthetic pings of
  // its own, so a long silent tool/thinking gap on a provider that doesn't ping
  // would trip Claude Code's ~180s idle watchdog. The tee passes all bytes
  // through unchanged and only interleaves standard `event: ping` frames into
  // idle gaps. Non-streaming responses are returned as-is.
  const relayBody = streaming && upstream.body ? keepAliveTee(upstream.body) : upstream.body;
  return new Response(relayBody, { status: upstream.status, headers: relayHeaders });
}

/**
 * Handle a `/v1/messages/count_tokens` request for a Claude model via passthrough.
 */
export async function handlePassthroughCountTokens(
  route: RouteTarget,
  inbound: HeaderReader,
  bearer: string,
  parsed: JsonObject,
  authStyle: "x-api-key" | "bearer" = "x-api-key",
  signal?: AbortSignal,
): Promise<Response> {
  if (!route.countTokensPath) {
    throw new BadRequestError("count_tokens is not supported for this model");
  }

  const outboundBody = JSON.stringify(withModel(parsed, route.invocationId, route));
  const headers = buildAnthropicHeaders(inbound, bearer, authStyle);
  const upstream = await postJson(route.countTokensPath, headers, outboundBody, {
    ...(signal ? { signal } : {}),
    retryRateLimit: false,
  });

  await assertUpstreamOk(upstream, route);
  // Relay the same headers as the messages path (content-type + cache-control)
  // — previously count_tokens dropped cache-control, an accidental divergence.
  const relayHeaders = relayHeadersFrom(upstream, PASSTHROUGH_RELAY_HEADERS);
  return new Response(upstream.body, { status: upstream.status, headers: relayHeaders });
}
