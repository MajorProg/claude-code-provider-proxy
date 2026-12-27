/**
 * HTTP server entrypoint (DESIGN §9).
 *
 * Wires config loading, outbound token provisioning, and live model discovery,
 * and serves:
 *   - GET  /                         registry status page (HTML)
 *   - GET  /status.json              registry snapshot (JSON)
 *   - GET  /v1/models                discovered canonical model ids
 *   - POST /v1/messages              inference (translation paths P/C/M)
 *   - POST /v1/messages/count_tokens token counting
 *   - HEAD /api/hello                connection-warming probe -> 204 (unlogged)
 *   - GET  /providers                providers status page (HTML)
 *   - GET  /api/providers/status     per-provider discovery + key-cooldown state
 *   - GET  /metrics                  Prometheus counters (key-gated)
 *   - GET  /api/logs/analytics       day × tier × provider token analytics
 *
 * All inference translation handlers (Paths P/C/M) are fully wired. All
 * model/registry data shown is real, discovered at runtime — never hardcoded.
 *
 * Auth surfaces (DESIGN §8.1): the inference endpoints AND the entire
 * management/observability surface (/config, /api/config*, /logs, /api/logs/*,
 * /api/chat) require the inbound key. LAN-only bind is an additional mitigation,
 * not the access control itself.
 */
import { credentialState, resolveBedrockMode } from "./auth/bedrock-mode.ts";
import { generateShortLivedBedrockToken } from "./auth/bedrock-token.ts";
import { authenticateInbound } from "./auth/inbound.ts";
import { BEDROCK_DEV_SENTINELS } from "./auth/token-provider.ts";
import {
  type CredentialPoolEntry,
  externalProviderOrigin,
  loadConfigResilient,
  type ProxyConfig,
  saveConfig,
  serializeConfig,
  validateConfig,
} from "./config.ts";
import {
  BadRequestError,
  PayloadTooLargeError,
  ProviderDisabledError,
  ProxyError,
  UnauthorizedError,
  UpstreamError,
} from "./errors.ts";
import {
  CredentialCooldownStore,
  estimateInputTokensFromBytes,
  executeWithFailover,
  isClientDisconnect,
} from "./failover.ts";
import { renderChatPageHtml } from "./http/chat-page.ts";
import { renderConfigPageHtml } from "./http/config-page.ts";
import { renderLogViewerHtml } from "./http/log-viewer-page.ts";
import { renderProvidersPageHtml } from "./http/providers-page.ts";
import { buildRegistrySnapshot, renderRegistryHtml } from "./http/registry-page.ts";
import { preconnectOrigin } from "./http/upstream.ts";
import { buildZip, ZipLimitError } from "./http/zip.ts";
import {
  type CaptureContext,
  captureTurn,
  extractRequestTelemetry,
  summarizeTools,
} from "./logging/capture.ts";
import { LogStore } from "./logging/log-store.ts";
import { errorMessage, logger, newRequestId } from "./logging/logger.ts";
import { metricsRegistry } from "./logging/metrics.ts";
import { computePromptSurface } from "./logging/prompt-surface.ts";
import {
  currentRequestContext,
  type RequestServingInfo,
  requestContext,
  servingKeyToken,
  updateRequestContext,
} from "./logging/request-context.ts";
import { noteServing } from "./logging/serving-alert.ts";
import { formatCanonicalId, parseCanonicalId } from "./model/canonical-id.ts";
import {
  type Catalog,
  CatalogManager,
  createHttpDiscoveryClient,
  type RegionTokenProvider,
} from "./model/catalog.ts";
import { optimizeContext } from "./paths/context-optimizer.ts";
import { handleConverseMessages } from "./paths/converse.ts";
import { handleMantleMessages } from "./paths/mantle.ts";
import { normalizeMcpContentBlocks } from "./paths/mcp-blocks.ts";
import { handlePassthroughCountTokens, handlePassthroughMessages } from "./paths/passthrough.ts";
import {
  assertInboundLimits,
  type JsonObject,
  parseJsonObject,
  readBodyWithLimit,
} from "./paths/relay.ts";
import { type route, VIRTUAL_PROVIDER, virtualTierStatuses } from "./router.ts";
import { SessionAffinityStore } from "./session-affinity.ts";

const CONFIG_PATH = Bun.env.CONFIG_PATH ?? "config.local.jsonc";

/** Default max_tokens for the built-in chat test page when the body omits it. */
const DEFAULT_CHAT_MAX_TOKENS = 1024;

/** Parse the bind port from env with a NaN/range guard (fail fast, not a silent NaN). */
function resolvePort(): number {
  const raw = Bun.env.PORT;
  if (raw === undefined || raw === "") return 8787;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n >= 65536) {
    throw new Error(`Invalid PORT env value "${raw}": must be an integer in (0, 65536)`);
  }
  return n;
}
const PORT = resolvePort();
// Effective bind host: explicit HOST env (set to the LAN ${BIND_IP} by the CLI
// in local mode, or by compose in Docker) wins; otherwise fall back to the
// config's server.host (see main()); final fallback is loopback.
const HOST_ENV = Bun.env.HOST;

/** Max chars of an upstream error body to include in a single log line. */
const MAX_UPSTREAM_BODY_LOG_CHARS = 2000;

/** Truncate an upstream body for logging so one bad response can't flood logs. */
function truncateForLog(body: string): string {
  return body.length > MAX_UPSTREAM_BODY_LOG_CHARS
    ? `${body.slice(0, MAX_UPSTREAM_BODY_LOG_CHARS)}…[+${body.length - MAX_UPSTREAM_BODY_LOG_CHARS} chars]`
    : body;
}

/**
 * (isClientDisconnect moved to src/failover.ts — shared with the failover
 * engine, which must never retry a client-driven abort.)
 */

export function errorResponse(
  err: unknown,
  ctx?: { requestId?: string; method?: string; path?: string },
): Response {
  // A client disconnect (inbound request aborted) is expected, not a failure.
  // The socket is already gone, so the returned Response is never delivered;
  // log at info without a stack and return a benign 499-style body.
  if (isClientDisconnect(err)) {
    logger.info("request aborted by client", {
      requestId: ctx?.requestId,
      method: ctx?.method,
      path: ctx?.path,
    });
    return Response.json(
      { type: "error", error: { type: "api_error", message: "Client closed request" } },
      { status: 499 },
    );
  }
  if (err instanceof ProxyError) {
    // Serving enrichment, same as the completion line: which key/model the
    // failing attempt used (read from the request context, when present).
    const serving = currentRequestContext();
    const base = {
      requestId: ctx?.requestId,
      method: ctx?.method,
      path: ctx?.path,
      status: err.status,
      type: err.type,
      message: err.message,
      ...(serving?.requestedModel !== undefined ? { requested: serving.requestedModel } : {}),
      ...(serving?.provider !== undefined && serving.keyLabel !== undefined
        ? { key: servingKeyToken(serving.provider, serving.keyLabel) }
        : {}),
      // Upstream failures carry route/model context; surface it in logs only
      // (never in the client body). Undefined fields are dropped by the logger.
      ...(err instanceof UpstreamError ? err.context : {}),
      // The upstream error body is the single most useful diagnostic for an
      // Upstream 4xx/5xx (e.g. "input_schema required"). Log it (truncated) so
      // a rejected translation is never invisible. Never sent in the client body.
      ...(err instanceof UpstreamError && err.upstreamBody
        ? { upstreamBody: truncateForLog(err.upstreamBody) }
        : {}),
      // Stable slug for a known upstream rejection class (e.g.
      // `reasoning_disabled_unsupported`) so the class is filterable in logs.
      ...(err instanceof UpstreamError && err.upstreamErrorClass
        ? { upstreamErrorClass: err.upstreamErrorClass }
        : {}),
    };
    if (err.status >= 500) {
      // Server-side failures (config, upstream 5xx) — error level + full cause.
      logger.error("request error", base);
      if (err.cause !== undefined) console.error(err.cause);
    } else {
      // Client/routing errors (4xx) are expected — warn without a stack.
      logger.warn("request error", base);
    }
    const headers = err.responseHeaders();
    return Response.json(
      err.toAnthropicBody(),
      headers !== undefined ? { status: err.status, headers } : { status: err.status },
    );
  }
  // Unexpected (non-ProxyError) errors — log at error with the full stack.
  // SEC-7: never surface raw `err.message` to the client (it can leak internal
  // paths, dependency names, or config detail). Emit a stable correlation id
  // that appears in BOTH the log line and the client body, so an operator can
  // find the full detail in logs without the client ever seeing it.
  const errorId = crypto.randomUUID();
  logger.error("unhandled request error", {
    requestId: ctx?.requestId,
    errorId,
    method: ctx?.method,
    path: ctx?.path,
    message: errorMessage(err),
  });
  console.error(errorId, err); // full stack/cause for diagnosis (server-side only)
  return Response.json(
    {
      type: "error",
      error: {
        type: "api_error",
        message: `Internal server error (reference: ${errorId})`,
      },
    },
    { status: 500 },
  );
}

/**
 * Gate the management/observability API (config, logs, chat) behind the same
 * inbound key that protects inference. Returning resolved credentials to the
 * config UI is only acceptable because this check runs first — an
 * unauthenticated network client can neither read nor overwrite the config,
 * whether reached over loopback or the LAN (e.g. a Docker-published port).
 * The HTML shells that call these endpoints are public markup carrying no
 * secret; they attach the key from the browser session on each fetch.
 * Throws UnauthorizedError (-> 401) when the key is missing/invalid.
 */
function authenticateManagement(req: Request, config: ProxyConfig): void {
  authenticateInbound(req.headers, config.inboundAuth.keys);
}

/**
 * Content-Security-Policy for the served HTML pages. Every other directive is
 * locked down: object-src/base-uri/frame-ancestors 'none', connect-src 'self'
 * (all API calls are same-origin), and form-action 'self' (no exfiltration via
 * a crafted <form action>). This hardens the credential-reveal DOM surface
 * addressed by the XSS-escaping work.
 *
 * 'unsafe-inline' + 'unsafe-eval' REMAIN for script-src DELIBERATELY — removing
 * them would be a full UI rewrite (explicitly declined). The reasons:
 *   - the Tailwind Play CDN compiles utility classes with eval at runtime;
 *   - every page ships its Alpine component as an inline <script>;
 *   - Alpine itself evaluates x-data / x-if attribute expressions.
 * The compensating control is that every innerHTML / x-html sink was AUDITED:
 * untrusted values pass through window.esc (escapeHtml), mdRender escapes text
 * before emitting HTML, and dynamic text uses x-text (text binding, never
 * HTML). So the eval/inline surface is a reviewed, bounded risk rather than an
 * open injection path.
 */
const CSP_HEADER =
  "default-src 'self'; " +
  // Tailwind Play CDN + Alpine load from these hosts; Tailwind's JIT uses eval,
  // and Alpine x-data attributes + inlined page scripts need 'unsafe-inline'.
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.tailwindcss.com https://cdn.jsdelivr.net; " +
  // Tailwind Play injects a <style> tag at runtime, so style needs the CDN + inline.
  "style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com; " +
  "img-src 'self' data:; " +
  "connect-src 'self'; " +
  "font-src 'self' data:; " +
  "object-src 'none'; " +
  "base-uri 'none'; " +
  // A submitted <form> may only post back to this origin — never an attacker's.
  "form-action 'self'; " +
  "frame-ancestors 'none'";

/**
 * CSRF defense for state-changing management POSTs. Even though the endpoint
 * requires the inbound key, a browser that has the key in sessionStorage could
 * be driven by a malicious page — but only same-origin script can read that key
 * AND set the custom header below (a cross-origin form/simple request cannot
 * set `x-ccpp-csrf` without a CORS preflight the server never approves). We
 * also reject a cross-origin `Origin` header when present. Throws Unauthorized
 * (-> 401) on failure.
 */
const CSRF_HEADER = "x-ccpp-csrf";
function assertCsrf(req: Request, url: { origin?: string }): void {
  if (req.headers.get(CSRF_HEADER) === null) {
    throw new UnauthorizedError("Missing CSRF header");
  }
  // If the browser sent an Origin, it must match this server's origin.
  const origin = req.headers.get("origin");
  if (origin !== null && url.origin !== undefined && origin !== url.origin) {
    throw new UnauthorizedError("Cross-origin request rejected");
  }
}

/**
 * Serialize async critical sections via a promise chain. Each call runs only
 * after the previous one settles, so concurrent callers cannot interleave.
 * (Failures are isolated: one rejection does not poison the chain.)
 */
export function createSerializer(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    // Keep the chain alive but swallow settlement so a rejection here does not
    // reject the next queued task.
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/** Extract the required `model` field from an already-parsed request body. */
function modelFromBody(parsed: JsonObject): string {
  if (typeof parsed.model !== "string" || parsed.model.length === 0) {
    throw new BadRequestError("Request is missing a string `model` field");
  }
  return parsed.model;
}

/**
 * Anthropic's Messages API REQUIRES `max_tokens`. Each outbound backend reacts
 * differently to its absence — Converse silently omits the field (the upstream
 * applies its own default), Mantle/OpenAI omits it, and only z.ai's wire
 * (mantle.ts) currently rejects it — so the SAME invalid request behaves
 * differently per path. Enforce the requirement ONCE here, on the /v1/messages
 * path only: `count_tokens` has no such requirement (its request carries no
 * generation), so this must NOT live in the shared `assertInboundLimits`
 * (relay.ts), which dispatchCountTokens also calls.
 */
function assertMaxTokens(parsed: JsonObject): void {
  const maxTokens = parsed.max_tokens;
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) {
    throw new BadRequestError(
      "Request is missing a valid `max_tokens` field (a positive integer is required)",
    );
  }
}

/**
 * Resolve the outbound credential + header auth style for a route target.
 * Bedrock uses the region-aware token provider; external providers use their
 * static config API key + configured header style. Shared by the inference and
 * count-tokens dispatchers (identical logic in both before this extraction).
 * `tokenProvider` is null when Bedrock is disabled — unreachable for external
 * targets, and a clean ProviderDisabledError for bedrock ones.
 */
async function resolveOutboundAuth(
  config: ProxyConfig,
  tokenProvider: RegionTokenProvider | null,
  target: ReturnType<typeof route>,
  entry?: CredentialPoolEntry,
): Promise<{ bearer: string; authStyle: "x-api-key" | "bearer" }> {
  const externalProvider = config.providers.external[target.provider];
  if (externalProvider) {
    // The bearer comes from the ROUTING-RESOLVED pool entry (region-owned pool
    // over provider pool), NOT a fresh config read — this is what makes a
    // region-specific credential actually authenticate on the message path
    // (previously only discovery honored it). The primary entry is used when
    // the failover engine has not selected one.
    const primary = entry ?? target.credentials?.[0];
    return {
      bearer: primary?.credential ?? externalProvider.credential,
      authStyle: externalProvider.auth,
    };
  }
  // Defense-in-depth: route() already rejects bedrock targets when disabled.
  if (!tokenProvider) {
    throw new ProviderDisabledError("bedrock", "no usable Bedrock credential configured");
  }
  return { bearer: await tokenProvider(target.awsRegion), authStyle: "x-api-key" };
}

/**
 * Best-effort turn capture shared by the two capturing dispatchers
 * (/v1/messages and /api/chat). Returns the (possibly tee'd) response
 * unchanged when logging is disabled; otherwise wraps it so the turn is
 * recorded transparently without blocking the client.
 */
function maybeCaptureTurn(
  store: LogStore,
  response: Response,
  ctx: CaptureContext,
  signal?: AbortSignal,
): Response {
  return store.isEnabled() ? captureTurn(store, ctx, response, signal) : response;
}

/**
 * Core inference: parse model, run the pre-stream failover attempt plan over
 * the translation paths (VIRTUAL_MODELS.md). Auth is handled per attempt via
 * the pool entry (Bedrock mints per region; external use the pool). Returns
 * the Anthropic-shaped Response, the resolved routing info, and the serving
 * key's label (cost attribution; never the key value).
 */
async function runInference(
  config: ProxyConfig,
  catalog: Catalog,
  tokenProvider: RegionTokenProvider | null,
  parsed: JsonObject,
  inboundHeaders: { get(name: string): string | null },
  signal?: AbortSignal,
  cooldownStore?: CredentialCooldownStore,
  sessionAffinityStore?: SessionAffinityStore,
  sessionId?: string,
  estimatedInputTokens?: number,
): Promise<{
  response: Response;
  canonicalId: ReturnType<typeof parseCanonicalId>;
  target: ReturnType<typeof route>;
  /** Canonical id of the candidate that actually served (after failover). */
  servedModel: string;
  keyLabel?: string;
  /** Failover attempts beyond the first that served this request. */
  failoverAttempts: number;
}> {
  const canonicalId = parseCanonicalId(modelFromBody(parsed));
  // Opt-in threshold-triggered context pruning (tokenOptimization): when the
  // estimate exceeds the threshold, handlers + every failover attempt below
  // run on the transformed body; turn capture (in the dispatchers) still
  // records the ORIGINAL `parsed`. Below the threshold (the default) this is
  // the same object — prompt-cache prefix untouched. Never applied to
  // count_tokens (a separate dispatcher that counts the real request).
  const optimizedBody = optimizeContext(parsed, config.tokenOptimization).body;
  // Record what the client ASKED for (may be a virtual tier id); the engine
  // records what actually SERVED — both land on the request-completed line.
  updateRequestContext({ requestedModel: formatCanonicalId(canonicalId) });
  // Rewrite Anthropic MCP-connector content blocks (`mcp_tool_use` /
  // `mcp_tool_result`) to standard `tool_use` / `tool_result` blocks that
  // third-party Anthropic-compatible providers accept. Runs after context
  // pruning; pure/copy-on-write (`parsed`, used by turn capture, is never
  // mutated).
  const mcpNormalized = normalizeMcpContentBlocks(optimizedBody);
  if (mcpNormalized.changed) {
    logger.debug("normalized MCP content blocks for outbound request", {
      ...mcpNormalized.stats,
    });
  }
  const outboundBody = mcpNormalized.body;
  const outcome = await executeWithFailover({
    config,
    catalog,
    tokenProvider,
    canonicalId,
    ...(signal ? { signal } : {}),
    ...(cooldownStore ? { cooldownStore } : {}),
    ...(sessionAffinityStore ? { sessionAffinityStore } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(estimatedInputTokens !== undefined ? { estimatedInputTokens } : {}),
    exec: async ({ target, entry }) => {
      logger.debug("routing decision", {
        provider: target.provider,
        backend: target.backend,
        translationPath: target.translationPath,
        region: target.awsRegion || undefined,
        invocationId: target.invocationId,
      });
      // Credential + auth style: Bedrock uses the region-aware token provider;
      // external providers use the pool entry + configured header style.
      const { bearer, authStyle } = await resolveOutboundAuth(config, tokenProvider, target, entry);
      switch (target.translationPath) {
        case "passthrough":
          return handlePassthroughMessages(
            target,
            inboundHeaders,
            bearer,
            outboundBody,
            authStyle,
            signal,
          );
        case "converse":
          return handleConverseMessages(target, bearer, outboundBody, signal);
        case "mantle":
          return handleMantleMessages(target, bearer, outboundBody, signal);
      }
    },
  });
  // Audible account-switch alert (config-gated): ping when this request was
  // served by a DIFFERENT account than the previous one.
  noteServing(config, outcome.target.provider, outcome.keyLabel, outcome.servedModel);
  return {
    response: outcome.response,
    canonicalId,
    target: outcome.target,
    servedModel: outcome.servedModel,
    failoverAttempts: Math.max(0, outcome.attempts - 1),
    ...(outcome.keyLabel ? { keyLabel: outcome.keyLabel } : {}),
  };
}

/** Dispatch POST /v1/messages to the correct translation path. */
async function dispatchMessages(
  config: ProxyConfig,
  catalog: Catalog,
  tokenProvider: RegionTokenProvider | null,
  store: LogStore,
  req: Request,
  cooldownStore?: CredentialCooldownStore,
  sessionAffinityStore?: SessionAffinityStore,
): Promise<Response> {
  authenticateInbound(req.headers, config.inboundAuth.keys);
  const requestedAt = new Date().toISOString();
  // Parse the inbound body ONCE here; thread the parsed object through
  // inference and capture (no re-parse in extractModel/safeParse/the handler).
  // `bytes` is the whole-body size the capture layer uses to decide whether the
  // conversation fits the per-turn body budget (oversized -> `messagesOmitted`).
  const { text, bytes } = await readBodyWithLimit(req);
  const parsed = parseJsonObject(text);
  assertInboundLimits(parsed, config.limits);
  assertMaxTokens(parsed);
  // Session-sticky affinity + experiment arms key off the Claude Code session
  // header — only when present (absent/blank ⇒ configured order, as before).
  const sessionHeader = req.headers.get("x-claude-code-session-id")?.trim();
  const sessionId = sessionHeader ? sessionHeader : undefined;
  const { response, canonicalId, target, keyLabel, servedModel, failoverAttempts } =
    await runInference(
      config,
      catalog,
      tokenProvider,
      parsed,
      req.headers,
      req.signal,
      cooldownStore,
      sessionAffinityStore,
      sessionId,
      estimateInputTokensFromBytes(bytes),
    );

  // Best-effort capture (no-op when logging disabled). Never blocks/alters
  // the client response beyond a transparent stream tee. Reuses the parsed body.
  const toolTrace = summarizeTools(parsed.tools);
  const requestTelemetry = extractRequestTelemetry(parsed);
  // Fingerprint the FULL instruction surface — the system prompt, the tool
  // definitions WITH their schemas, and injected instruction envelopes lifted out
  // of the conversation — so the prompt library distinguishes a tool-schema or
  // `<system-reminder>` change from a system-prompt one. Computed only while
  // any capture module is active (it scans the whole conversation on the
  // request path).
  const promptSurface = store.captureActive()
    ? computePromptSurface({
        system: parsed.system,
        tools: parsed.tools,
        messages: parsed.messages,
      })
    : undefined;
  return maybeCaptureTurn(
    store,
    response,
    {
      sessionId: sessionId ?? `anon-${crypto.randomUUID()}`,
      canonicalModel: formatCanonicalId(canonicalId),
      invocationModel: target.invocationId,
      backend: target.backend,
      translationPath: target.translationPath,
      system: parsed.system,
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      // Whole inbound body size: the capture layer omits an oversized
      // conversation (storing `messagesOmitted`) rather than blowing the body
      // budget on one giant request.
      inboundBytes: bytes,
      ...(promptSurface ? { promptSurface } : {}),
      ...(toolTrace ? { tools: toolTrace } : {}),
      ...(keyLabel ? { servingKeyLabel: keyLabel } : {}),
      modelServed: servedModel,
      ...(requestTelemetry.effort !== undefined ? { effort: requestTelemetry.effort } : {}),
      ...(requestTelemetry.thinkingType !== undefined
        ? { thinkingType: requestTelemetry.thinkingType }
        : {}),
      failoverAttempts,
      requestedAt,
    },
    req.signal,
  );
}

/**
 * Internal chat endpoint (POST /api/chat) for the built-in test page.
 *
 * Reuses the same route + translation machinery and the server-side Bedrock
 * credential — the credential itself is never present in the browser. Because
 * this runs real inference on the server-side credential, it requires the
 * inbound key (gated by the caller via authenticateManagement) in addition to
 * config.chatPage.enabled. Body: { model, system?, messages, stream? }.
 */
async function dispatchChat(
  config: ProxyConfig,
  catalog: Catalog,
  tokenProvider: RegionTokenProvider | null,
  store: LogStore,
  req: Request,
  cooldownStore?: CredentialCooldownStore,
  sessionAffinityStore?: SessionAffinityStore,
): Promise<Response> {
  if (!config.chatPage.enabled) {
    return Response.json({ error: "chat page disabled" }, { status: 404 });
  }
  const requestedAt = new Date().toISOString();
  // Parse at the trust boundary (uniform with dispatchMessages/CountTokens):
  // rejects non-object bodies with a clean 400 rather than a downstream cast.
  const raw = parseJsonObject((await readBodyWithLimit(req)).text, "Chat body") as {
    model?: string;
    system?: unknown;
    messages?: unknown;
    stream?: boolean;
    max_tokens?: number;
  };
  if (typeof raw.model !== "string") throw new BadRequestError("chat requires a `model`");
  // Build a standard Anthropic request object the translation paths understand.
  const body: JsonObject = {
    model: raw.model,
    system: raw.system ?? "You are a helpful assistant.",
    messages: Array.isArray(raw.messages) ? raw.messages : [],
    max_tokens: typeof raw.max_tokens === "number" ? raw.max_tokens : DEFAULT_CHAT_MAX_TOKENS,
    stream: raw.stream === true,
  };
  const noHeaders = { get: () => null };
  // No session header on the chat page ⇒ no sticky/arm ordering; the
  // context-window guard still applies, estimated from the built body.
  const { response, canonicalId, target, keyLabel, servedModel, failoverAttempts } =
    await runInference(
      config,
      catalog,
      tokenProvider,
      body,
      noHeaders,
      req.signal,
      cooldownStore,
      sessionAffinityStore,
      undefined,
      estimateInputTokensFromBytes(new TextEncoder().encode(JSON.stringify(body)).length),
    );
  const requestTelemetry = extractRequestTelemetry(body);

  return maybeCaptureTurn(
    store,
    response,
    {
      sessionId: "chat-ui",
      canonicalModel: formatCanonicalId(canonicalId),
      invocationModel: target.invocationId,
      backend: target.backend,
      translationPath: target.translationPath,
      system: raw.system ?? "You are a helpful assistant.",
      messages: Array.isArray(raw.messages) ? raw.messages : [],
      // The chat page offers no tools, so the tool part of the surface is
      // genuinely empty; injected instruction envelopes are still extracted.
      ...(store.captureActive()
        ? {
            promptSurface: computePromptSurface({
              system: body.system,
              tools: undefined,
              messages: body.messages,
            }),
          }
        : {}),
      ...(keyLabel ? { servingKeyLabel: keyLabel } : {}),
      modelServed: servedModel,
      ...(requestTelemetry.effort !== undefined ? { effort: requestTelemetry.effort } : {}),
      ...(requestTelemetry.thinkingType !== undefined
        ? { thinkingType: requestTelemetry.thinkingType }
        : {}),
      failoverAttempts,
      requestedAt,
    },
    req.signal,
  );
}

/** Build a ZIP download Response from log entries. */
function zipResponse(entries: { name: string; content: string }[], baseName: string): Response {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `${baseName}-${stamp}.zip`;
  let zip: Uint8Array;
  try {
    zip = buildZip(entries.map((e) => ({ name: e.name, data: e.content })));
  } catch (err) {
    if (err instanceof ZipLimitError) {
      // Too large / too many entries for a v2.0 ZIP. Throwing the typed 413
      // (rather than a hand-rolled body) routes through the ONE error renderer,
      // so a 413 has a single shape everywhere.
      logger.warn("zip export exceeded limits", { message: err.message });
      throw new PayloadTooLargeError(err.message);
    }
    throw err;
  }
  // buildZip returns a fresh ArrayBuffer-backed Uint8Array — no extra copy needed.
  return new Response(zip, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${filename}"`,
    },
  });
}

/**
 * Describe effective outbound auth per provider (for the Config page).
 *
 * Bedrock: if a real long-term key is configured, report it (resolved value —
 * this endpoint is gated by authenticateManagement, so an authenticated admin
 * may see the key they manage here). If the credential is the "dev"/empty
 * sentinel, we validate that a SigV4 token CAN be minted from the AWS env
 * credentials but return only METADATA (mode/region/expiry/awsPresent) — never
 * the token itself, since it is short-lived, regenerable, and never needs to be
 * displayed or copied.
 * External providers: report their resolved credential (again, gated).
 */
async function describeAuth(config: ProxyConfig): Promise<Response> {
  const bedrockCred = config.providers.bedrock?.credential;
  const primaryAwsRegion = config.regions.find((r) => r.key === config.primaryRegion)?.awsRegion;

  let bedrock: Record<string, unknown>;
  // Disabled (absent block, empty/placeholder credential, or dev mode without
  // AWS creds) is a first-class mode — surfaced, never a credential leak.
  const mode = resolveBedrockMode(bedrockCred);
  if (!mode.enabled) {
    bedrock = { mode: "disabled", reason: mode.reason, region: primaryAwsRegion };
  } else if (bedrockCred !== undefined && !BEDROCK_DEV_SENTINELS.has(bedrockCred)) {
    bedrock = { mode: "long-term-key", credential: bedrockCred, region: primaryAwsRegion };
  } else {
    const env = Bun.env;
    const awsPresent = {
      AWS_ACCESS_KEY_ID: Boolean(env.AWS_ACCESS_KEY_ID),
      AWS_SECRET_ACCESS_KEY: Boolean(env.AWS_SECRET_ACCESS_KEY),
      AWS_SESSION_TOKEN: Boolean(env.AWS_SESSION_TOKEN),
    };
    const expiresInSeconds = 3600;
    try {
      if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY || !primaryAwsRegion) {
        throw new Error("AWS credentials not present in environment");
      }
      // Mint to prove it works, but do NOT return the token — metadata only.
      await generateShortLivedBedrockToken({
        credentials: {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
        },
        region: primaryAwsRegion,
        expiresInSeconds,
      });
      bedrock = {
        mode: "dev-sigv4",
        tokenAvailable: true,
        region: primaryAwsRegion,
        awsPresent,
        expiresInSeconds,
        mintedAt: new Date().toISOString(),
      };
    } catch (err) {
      bedrock = {
        mode: "dev-sigv4",
        tokenAvailable: false,
        error: errorMessage(err),
        region: primaryAwsRegion,
        awsPresent,
      };
    }
  }

  const external: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(config.providers.external)) {
    external[key] = {
      type: p.type,
      auth: p.auth,
      credential: p.credential,
      state: credentialState(p.credential),
      ...(p.inactiveReason ? { inactiveReason: p.inactiveReason } : {}),
    };
  }
  // Boolean only — never the key value (metadata surface, like the minted
  // Bedrock token; the live key is visible via GET /api/config).
  return Response.json({
    inbound: { ephemeral: config.inboundAuth.ephemeralKey === true },
    bedrock,
    external,
  });
}

/** Dispatch POST /v1/messages/count_tokens (supported for Claude passthrough). */
async function dispatchCountTokens(
  config: ProxyConfig,
  catalog: Catalog,
  tokenProvider: RegionTokenProvider | null,
  req: Request,
  cooldownStore?: CredentialCooldownStore,
): Promise<Response> {
  authenticateInbound(req.headers, config.inboundAuth.keys);
  const parsed = parseJsonObject((await readBodyWithLimit(req)).text);
  assertInboundLimits(parsed, config.limits);
  const canonicalId = parseCanonicalId(modelFromBody(parsed));
  // Record what the client ASKED for (may be a virtual tier id); the engine
  // records what actually SERVED — both land on the request-completed line.
  updateRequestContext({ requestedModel: formatCanonicalId(canonicalId) });

  // Normalize MCP-connector blocks (see runInference) so count_tokens sees
  // the same standard blocks the message path forwards.
  const countBody = normalizeMcpContentBlocks(parsed).body;
  // Same failover plan as messages, filtered to candidates that actually have
  // a native count endpoint (passthrough + countTokensPath). The engine keeps
  // the classic BadRequestError when no candidate qualifies.
  const outcome = await executeWithFailover({
    config,
    catalog,
    tokenProvider,
    canonicalId,
    countTokensOnly: true,
    ...(cooldownStore ? { cooldownStore } : {}),
    exec: async ({ target, entry }) => {
      if (target.translationPath !== "passthrough" || !target.countTokensPath) {
        // Filtered above; kept for the type checker + defense in depth.
        throw new BadRequestError("count_tokens is not supported for this backend/model");
      }
      const { bearer, authStyle } = await resolveOutboundAuth(config, tokenProvider, target, entry);
      return handlePassthroughCountTokens(
        target,
        req.headers,
        bearer,
        countBody,
        authStyle,
        req.signal,
      );
    },
  });
  return outcome.response;
}

/** Mutable runtime built from a config; swapped atomically on hot-reload. */
export interface Runtime {
  config: ProxyConfig;
  tokenProvider: RegionTokenProvider | null;
  catalogManager: CatalogManager;
  logStore: LogStore;
  /** Cross-request 429 cooldown store — persists across hot-reloads (shared reference). */
  cooldownStore: CredentialCooldownStore;
  /** Session-sticky affinity store — persists across hot-reloads (shared reference). */
  sessionAffinityStore: SessionAffinityStore;
}

/**
 * Build a Runtime (token provider + discovery + catalog + log store) from a
 * config. Bedrock is optional: an unusable/absent credential disables it (no
 * Bedrock discovery at all) and the proxy runs on external providers; a
 * discovery failure degrades the catalog instead of throwing, so this only
 * fails for genuinely fatal problems (unwritable log dir, invalid config).
 */
export async function buildRuntime(
  config: ProxyConfig,
  existingCooldownStore?: CredentialCooldownStore,
  existingSessionAffinityStore?: SessionAffinityStore,
): Promise<Runtime> {
  const mode = resolveBedrockMode(config.providers.bedrock?.credential);
  if (!mode.enabled) {
    logger.error("Bedrock provider disabled — running on external providers only", {
      reason: mode.reason,
    });
  }
  const discoveryClient = mode.enabled
    ? createHttpDiscoveryClient(config, mode.tokenProvider)
    : null;
  const catalogManager = await CatalogManager.start(config, discoveryClient);
  if (catalogManager.current().models.length === 0) {
    logger.error(
      "No models discovered — serving an empty catalog. Set a provider key (e.g. in .env, " +
        "then restart) or fix credentials via the config UI at /config",
    );
  }
  const logStore = new LogStore(config.logging);
  await logStore.verifyWritable();
  // Reuse an existing cooldown store across hot-reloads so in-flight cooldowns
  // are preserved when config changes (e.g. a UI save). On first boot, create
  // a new one backed by a state file in the (mounted, persistent) logging
  // dir, so cooldowns + quota marks survive restarts/reboots too.
  const cooldownStore =
    existingCooldownStore ??
    new CredentialCooldownStore({
      statePath: `${config.logging.dir.replace(/\/+$/, "")}/cooldown-state.json`,
    });
  // Reuse an existing affinity store across hot-reloads (like the cooldown
  // store): pins are (sessionId, tier)-keyed and simply expire on their TTL
  // when a reload changes the tiers. In-memory only, by design.
  const sessionAffinityStore = existingSessionAffinityStore ?? new SessionAffinityStore();
  return {
    config,
    tokenProvider: mode.enabled ? mode.tokenProvider : null,
    catalogManager,
    logStore,
    cooldownStore,
    sessionAffinityStore,
  };
}

/**
 * Per-request context passed to every route handler. Bundles the live runtime
 * references (swapped atomically on hot-reload) plus the parsed request/URL and
 * any path parameters captured by the matcher. This lets each handler be a
 * small, independently testable function instead of a branch in a mega-if.
 */
/**
 * What a hot-reload changed that callers may need to report: when the reloaded
 * config minted a fresh EPHEMERAL inbound key (PROXY_INBOUND_KEY unset), the
 * previous one is gone — the save response must carry the new key or the
 * operator is locked out until restart.
 */
export interface ReloadOutcome {
  readonly ephemeralInboundKey?: string;
}

interface RouteContext {
  req: Request;
  /** Structural URL view (avoids the DOM-vs-Bun `URL` lib collision; see AGENTS.md). */
  url: { searchParams: { get(name: string): string | null } };
  method: string;
  config: ProxyConfig;
  tokenProvider: RegionTokenProvider | null;
  catalogManager: CatalogManager;
  logStore: LogStore;
  /** Cross-request 429 cooldown store (shared runtime reference). */
  cooldownStore: CredentialCooldownStore;
  /** Session-sticky affinity store (shared runtime reference). */
  sessionAffinityStore: SessionAffinityStore;
  reloadRuntime: (rawConfig: unknown) => Promise<ReloadOutcome | undefined>;
  /** Path segments captured after a route's prefix (already decodeURIComponent'd). */
  params: string[];
}

type RouteHandler = (ctx: RouteContext) => Response | Promise<Response>;

/**
 * A declarative route. `match` returns captured path params (possibly empty)
 * when the route applies to a pathname, or `null` to skip. `requiresAuth`
 * gates the handler behind the inbound management key BEFORE it runs.
 */
interface Route {
  method: string;
  /** Human-readable label for the route (diagnostics / future metrics). */
  name: string;
  match: (pathname: string) => string[] | null;
  requiresAuth: boolean;
  /** State-changing management POSTs also require the CSRF header + Origin check. */
  requiresCsrf?: boolean;
  handler: RouteHandler;
}

/** Exact-path matcher (optionally accepting several equivalent paths). */
function exact(...paths: string[]): (pathname: string) => string[] | null {
  return (pathname) => (paths.includes(pathname) ? [] : null);
}

/**
 * Prefix matcher that captures the remaining path as `/`-split, non-empty,
 * decodeURIComponent'd segments. Used for the log system-hash / session routes.
 *
 * A malformed percent-escape (`%`, `%zz`) makes decodeURIComponent throw
 * URIError. Matching runs BEFORE the auth gate, so letting that throw would
 * surface as a pre-auth 500 (plus a console.error + an error-level log line)
 * on every request — unauthenticated noise amplification. Treat an undecodable
 * segment as "no match" (-> the caller's 404) instead.
 */
function prefix(base: string): (pathname: string) => string[] | null {
  return (pathname) => {
    if (!pathname.startsWith(base)) return null;
    const segments = pathname
      .slice(base.length)
      .split("/")
      .filter((p) => p.length > 0);
    const decoded: string[] = [];
    for (const segment of segments) {
      try {
        decoded.push(decodeURIComponent(segment));
      } catch {
        return null;
      }
    }
    return decoded;
  };
}

const htmlHeaders = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": CSP_HEADER,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;
const notFound = () =>
  Response.json(
    { type: "error", error: { type: "not_found_error", message: "Unknown route" } },
    { status: 404 },
  );

// --- Per-group route handlers (extracted from the former mega-if) ----------

function handleRegistryPage({ config, catalogManager }: RouteContext): Response {
  const snapshot = buildRegistrySnapshot(config, catalogManager.current());
  return new Response(renderRegistryHtml(snapshot, config.chatPage.enabled), {
    headers: htmlHeaders,
  });
}

function handleRegistryJson({ config, catalogManager }: RouteContext): Response {
  return Response.json(buildRegistrySnapshot(config, catalogManager.current()));
}

function handleModelsList({ config, catalogManager }: RouteContext): Response {
  const data = catalogManager
    .current()
    .models.map((m) => ({
      id: formatCanonicalId({
        provider: m.provider,
        backend: m.backend,
        profilePrefix: m.regionKey,
        nativeModelId: m.nativeModelId,
      }),
    }))
    .concat(
      // Virtual tiers are listed as addressable ids, each annotated with the
      // candidate it currently resolves to (null = nothing available now).
      virtualTierStatuses(config, catalogManager.current()).map((t) => ({
        id: formatCanonicalId({
          provider: VIRTUAL_PROVIDER,
          backend: "anthropic",
          profilePrefix: "global",
          nativeModelId: t.name,
        }),
        aliasOf: t.resolution,
      })),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  return Response.json({ data });
}

/** Parse a route turn segment (a decimal `seq`) or null when not a positive int. */
function parseTurnSeq(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  return Number(raw);
}

/** Cutoff epoch-ms for an export range filter, or null for "all" (never pruned). */
function exportRangeCutoff(range: "all" | "today" | "1h"): number | null {
  if (range === "all") return null;
  if (range === "1h") return Date.now() - 60 * 60 * 1000;
  // "today": local midnight.
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * How many export entries to buffer before yielding to the event loop. The
 * session export does synchronous SQLite reads, zstd decompression and
 * JSON.stringify per entry and then a synchronous crc32 + buffer copy in
 * buildZip; without a periodic yield a large export would freeze every
 * concurrent inference stream for hundreds of ms to ~1s.
 */
export const EXPORT_YIELD_INTERVAL = 50;

/** Yield to the MACROTASK queue (not just microtasks) so timers and I/O run. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Sanitize a session id for use as a ZIP entry-name path segment. The id comes
 * from the raw `x-claude-code-session-id` request header (and the index stores
 * it verbatim), so it must never inject a path separator or a `..` traversal
 * segment into an archive an operator will extract. Mirrors the writer's
 * on-disk `safeSessionId` allow-list: keep `[A-Za-z0-9._-]`, collapse the rest
 * to `_`, and reject the degenerate `.`/`..`/empty results (buildZip ALSO
 * refuses any residual traversal name as defence in depth).
 */
function safeExportSessionSegment(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") return "unknown-session";
  return cleaned.slice(0, 128);
}

/**
 * GET /api/logs/system — the browsable prompt/instruction-version library.
 *
 * A version is the FULL instruction surface (system blocks + tool schemas +
 * injected instruction blocks) folded into one sha256; each is joined here with
 * its per-version orchestration stats (turns, sessions, served models, token
 * totals, stop reasons, failure classes, tool-call shape). Served entirely from
 * the SQLite index — no directory scan. The version CONTENT is omitted from the
 * listing (served by the detail route) so a many-version list stays small.
 */
async function handleLogsPromptsList({ logStore }: RouteContext): Promise<Response> {
  const versions = await logStore.listPromptVersions();
  const data = await Promise.all(
    versions.map(async (v) => ({
      hash: v.hash,
      createdAt: v.createdAt,
      lastSeen: v.lastSeen,
      seenCount: v.seenCount,
      systemBytes: v.systemBytes,
      toolsBytes: v.toolsBytes,
      stats: await logStore.statsForPromptVersion(v.hash),
    })),
  );
  return Response.json({ data });
}

/** GET /api/logs/system/<hash> — one version's full content + its stats. */
async function handleLogsPromptDetail({ params, logStore }: RouteContext): Promise<Response> {
  const hash = params[0] ?? "";
  const rec = await logStore.getPromptVersion(hash);
  if (!rec) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ ...rec, stats: await logStore.statsForPromptVersion(hash) });
}

/** GET /api/logs/sessions — every session with its token/turn aggregates. */
async function handleLogsSessionsList({ logStore }: RouteContext): Promise<Response> {
  return Response.json({ data: await logStore.listSessions() });
}

/**
 * GET /api/logs/analytics?days=7 — day × tier × provider token/latency/error
 * aggregates over the last `days` days (default 7, clamped 1..90). Shape:
 * `{ days, data: AnalyticsRow[] }` where each row is
 * `{ day, tier, provider, requests, inputTokens, outputTokens,
 *    cacheReadTokens, thinkingTokens, toolUseCount, avgLatencyMs, errors }`.
 * Tier = requested id, with `virtual.<backend>.<profile>.<tier>` collapsed to
 * the tier name; provider = first segment of the canonical served id, or
 * `legacy:<native id>` for bare legacy ids (see IndexDb.analytics).
 */
async function handleLogsAnalytics({ url, logStore }: RouteContext): Promise<Response> {
  const raw = url.searchParams.get("days");
  const parsedDays = raw === null ? Number.NaN : Number(raw);
  const days = Number.isFinite(parsedDays) ? Math.min(90, Math.max(1, Math.floor(parsedDays))) : 7;
  return Response.json({ days, data: await logStore.analytics(days) });
}

/**
 * GET /metrics — Prometheus text exposition of the in-memory counters
 * (requests/tokens/thinking/latency/failover/cooldown gauge). No secrets or
 * prompt content; labels are provider × served-model × status only.
 */
function handleMetrics({ cooldownStore }: RouteContext): Response {
  let cooldownKeys = 0;
  try {
    cooldownKeys = cooldownStore.snapshot().length;
  } catch {
    cooldownKeys = 0;
  }
  return new Response(metricsRegistry.render(cooldownKeys), {
    headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
  });
}

/**
 * GET /api/logs/sessions/<id>       — the session's turns (index metadata).
 * GET /api/logs/sessions/<id>/<seq>  — one turn as `{ meta, body }`.
 *
 * The body may be ABSENT (shed under capture pressure, or pruned by retention)
 * while the metadata row survives — the detail response carries BOTH so a
 * missing payload is presented as a typed `bodyState`, never as a blank.
 */
async function handleLogsSessionDetail({ params, logStore }: RouteContext): Promise<Response> {
  // Route-level allow-list (defense-in-depth before LogStore): the session
  // segment is strictly [A-Za-z0-9_-] (no dots -> no '..'); the turn segment is
  // the turn's integer `seq`.
  if (params[0] === undefined || !/^[a-zA-Z0-9_-]+$/.test(params[0])) {
    return Response.json({ error: "not found" }, { status: 404 });
  }
  const sessionId = params[0];
  if (params.length === 1) {
    return Response.json({ data: await logStore.listTurns(sessionId) });
  }
  if (params.length === 2) {
    const seq = parseTurnSeq(params[1]);
    if (seq === null) return Response.json({ error: "not found" }, { status: 404 });
    // Single-row reads: getTurn/getTurnBody both hit the index by
    // (sessionId, seq) — no full-session listing scan for one turn.
    const meta = await logStore.getTurn(sessionId, seq);
    const body = await logStore.getTurnBody(sessionId, seq);
    if (meta === null && body === null) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    return Response.json({ meta, body });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}

/**
 * GET /api/logs/export/system — every prompt version with its full content, one
 * JSON member per version, composed from the index API (no directory scan).
 *
 * `listPromptVersions` returns METADATA ONLY, so the content for each version is
 * fetched explicitly via `getPromptVersion` (the download is the whole point of
 * this route — a metadata-only archive would silently drop system/tools/injected).
 */
async function handleLogsExportSystem({ logStore }: RouteContext): Promise<Response> {
  const versions = await logStore.listPromptVersions();
  const entries: { name: string; content: string }[] = [];
  for (const meta of versions) {
    const rec = await logStore.getPromptVersion(meta.hash);
    entries.push({
      name: `prompts/${meta.hash}.json`,
      content: JSON.stringify(rec ?? meta, null, 2),
    });
  }
  return zipResponse(entries, "prompt-versions");
}

/**
 * GET /api/logs/export/sessions?range=all|today|1h — session turns within the
 * range, bodies decompressed from the index API. A turn whose body was
 * shed/pruned is exported as its metadata (marked `bodyUnavailable`) so the
 * omission is explicit in the archive, never silent.
 */
async function handleLogsExportSessions({ url, logStore }: RouteContext): Promise<Response> {
  const rangeParam = url.searchParams.get("range") ?? "all";
  const range = rangeParam === "today" || rangeParam === "1h" ? rangeParam : "all";
  const cutoff = exportRangeCutoff(range);
  const sessions = await logStore.listSessions();
  const entries: { name: string; content: string }[] = [];
  for (const session of sessions) {
    // Sanitize the session id BEFORE it enters an archive path: it is a raw
    // client-supplied header value, and an unsanitized `../` in the entry name
    // would let a non-sanitizing unzip write outside the extraction directory.
    const segment = safeExportSessionSegment(session.id);
    for (const turn of await logStore.listTurns(session.id)) {
      if (cutoff !== null && Date.parse(turn.requestedAt) < cutoff) continue;
      const body = await logStore.getTurnBody(session.id, turn.seq);
      entries.push({
        name: `sessions/${segment}/${String(turn.seq).padStart(5, "0")}.json`,
        content:
          body === null
            ? JSON.stringify({ ...turn, bodyUnavailable: true }, null, 2)
            : JSON.stringify(body, null, 2),
      });
      // Periodically yield to the macrotask queue so a large export never
      // starves concurrent inference streams (see EXPORT_YIELD_INTERVAL).
      if (entries.length % EXPORT_YIELD_INTERVAL === 0) await yieldToEventLoop();
    }
  }
  return zipResponse(entries, `sessions-${range}`);
}

function handleMessages({
  config,
  catalogManager,
  tokenProvider,
  logStore,
  cooldownStore,
  sessionAffinityStore,
  req,
}: RouteContext) {
  return dispatchMessages(
    config,
    catalogManager.current(),
    tokenProvider,
    logStore,
    req,
    cooldownStore,
    sessionAffinityStore,
  );
}

function handleCountTokens({
  config,
  catalogManager,
  tokenProvider,
  cooldownStore,
  req,
}: RouteContext) {
  return dispatchCountTokens(config, catalogManager.current(), tokenProvider, req, cooldownStore);
}

function handleChatDispatch({
  config,
  catalogManager,
  tokenProvider,
  logStore,
  cooldownStore,
  sessionAffinityStore,
  req,
}: RouteContext) {
  return dispatchChat(
    config,
    catalogManager.current(),
    tokenProvider,
    logStore,
    req,
    cooldownStore,
    sessionAffinityStore,
  );
}

function handleConfigGet({ config }: RouteContext): Response {
  // Resolved values for display/edit — safe only because this route requires
  // auth (an unauthenticated client is rejected before the handler runs).
  return Response.json(serializeConfig(config));
}

function handleConfigStatus({ config, catalogManager }: RouteContext): Response {
  const cat = catalogManager.current();
  // Join the catalog's per-source discovery outcomes so the status view shows
  // WHY a region/provider has no models (disabled / error / skipped), not just
  // that it doesn't.
  const sources = new Map((cat.sources ?? []).map((s) => [s.source, s]));
  const bedrockMode = resolveBedrockMode(config.providers.bedrock?.credential);
  const regions = config.regions.map((r) => {
    const models = cat.models.filter((m) => m.provider === "bedrock" && m.regionKey === r.key);
    const src = sources.get(`bedrock:${r.key}`);
    return {
      key: r.key,
      awsRegion: r.awsRegion,
      active: models.length > 0,
      total: models.length,
      converse: models.filter((m) => m.backend === "converse").length,
      mantle: models.filter((m) => m.backend === "mantle").length,
      ...(!bedrockMode.enabled ? { disabled: true } : {}),
      ...(src?.detail ? { error: src.detail } : {}),
    };
  });
  const external = Object.entries(config.providers.external).map(([key, p]) => {
    const models = cat.models.filter((m) => m.provider === key);
    const src = sources.get(key);
    // Pool summary: LABELS only, never values (this surface is auth-gated but
    // labels suffice for "which key is serving" visibility).
    const poolSummary = (pool: readonly { credential: string; label?: string }[]) => ({
      size: pool.length,
      labels: pool.map((e) => e.label ?? "default"),
      primary: pool[0]?.label ?? "default",
    });
    // Multi-region providers: one SourceStatus per region (provider:region),
    // aggregated so a dead region (skipped) is visible next to live siblings.
    const regionStates = p.regions
      ? Object.entries(p.regions).map(([regionKey, r]) => {
          const rsrc = sources.get(`${key}:${regionKey}`);
          return {
            key: regionKey,
            ...(r.billingMode ? { billingMode: r.billingMode } : {}),
            state: (rsrc?.state ?? "skipped") as "ok" | "error" | "skipped" | "disabled",
            ...(rsrc?.detail ? { detail: rsrc.detail } : {}),
            ...(r.inactiveReason ? { inactiveReason: r.inactiveReason } : {}),
            ...(r.credentials ? { credentialPool: poolSummary(r.credentials) } : {}),
          };
        })
      : undefined;
    return {
      key,
      type: p.type,
      baseUrl: p.baseUrl,
      active: models.length > 0,
      total: models.length,
      state: (src?.state ?? "skipped") as "ok" | "error" | "skipped" | "disabled",
      ...(src?.detail ? { detail: src.detail } : {}),
      ...(p.inactiveReason ? { inactiveReason: p.inactiveReason } : {}),
      ...(p.credentials.length > 1 ? { credentialPool: poolSummary(p.credentials) } : {}),
      ...(regionStates ? { regions: regionStates } : {}),
    };
  });
  return Response.json({
    bedrock: bedrockMode.enabled
      ? { enabled: true }
      : { enabled: false, reason: bedrockMode.reason },
    inboundAuthEphemeral: config.inboundAuth.ephemeralKey === true,
    ...(config.loadWarnings ? { warnings: [...config.loadWarnings] } : {}),
    ...(Object.keys(config.virtualModels ?? {}).length > 0
      ? { virtualTiers: virtualTierStatuses(config, cat) }
      : {}),
    regions,
    external,
    totalModels: cat.models.length,
  });
}

/**
 * Serving-state view for the Providers UI tab: per external provider, the
 * discovery state (joined from the catalog's source statuses) plus the LIVE
 * per-key 429 cooldown state from the runtime cooldown store — a benched key
 * carries its reinstatement time so the page can show a date + countdown.
 * Key entries carry the LABEL only, never the credential. `serverNow` lets
 * the page compute clock-skew-free countdowns.
 */
function handleProvidersStatus({ config, catalogManager, cooldownStore }: RouteContext): Response {
  const cat = catalogManager.current();
  const sources = new Map((cat.sources ?? []).map((s) => [s.source, s]));
  const bedrockMode = resolveBedrockMode(config.providers.bedrock?.credential);
  const cooled = cooldownStore.snapshot();
  const quotaMarks = cooldownStore.quotaSnapshot();
  const keyStatus = (provider: string, entry: CredentialPoolEntry) => {
    const label = entry.label ?? "default";
    const c = cooled.find((e) => e.provider === provider && e.label === label);
    // Last-known quota picture (persists after the cooldown expires): the REAL
    // provider-side reset stamp, e.g. z.ai's weekly "limit will reset at" date.
    const q = quotaMarks.find((e) => e.provider === provider && e.label === label);
    return {
      label,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      status: c === undefined ? ("ok" as const) : ("cooldown" as const),
      ...(c === undefined
        ? {}
        : {
            cooldownUntilMs: c.untilMs,
            cooldownUntilIso: new Date(c.untilMs).toISOString(),
          }),
      ...(q === undefined
        ? {}
        : {
            last429At: q.last429At,
            ...(q.quotaResetAt !== undefined
              ? {
                  quotaResetAt: q.quotaResetAt,
                  quotaResetIso: new Date(q.quotaResetAt).toISOString(),
                }
              : {}),
          }),
    };
  };
  const providers = Object.entries(config.providers.external).map(([key, p]) => {
    const models = cat.models.filter((m) => m.provider === key);
    const src = sources.get(key);
    const base = {
      key,
      type: p.type,
      models: models.length,
      state: (src?.state ?? "skipped") as "ok" | "error" | "skipped" | "disabled",
      ...(src?.detail ? { detail: src.detail } : {}),
      ...(p.inactiveReason ? { inactiveReason: p.inactiveReason } : {}),
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
    };
    // Multi-region providers hold one credential pool per region; flat
    // providers hold a single (possibly unlabeled "default") pool.
    if (p.regions !== undefined) {
      return {
        ...base,
        regions: Object.entries(p.regions).map(([regionKey, r]) => ({
          region: regionKey,
          state: (sources.get(`${key}:${regionKey}`)?.state ?? "skipped") as
            | "ok"
            | "error"
            | "skipped"
            | "disabled",
          ...(r.inactiveReason ? { inactiveReason: r.inactiveReason } : {}),
          keys: (r.credentials ?? []).map((e) => keyStatus(key, e)),
        })),
      };
    }
    return { ...base, keys: p.credentials.map((e) => keyStatus(key, e)) };
  });
  return Response.json({
    serverNow: Date.now(),
    bedrock: bedrockMode.enabled
      ? { enabled: true }
      : { enabled: false, reason: bedrockMode.reason },
    providers,
  });
}

async function handleConfigSave({ req, reloadRuntime }: RouteContext): Promise<Response> {
  const outcome = await reloadRuntime(await req.json());
  // An ephemeral inbound deployment rotates its key on every reload (the old
  // literal is stripped by validation) — surface the new one or the operator
  // cannot authenticate until a restart.
  return Response.json({
    ok: true,
    message:
      outcome?.ephemeralInboundKey !== undefined
        ? `Config saved and hot-reloaded. PROXY_INBOUND_KEY is unset — new ephemeral inbound key: ${outcome.ephemeralInboundKey}`
        : "Config saved and hot-reloaded.",
  });
}

/**
 * The declarative route table. Order matters only for overlapping prefixes:
 * the more specific exact routes precede their prefix siblings (e.g.
 * `/api/logs/system` before `/api/logs/system/`). Auth gates are carried per
 * route so the table — not a mid-chain conditional — is the single source of
 * truth for which surfaces require the inbound key.
 *
 * Auth policy (DESIGN §8.1): the management/observability API endpoints
 * (`/api/config*`, `/api/logs/*`, `/api/chat`) require the inbound key. The
 * HTML shells (`/config`, `/logs`, `/chat`) stay public — they are static
 * markup carrying no secret; the browser attaches the key from session storage
 * on each fetch (a bearer header can't ride a top-level navigation, so gating
 * the page route would lock out the operator, including over a Docker LAN).
 * The inference endpoints self-authenticate inside their dispatchers.
 */
/**
 * PC5: pre-connect the message-path upstream origins so the first real request
 * finds a warm socket (Bun keep-alive then reuses it). Best-effort and cheap —
 * `preconnectOrigin` swallows all failures. Warms the Bedrock runtime hosts
 * (converse + mantle) for the primary region when Bedrock is enabled, plus each
 * configured external provider origin (through the SSRF-guarded resolver, which
 * refuses internal/metadata hosts). A malformed origin is skipped silently.
 */
function warmUpstreamConnections(config: ProxyConfig): void {
  const bedrock = config.providers.bedrock;
  if (bedrock && resolveBedrockMode(bedrock.credential).enabled) {
    const awsRegion = config.regions.find((r) => r.key === config.primaryRegion)?.awsRegion;
    if (awsRegion) {
      preconnectOrigin(`https://${bedrock.hosts.converse.replace("{region}", awsRegion)}`);
      preconnectOrigin(`https://${bedrock.hosts.mantle.replace("{region}", awsRegion)}`);
    }
  }
  for (const provider of Object.values(config.providers.external)) {
    if (provider.inactiveReason) continue; // missing-info provider: nothing to warm
    try {
      preconnectOrigin(externalProviderOrigin(provider));
    } catch {
      // externalProviderOrigin throws for blocked/invalid hosts — skip warming.
    }
  }
}

const ROUTES: Route[] = [
  // Connection-warming probe (DESIGN §9.4).
  {
    method: "HEAD",
    name: "hello",
    match: exact("/api/hello"),
    requiresAuth: false,
    handler: ({ config }) => {
      // PC5: also warm the proxy->upstream legs (not just the client->proxy
      // one), so the first real message-path request finds a warm TCP/TLS
      // socket. Best-effort; never blocks or fails the probe.
      warmUpstreamConnections(config);
      return new Response(null, { status: 204 });
    },
  },
  // Public registry / discovery surface.
  {
    method: "GET",
    name: "registry",
    match: exact("/", "/status"),
    requiresAuth: false,
    handler: handleRegistryPage,
  },
  {
    method: "GET",
    name: "status.json",
    match: exact("/status.json"),
    requiresAuth: false,
    handler: handleRegistryJson,
  },
  {
    method: "GET",
    name: "metrics",
    match: exact("/metrics"),
    requiresAuth: true,
    handler: handleMetrics,
  },
  {
    method: "GET",
    name: "models",
    match: exact("/v1/models"),
    requiresAuth: false,
    handler: handleModelsList,
  },
  // Inference (dispatchers self-authenticate with the inbound key).
  {
    method: "POST",
    name: "messages",
    match: exact("/v1/messages"),
    requiresAuth: false,
    handler: handleMessages,
  },
  {
    method: "POST",
    name: "count_tokens",
    match: exact("/v1/messages/count_tokens"),
    requiresAuth: false,
    handler: handleCountTokens,
  },
  // Management HTML shells — public markup, no embedded secret.
  {
    method: "GET",
    name: "logs-page",
    match: exact("/logs"),
    requiresAuth: false,
    handler: ({ config }) =>
      new Response(renderLogViewerHtml(config.chatPage.enabled), { headers: htmlHeaders }),
  },
  {
    method: "GET",
    name: "config-page",
    match: exact("/config"),
    requiresAuth: false,
    handler: ({ config }) =>
      new Response(renderConfigPageHtml(config.chatPage.enabled), { headers: htmlHeaders }),
  },
  // Providers serving-state page (discovery + per-key cooldown view).
  {
    method: "GET",
    name: "providers-page",
    match: exact("/providers"),
    requiresAuth: false,
    handler: ({ config }) =>
      new Response(renderProvidersPageHtml(config.chatPage.enabled), { headers: htmlHeaders }),
  },
  // Log observability API — gated. Reads the SQLite turn index (no directory scan).
  {
    method: "GET",
    name: "logs-prompts",
    match: exact("/api/logs/system"),
    requiresAuth: true,
    handler: handleLogsPromptsList,
  },
  {
    method: "GET",
    name: "logs-export-system",
    match: exact("/api/logs/export/system"),
    requiresAuth: true,
    handler: handleLogsExportSystem,
  },
  {
    method: "GET",
    name: "logs-export-sessions",
    match: exact("/api/logs/export/sessions"),
    requiresAuth: true,
    handler: handleLogsExportSessions,
  },
  {
    method: "GET",
    name: "logs-prompt-detail",
    match: prefix("/api/logs/system/"),
    requiresAuth: true,
    handler: handleLogsPromptDetail,
  },
  {
    method: "GET",
    name: "logs-sessions",
    match: exact("/api/logs/sessions"),
    requiresAuth: true,
    handler: handleLogsSessionsList,
  },
  {
    method: "GET",
    name: "logs-analytics",
    match: exact("/api/logs/analytics"),
    requiresAuth: true,
    handler: handleLogsAnalytics,
  },
  {
    method: "GET",
    name: "logs-session-detail",
    match: prefix("/api/logs/sessions/"),
    requiresAuth: true,
    handler: handleLogsSessionDetail,
  },
  // Config management API — gated.
  {
    method: "GET",
    name: "config-get",
    match: exact("/api/config"),
    requiresAuth: true,
    handler: handleConfigGet,
  },
  {
    method: "GET",
    name: "config-status",
    match: exact("/api/config/status"),
    requiresAuth: true,
    handler: handleConfigStatus,
  },
  {
    method: "GET",
    name: "providers-status",
    match: exact("/api/providers/status"),
    requiresAuth: true,
    handler: handleProvidersStatus,
  },
  {
    method: "POST",
    name: "config-save",
    match: exact("/api/config"),
    requiresAuth: true,
    requiresCsrf: true,
    handler: handleConfigSave,
  },
  {
    method: "GET",
    name: "config-auth",
    match: exact("/api/config/auth"),
    requiresAuth: true,
    handler: ({ config }) => describeAuth(config),
  },
  // Chat test API — gated (dispatcher also enforces config.chatPage.enabled).
  // CSRF-gated like config-save: it runs real server-side-credentialed
  // inference, so a same-origin-ish page must not be able to drive it.
  {
    method: "POST",
    name: "chat",
    match: exact("/api/chat"),
    requiresAuth: true,
    requiresCsrf: true,
    handler: handleChatDispatch,
  },
];

/**
 * Build the HTTP request handler. Extracted from `main()` so routing (and its
 * auth gates) is unit-testable without `Bun.serve` or live discovery: a test
 * can construct a Runtime with a stub catalog and drive plain `Request`s
 * through the returned handler.
 *
 * @param getRuntime  reads the live runtime (swapped atomically on hot-reload)
 * @param reloadRuntime validates + persists + hot-reloads a posted config
 */
export function createFetchHandler(
  getRuntime: () => Runtime,
  reloadRuntime: (rawConfig: unknown) => Promise<ReloadOutcome | undefined>,
): (req: Request) => Promise<Response> {
  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    const method = req.method.toUpperCase();
    const requestId = newRequestId();
    const startedAt = Date.now();
    logger.debug("request received", { requestId, method, path: pathname });

    try {
      const runtime = getRuntime(); // live reference (swapped on reload)
      // The chat page is opt-in; register its shell route only when enabled so
      // a disabled deployment returns 404 (the /api/chat dispatcher likewise
      // enforces the flag). Kept out of the static table to avoid a stale flag.
      const chatPageRoute: Route | undefined = runtime.config.chatPage.enabled
        ? {
            method: "GET",
            name: "chat-page",
            match: exact("/chat"),
            requiresAuth: false,
            handler: () => new Response(renderChatPageHtml(), { headers: htmlHeaders }),
          }
        : undefined;

      let matched: { route: Route; params: string[] } | undefined;
      for (const route of chatPageRoute ? [...ROUTES, chatPageRoute] : ROUTES) {
        if (route.method !== method) continue;
        const params = route.match(pathname);
        if (params !== null) {
          matched = { route, params };
          break;
        }
      }

      let res: Response;
      // Per-request serving context (see logging/request-context.ts): opened
      // around handler execution; the engine records the REAL model + serving
      // key into it and the completion log below reads them back.
      let serving: RequestServingInfo | undefined;
      if (!matched) {
        res = notFound();
      } else {
        if (matched.route.requiresAuth) {
          authenticateManagement(req, runtime.config);
        }
        if (matched.route.requiresCsrf) {
          assertCsrf(req, url);
        }
        const ctx: RouteContext = {
          req,
          url,
          method,
          config: runtime.config,
          tokenProvider: runtime.tokenProvider,
          catalogManager: runtime.catalogManager,
          logStore: runtime.logStore,
          cooldownStore: runtime.cooldownStore,
          sessionAffinityStore: runtime.sessionAffinityStore,
          reloadRuntime,
          params: matched.params,
        };
        const handle = matched.route.handler;
        serving = { requestId };
        // Errors are rendered INSIDE the request-context scope so errorResponse
        // can attribute them (requested model + attempted key), same as the
        // completion line.
        res = await requestContext.run(serving, () =>
          Promise.resolve(handle(ctx)).catch((err: unknown) =>
            errorResponse(err, { requestId, method, path: pathname }),
          ),
        );
      }

      const isApi = pathname.startsWith("/v1/") || pathname.startsWith("/api/");
      // Prometheus counters (src/logging/metrics.ts): inference completions
      // that never reached turn capture (errors, or capture disabled) are
      // recorded here; captured successes are recorded ONCE by capture at
      // completion (stream end), with their token counters. Latency here is
      // time-to-response for the non-captured path; captured turns report
      // their end-to-end capture latency instead.
      const routeName = matched?.route.name;
      if (routeName === "messages" || routeName === "chat") {
        // `?.` — minimal Runtime stubs in tests may omit the method; a metrics
        // hook must never break the response path.
        const captured =
          res.status >= 200 && res.status < 300 && runtime.logStore.capturesTurns?.() === true;
        if (!captured) {
          const servedOrRequested = serving?.servedModel ?? serving?.requestedModel;
          const provider =
            serving?.provider ??
            (servedOrRequested?.includes(".")
              ? servedOrRequested.slice(0, servedOrRequested.indexOf("."))
              : undefined);
          metricsRegistry.observeRequest({
            provider,
            model: servedOrRequested,
            status: res.status,
            latencyMs: Date.now() - startedAt,
            failoverAttempts:
              serving?.attempts !== undefined ? Math.max(0, serving.attempts - 1) : 0,
          });
        }
      }
      // The connection-warming probe fires before every session — one completion
      // line per probe is pure noise, so it is never logged.
      if (matched?.route.name === "hello") return res;
      logger[isApi ? "info" : "debug"]("request completed", {
        requestId,
        method,
        path: pathname,
        route: matched?.route.name,
        status: res.status,
        latencyMs: Date.now() - startedAt,
        // Serving enrichment (inference routes only; absent elsewhere):
        // the REAL canonical model that answered + which pool key served it.
        ...(serving?.requestedModel !== undefined ? { requested: serving.requestedModel } : {}),
        ...(serving?.servedModel !== undefined ? { served: serving.servedModel } : {}),
        ...(serving?.provider !== undefined && serving.keyLabel !== undefined
          ? { key: servingKeyToken(serving.provider, serving.keyLabel) }
          : {}),
        ...(serving?.attempts !== undefined && serving.attempts > 1
          ? { attempts: serving.attempts }
          : {}),
      });
      return res;
    } catch (err) {
      return errorResponse(err, { requestId, method, path: pathname });
    }
  };
}

async function main(): Promise<void> {
  // Boot-resilient load: missing file / missing env info degrade (bootstrap
  // tiers, skipped providers, ephemeral inbound key) instead of exiting; only
  // structural errors in an existing config file are fatal.
  const { config: initialConfig, source } = await loadConfigResilient(CONFIG_PATH);
  if (source !== "file") {
    console.warn(`Booting from config source: ${source}.`);
  }
  if (initialConfig.inboundAuth.ephemeralKey) {
    // Printed once, to the operator's console only (docker logs / CLI up).
    const key = initialConfig.inboundAuth.keys[0] ?? "";
    console.log(
      `No PROXY_INBOUND_KEY configured — generated an EPHEMERAL inbound key for this run: ${key}`,
    );
    console.log(
      "Set PROXY_INBOUND_KEY in .env to persist an inbound key (this one changes on every restart).",
    );
  }
  const bedrockMode = resolveBedrockMode(initialConfig.providers.bedrock?.credential);
  if (bedrockMode.enabled) {
    console.log(
      `Discovering models across regions: ${initialConfig.regions.map((r) => r.awsRegion).join(", ")}…`,
    );
  } else {
    console.log(`Bedrock disabled (${bedrockMode.reason}); discovering external providers only…`);
  }
  // Single mutable reference, swapped atomically on reload (readers snapshot it).
  let runtime: Runtime = await buildRuntime(initialConfig);
  console.log(
    `Discovery complete: ${runtime.catalogManager.current().models.length} models loaded.`,
  );
  if (runtime.logStore.isEnabled()) {
    const capture = runtime.config.logging.capture;
    const modules = [
      capture.systemPrompts ? "system prompts" : null,
      capture.chatTurns ? "chat turns" : null,
    ].filter((m): m is string => m !== null);
    console.log(
      `Logging enabled: writing to ${runtime.config.logging.dir} (viewer at /logs; ` +
        `capture: ${modules.length > 0 ? modules.join(" + ") : "nothing (all modules off)"}).`,
    );
  }

  const serializeReload = createSerializer();

  /**
   * Validate + hot-reload + persist a new config. Serialized so concurrent
   * POST /api/config calls apply in order (no interleave, no lost reload, no
   * leaked CatalogManager timer). Ordering matters: the new runtime is built
   * and validated BEFORE saveConfig, so a build failure never persists a broken
   * config that would brick the next boot. On success: swap the single runtime
   * reference atomically, then stop exactly the manager we replaced. Throws on
   * invalid config (leaving the running runtime untouched).
   *
   * Reports a freshly minted ephemeral inbound key (PROXY_INBOUND_KEY unset —
   * validation strips the old literal) via the outcome so the save response
   * can carry it to the operator.
   */
  function reloadRuntime(rawConfig: unknown): Promise<ReloadOutcome | undefined> {
    return serializeReload(async (): Promise<ReloadOutcome | undefined> => {
      const next = validateConfig(rawConfig);
      // Build + validate the runtime FIRST (may throw); only persist on success.
      // The cooldown store is carried over so in-flight 429 cooldowns survive
      // a config reload (it is (provider, label)-keyed — still meaningful when
      // pools change; stale entries simply expire on their own TTL).
      const newRuntime = await buildRuntime(
        next,
        runtime.cooldownStore,
        runtime.sessionAffinityStore,
      );
      const previous = runtime;
      try {
        await saveConfig(CONFIG_PATH, next);
      } catch (err) {
        // Persist failed: discard the just-built runtime (stop its timer) and
        // keep the running one untouched.
        newRuntime.catalogManager.stop();
        throw err;
      }
      runtime = newRuntime; // atomic single-reference swap
      previous.catalogManager.stop(); // stop exactly the replaced manager
      previous.logStore.stop(); // symmetric lifecycle: stop the replaced store too
      console.log(
        `Config hot-reloaded: ${runtime.catalogManager.current().models.length} models across ${runtime.config.regions.map((r) => r.awsRegion).join(", ")}.`,
      );
      if (next.inboundAuth.ephemeralKey) {
        console.warn(
          `Inbound key is EPHEMERAL (PROXY_INBOUND_KEY unset): new key ${next.inboundAuth.keys[0] ?? ""} — previous ephemeral key is no longer accepted.`,
        );
        return { ephemeralInboundKey: next.inboundAuth.keys[0] ?? "" };
      }
    });
  }

  const handler = createFetchHandler(() => runtime, reloadRuntime);
  // Bind host: explicit HOST env (LAN ${BIND_IP} in local mode / compose in
  // Docker) wins; otherwise the validated config's server.host; else loopback.
  const host = HOST_ENV ?? runtime.config.server.host ?? "127.0.0.1";
  const server = Bun.serve({
    hostname: host,
    port: PORT,
    fetch: handler,
    // Set idle timeout to 0 (disabled) to prevent ECONNRESET errors
    // from long-lived agent connections being closed by Bun's default 10s timeout
    idleTimeout: 0,
  });

  console.log(
    `claude-code-provider-proxy listening on http://${server.hostname}:${server.port} (registry at /)`,
  );
}

// Only auto-start when run directly (e.g. `bun src/server.ts`), not when the
// module is imported by a test that drives createFetchHandler in-process.
if (import.meta.main) {
  main().catch((err) => {
    // Log the full error (stack + cause), not just the message.
    logger.error("fatal startup error", { message: errorMessage(err) });
    console.error(err);
    process.exit(1);
  });
}
