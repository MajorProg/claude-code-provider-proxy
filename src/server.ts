/**
 * HTTP server entrypoint (DESIGN §9).
 *
 * Wires config loading, outbound token provisioning, and live model discovery.
 * createFetchHandler serves one of two listener surfaces (design §1.5):
 *   Inference listener (PORT, default 8787):
 *   - GET  /v1/models                canonical models + virtual tier candidates
 *   - GET  /v1/tiers                 virtual tier routing view (drift checks)
 *   - POST /v1/messages              inference (translation paths P/C/M)
 *   - POST /v1/messages/count_tokens token counting
 *   - HEAD /api/hello                connection-warming probe -> 204 (unlogged)
 *   - GET  /api/hello                health/version JSON (unlogged)
 *   Admin listener (ADMIN_PORT, default 8788):
 *   - GET  /                         registry status page (HTML)
 *   - GET  /status.json              registry snapshot (JSON, admin-key gated)
 *   - GET  /config, /logs, /providers, /chat  management HTML shells
 *   - GET  /api/config*, /api/providers/status, /api/logs/*, /metrics
 *   - POST /api/config, /api/chat    (admin key + CSRF)
 *
 * All inference translation handlers (Paths P/C/M) are fully wired. All
 * model/registry data shown is real, discovered at runtime — never hardcoded.
 * Inference routes authenticate with config.inboundAuth.keys; admin routes
 * authenticate with config.admin.keys ONLY (inference keys never authorize
 * management) and 404 without an admin block. LAN-only bind is an additional
 * mitigation, not the access control itself.
 */
import { credentialState, resolveBedrockMode } from "./auth/bedrock-mode.ts";
import { generateShortLivedBedrockToken } from "./auth/bedrock-token.ts";
import { authenticateAdmin, authenticateInbound } from "./auth/inbound.ts";
import { BEDROCK_DEV_SENTINELS } from "./auth/token-provider.ts";
import {
  type CredentialPoolEntry,
  externalProviderOrigin,
  type InboundKeyEntry,
  type LoggingConfig,
  loadConfigResilient,
  type ProxyConfig,
  preserveSecretRefsFrom,
  saveConfig,
  serializeConfig,
  validateConfig,
} from "./config.ts";
import { countTokensForTarget, countTokensResponseForTarget } from "./count-tokens.ts";
import type { PathReasoningOptions, ReasoningEffort } from "./effort.ts";
import {
  BadRequestError,
  PayloadTooLargeError,
  ProviderCooldownError,
  ProviderDisabledError,
  ProxyError,
  UnauthorizedError,
  UpstreamError,
  UpstreamTimeoutError,
  UpstreamUnreachableError,
} from "./errors.ts";
import {
  CredentialCooldownStore,
  estimateInputTokensFromBytes,
  executeWithFailover,
  isClientDisconnect,
  isContextTooLong,
  isProviderConversionBug,
  poolEntryIdentities,
} from "./failover.ts";
import { renderChatPageHtml } from "./http/chat-page.ts";
import { renderConfigPageHtml } from "./http/config-page.ts";
import { renderLogViewerHtml } from "./http/log-viewer-page.ts";
import { renderProvidersPageHtml } from "./http/providers-page.ts";
import {
  buildRegistrySnapshot,
  emptyRegistrySnapshot,
  renderRegistryHtml,
} from "./http/registry-page.ts";
import { preconnectOrigin, toTransportError, UpstreamRequestError } from "./http/upstream.ts";
import { buildZip, ZipLimitError } from "./http/zip.ts";
import { type CaptureContext, extractRequestTelemetry, summarizeTools } from "./logging/capture.ts";
import { LogStore } from "./logging/log-store.ts";
import type {
  ErrorClass,
  RequestMetadataFilters,
  TurnOptimizerArm,
  TurnOptimizerStats,
} from "./logging/log-types.ts";
import { errorMessage, logger, newRequestId } from "./logging/logger.ts";
import { metricsRegistry } from "./logging/metrics.ts";
import { deferredPromptSurface } from "./logging/prompt-surface.ts";
import {
  currentRequestContext,
  type RequestServingInfo,
  requestContext,
  servingKeyToken,
  updateRequestContext,
} from "./logging/request-context.ts";
import {
  observeInferenceResponse,
  type RequestMetadataInput,
  recordFailedMetadata,
} from "./logging/request-metadata.ts";
import { noteServing } from "./logging/serving-alert.ts";
import { isBlockedCanonicalId } from "./model/blocklist.ts";
import { formatCanonicalId, parseCanonicalId } from "./model/canonical-id.ts";
import {
  type Catalog,
  CatalogManager,
  createHttpDiscoveryClient,
  type RegionTokenProvider,
} from "./model/catalog.ts";
import {
  type CompactionFrontierStore,
  type ContextOptimizationStats,
  createCompactionFrontierStore,
  optimizeContext,
} from "./paths/context-optimizer.ts";
import { handleConverseMessages } from "./paths/converse.ts";
import { handleMantleMessages } from "./paths/mantle.ts";
import { normalizeMcpContentBlocks } from "./paths/mcp-blocks.ts";
import { handlePassthroughMessages } from "./paths/passthrough.ts";
import {
  assertInboundLimits,
  type JsonObject,
  parseJsonObject,
  readBodyWithLimit,
} from "./paths/relay.ts";
import { publicTierStatuses, type route, VIRTUAL_PROVIDER, virtualTierStatuses } from "./router.ts";
import { resolveSecret } from "./secrets.ts";
import { SessionAffinityStore, selectOptimizerArm } from "./session-affinity.ts";
import { loadTlsMaterial, type TlsMaterial } from "./tls.ts";
import { commitSha, VERSION } from "./version.ts";

const CONFIG_PATH = Bun.env.CONFIG_PATH ?? "config.local.jsonc";

/** Default max_tokens for the built-in chat test page when the body omits it. */
const DEFAULT_CHAT_MAX_TOKENS = 1024;

/**
 * The resolved literal secret of the process-minted ephemeral inbound entry
 * (never the ref object), or "" if no ephemeral entry exists.
 */
function ephemeralInboundKeyValue(config: ProxyConfig): string {
  const entry = config.inboundAuth.keys.find((k) => k.label === "ephemeral");
  return resolveSecret(entry?.secret ?? "");
}

/** Parse a port env override with a NaN/range guard (fail fast, not a silent NaN). */
function parsePortOverride(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n >= 65536) {
    throw new Error(`Invalid ${name} env value "${raw}": must be an integer in (0, 65536)`);
  }
  return n;
}
// Import-time guard: an invalid PORT in the process environment fails the
// module import loudly (pre-existing behavior, covered by a test).
parsePortOverride(Bun.env.PORT, 8787, "PORT");

/** Result of {@link resolveBindHost}: the interface to bind plus a downgrade flag. */
export interface BindHostResolution {
  readonly host: string;
  /**
   * True when the config asked for `0.0.0.0` (all interfaces) but no explicit
   * `HOST` env override was set — the bind was downgraded to loopback so an
   * all-interfaces exposure is never silent.
   */
  readonly downgradedAllInterfaces: boolean;
}

/**
 * Resolve the effective bind host.
 *
 * An explicit, non-empty `HOST` env var always wins (the CLI sets it to the LAN
 * `${BIND_IP}` in local mode; compose sets it to `0.0.0.0` so the container can
 * publish on `${BIND_IP}` + loopback). Otherwise a concrete config host is used
 * as-is. A config of `0.0.0.0` WITHOUT that explicit env override is the one
 * dangerous combination — binding every interface silently — so it is downgraded
 * to loopback with `downgradedAllInterfaces` set (the caller logs a warning).
 */
export function resolveBindHost(
  configHost: string | undefined,
  envHost: string | undefined,
): BindHostResolution {
  if (envHost !== undefined && envHost !== "") {
    return { host: envHost, downgradedAllInterfaces: false };
  }
  if (configHost !== undefined && configHost !== "" && configHost !== "0.0.0.0") {
    return { host: configHost, downgradedAllInterfaces: false };
  }
  return { host: "127.0.0.1", downgradedAllInterfaces: configHost === "0.0.0.0" };
}

/** True for loopback bind hosts (where an admin listener may speak plain HTTP). */
function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
}

/** Request handler accepted by a listener (sync or async). */
export type ListenerHandler = (req: Request) => Response | Promise<Response>;

/** Options passed to the injectable `serve` seam (mirrors the Bun.serve subset we use). */
export interface ServeOptions {
  readonly hostname: string;
  readonly port: number;
  readonly fetch: ListenerHandler;
  readonly idleTimeout: number;
  readonly tls?: TlsMaterial;
}

/** Minimal listening-server surface `startListeners` returns and shutdown stops. */
export interface ListenerServer {
  readonly hostname: string | undefined;
  readonly port: number | undefined;
  stop(closeActiveConnections?: boolean): void | Promise<void>;
}

/** Injectable serve function (defaults to `Bun.serve`). */
export type ServeFn = (options: ServeOptions) => ListenerServer;

/** Options for {@link startListeners}. */
export interface StartListenersOptions {
  readonly config: ProxyConfig;
  readonly inferenceHandler: ListenerHandler;
  readonly adminHandler: ListenerHandler;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly serve?: ServeFn | typeof Bun.serve;
}

/** Listener servers returned by {@link startListeners}. */
export interface StartedListeners {
  readonly inference: ListenerServer;
  /** Dual-listener mode only: HTTPS inference listener on `server.tlsPort`. */
  readonly inferenceTls?: ListenerServer;
  readonly admin?: ListenerServer;
}

/** Default serve implementation: a real Bun HTTP/HTTPS server. */
function bunServe(options: ServeOptions): ListenerServer {
  return Bun.serve({
    hostname: options.hostname,
    port: options.port,
    fetch: options.fetch,
    idleTimeout: options.idleTimeout,
    ...(options.tls !== undefined ? { tls: options.tls } : {}),
  });
}

/**
 * Start the inference listener (always) and the admin listener (only when
 * `config.admin` is set) — design §1.5.
 *
 * - Inference binds `resolveBindHost(config.server.host, HOST)` on
 *   `PORT` (env override) else `config.server.port`, with TLS material from
 *   `config.server.tls`. Without TLS it stays HTTP with a warning.
 * - Dual-listener mode (`server.tls` + `server.tlsPort`): `server.port` serves
 *   the SAME inference handler over plain HTTP (explicit Owner choice for
 *   unchanged home settings; a startup warning names host:port) while an
 *   additional HTTPS inference listener serves on `server.tlsPort` using
 *   `server.tls`. Clients needing TLS use the tlsPort listener.
 * - Admin binds `resolveBindHost(config.admin.host ?? config.server.host,
 *   ADMIN_HOST)` on `ADMIN_PORT` (env override) else `config.admin.port`, with
 *   TLS from `admin.tls ?? server.tls`. When no TLS is configured the admin
 *   listener is allowed only on loopback (warning); a non-loopback bind is
 *   downgraded to `127.0.0.1` with a warning.
 *
 * `serve` is injectable so tests can assert the binding/TLS options without
 * opening sockets; `main()` uses the real `Bun.serve`.
 */
export function startListeners(opts: StartListenersOptions): StartedListeners {
  const { config, inferenceHandler, adminHandler } = opts;
  const env = opts.env ?? Bun.env;
  const serveFn = (opts.serve ?? bunServe) as ServeFn;

  // Resolve ALL listeners (ports, hosts, TLS files, warnings) before binding
  // any one of them, so an invalid second listener/TLS config never leaves a
  // half-started server behind.
  const inferenceBind = resolveBindHost(config.server.host, env.HOST);
  const inferencePort = parsePortOverride(env.PORT, config.server.port, "PORT");
  const serverTlsCfg = config.server.tls;

  let inferenceTlsPlan: { hostname: string; port: number; tls: TlsMaterial } | undefined;
  let inferenceTlsMaterial: TlsMaterial | undefined;
  if (serverTlsCfg !== undefined) {
    const material = loadTlsMaterial(serverTlsCfg);
    if (config.server.tlsPort !== undefined) {
      if (config.server.tlsPort === inferencePort) {
        throw new Error(
          `config.server.tlsPort ${config.server.tlsPort} conflicts with the inference port ${inferencePort}`,
        );
      }
      inferenceTlsPlan = {
        hostname: inferenceBind.host,
        port: config.server.tlsPort,
        tls: material,
      };
    } else {
      // Single-listener mode: inference on server.port speaks HTTPS.
      inferenceTlsMaterial = material;
    }
  }

  let adminPlan: { hostname: string; port: number; tls: TlsMaterial | undefined } | undefined;
  const adminCfg = config.admin;
  if (adminCfg !== undefined) {
    const adminBind = resolveBindHost(adminCfg.host ?? config.server.host, env.ADMIN_HOST);
    if (adminBind.downgradedAllInterfaces) {
      logger.warn(
        "config.admin.host resolves to 0.0.0.0 but ADMIN_HOST is not set — binding admin loopback only; set ADMIN_HOST=0.0.0.0 to explicitly expose all interfaces",
      );
    }
    let adminHost = adminBind.host;
    const adminTlsCfg = adminCfg.tls ?? serverTlsCfg;
    if (adminTlsCfg === undefined) {
      if (isLoopbackHost(adminHost)) {
        logger.warn("admin listener without TLS on loopback", { host: adminHost });
      } else {
        logger.warn(
          `admin listener without TLS on non-loopback host ${adminHost} — downgrading bind to 127.0.0.1`,
        );
        adminHost = "127.0.0.1";
      }
    }
    const adminPort = parsePortOverride(env.ADMIN_PORT, adminCfg.port, "ADMIN_PORT");
    if (inferenceTlsPlan !== undefined && inferenceTlsPlan.port === adminPort) {
      throw new Error(
        `config.server.tlsPort ${inferenceTlsPlan.port} conflicts with the admin port ${adminPort}`,
      );
    }
    const adminTls = adminTlsCfg === undefined ? undefined : loadTlsMaterial(adminTlsCfg);
    adminPlan = { hostname: adminHost, port: adminPort, tls: adminTls };
  }

  if (inferenceBind.downgradedAllInterfaces) {
    logger.warn(
      "config.server.host is 0.0.0.0 but HOST is not set — binding loopback only; set HOST=0.0.0.0 to explicitly expose all interfaces",
    );
  }
  if (serverTlsCfg === undefined) {
    logger.warn("inference listener without TLS; HTTP is for local development only");
  } else if (inferenceTlsPlan !== undefined) {
    const hostPort = `${inferenceTlsPlan.hostname}:${inferencePort}`;
    if (isLoopbackHost(inferenceTlsPlan.hostname)) {
      logger.warn(
        `plain HTTP inference listener enabled on ${hostPort} (dual-listener mode; HTTPS inference is on ${inferenceTlsPlan.hostname}:${inferenceTlsPlan.port})`,
      );
    } else {
      logger.warn(
        `plain HTTP inference listener enabled on ${hostPort} — LAN plaintext (explicit dual-listener mode); TLS clients must use https://${inferenceTlsPlan.hostname}:${inferenceTlsPlan.port}`,
      );
    }
  }

  const inference = serveFn({
    hostname: inferenceBind.host,
    port: inferencePort,
    fetch: inferenceHandler,
    idleTimeout: 0,
    ...(inferenceTlsMaterial !== undefined ? { tls: inferenceTlsMaterial } : {}),
  });

  let inferenceTls: ListenerServer | undefined;
  if (inferenceTlsPlan !== undefined) {
    inferenceTls = serveFn({
      hostname: inferenceTlsPlan.hostname,
      port: inferenceTlsPlan.port,
      fetch: inferenceHandler,
      idleTimeout: 0,
      tls: inferenceTlsPlan.tls,
    });
  }

  let admin: ListenerServer | undefined;
  if (adminPlan !== undefined) {
    admin = serveFn({
      hostname: adminPlan.hostname,
      port: adminPlan.port,
      fetch: adminHandler,
      idleTimeout: 0,
      ...(adminPlan.tls !== undefined ? { tls: adminPlan.tls } : {}),
    });
  }
  return {
    inference,
    ...(inferenceTls !== undefined ? { inferenceTls } : {}),
    ...(admin !== undefined ? { admin } : {}),
  };
}

/**
 * Canonical key of the listener topology (server host/port/TLS paths + admin
 * host/port/TLS paths) used by `performConfigReload` to warn when a reload
 * changed fields that only take effect on restart. Env HOST/PORT/ADMIN_HOST/
 * ADMIN_PORT overrides take the same precedence as {@link startListeners}.
 */
export function listenerTopologyKey(
  config: ProxyConfig,
  env: Readonly<Record<string, string | undefined>> = {},
): string {
  const serverTls = config.server.tls;
  const admin = config.admin;
  const inferenceHost = resolveBindHost(config.server.host, env.HOST).host;
  const inferencePort =
    env.PORT !== undefined && env.PORT !== "" ? env.PORT : String(config.server.port);
  const adminHost =
    admin === undefined
      ? null
      : resolveBindHost(admin.host ?? config.server.host, env.ADMIN_HOST).host;
  const adminPort =
    admin === undefined
      ? null
      : env.ADMIN_PORT !== undefined && env.ADMIN_PORT !== ""
        ? env.ADMIN_PORT
        : String(admin.port);
  const adminTls = admin === undefined ? null : (admin.tls ?? serverTls);
  return JSON.stringify([
    inferenceHost,
    inferencePort,
    config.server.tlsPort ?? null,
    serverTls?.certFile ?? null,
    serverTls?.keyFile ?? null,
    admin === undefined
      ? null
      : [adminHost, adminPort, adminTls?.certFile ?? null, adminTls?.keyFile ?? null],
  ]);
}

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
  // Defense in depth (R15): the failover engine already converts a final
  // UpstreamRequestError into a typed 504/502 error; any residual instance
  // surfacing here is classified the same way instead of the generic 500.
  if (err instanceof UpstreamRequestError) {
    err = toTransportError(err);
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
 * Gate the management/observability API (config, logs, chat, metrics) behind
 * the ADMIN key (`config.admin.keys` ONLY — inference keys never authorize
 * management). Returning resolved credentials to the config UI is only
 * acceptable because this check runs first — an unauthenticated network client
 * can neither read nor overwrite the config. The HTML shells that call these
 * endpoints are public markup carrying no secret; they attach the key from the
 * browser session on each fetch. Throws UnauthorizedError (-> 401) when the key
 * is missing/invalid.
 */
function authenticateManagement(req: Request, config: ProxyConfig) {
  return authenticateAdmin(req, config);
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
 * Enforce per-inbound-key limits (R11), on the RAW inbound estimate computed
 * from the request body bytes BEFORE parsing/optimization/routing: the key
 * limit is a caller budget and must reject before any work.
 *
 * - `contextWindowTokens`: estimate above the ceiling → 413
 *   `request_too_large` naming the key label, estimate and limit. An estimate
 *   exactly equal to the limit is allowed.
 * - `maxOutputTokens`: a numeric `max_tokens` above the ceiling → 400
 *   `invalid_request_error` naming the key label and limit. A missing or
 *   non-numeric `max_tokens` is left to `assertMaxTokens` (unchanged).
 *
 * Missing limit fields on the key are a no-op. `/api/chat` uses the admin
 * key (no limits) and never calls this.
 */
export function assertKeyLimits(
  parsed: JsonObject,
  key: InboundKeyEntry,
  inboundEstimate: number,
): void {
  if (key.contextWindowTokens !== undefined && inboundEstimate > key.contextWindowTokens) {
    throw new PayloadTooLargeError(
      `Request exceeds contextWindowTokens of key "${key.label}" (estimated ${inboundEstimate} tokens, limit ${key.contextWindowTokens})`,
    );
  }
  if (
    key.maxOutputTokens !== undefined &&
    typeof parsed.max_tokens === "number" &&
    parsed.max_tokens > key.maxOutputTokens
  ) {
    throw new BadRequestError(
      `Request exceeds maxOutputTokens of key "${key.label}" (max_tokens ${parsed.max_tokens}, limit ${key.maxOutputTokens})`,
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
      bearer: resolveSecret(primary?.credential ?? externalProvider.credential),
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
 * Build the metadata input for a failed inference dispatch from the request
 * serving context (whatever the failover engine / dispatcher recorded before
 * the error).
 */
function failedMetadataInput(
  serving: RequestServingInfo | undefined,
  requestId: string,
  requestedAt: string,
): RequestMetadataInput {
  return {
    requestId: serving?.requestId ?? requestId,
    requestedAt,
    ...(serving?.sessionId !== undefined ? { sessionId: serving.sessionId } : {}),
    callerKeyLabel: serving?.callerKeyLabel ?? "unknown",
    modelRequested: serving?.requestedModel ?? "unknown",
    ...(serving?.servedModel !== undefined ? { modelServed: serving.servedModel } : {}),
    ...(serving?.provider !== undefined ? { provider: serving.provider } : {}),
    ...(serving?.keyLabel !== undefined ? { servingKeyLabel: serving.keyLabel } : {}),
    ...(serving?.estimatedInputTokens !== undefined
      ? { estimatedInputTokens: serving.estimatedInputTokens }
      : {}),
    streamed: false,
    failoverAttempts: Math.max(0, (serving?.attempts ?? 1) - 1),
  };
}

/**
 * R22: tag a successful inference response with the canonical id of the
 * candidate that actually served it (`x-ccpp-served-model`), so clients can
 * see failover results without inspecting the body. Copies status/headers
 * (content-type and any existing headers preserved) and passes the body
 * stream through untouched — never buffered, so SSE streaming is unaffected.
 * Applied AFTER the response observer: the observer preserves all headers,
 * and this helper adds the served-model header on top.
 */
export function withServedModel(response: Response, servedModel: string): Response {
  const headers = new Headers(response.headers);
  headers.set("x-ccpp-served-model", servedModel);
  return new Response(response.body, {
    status: response.status,
    ...(response.statusText ? { statusText: response.statusText } : {}),
    headers,
  });
}

/**
 * Map a dispatch error to a typed {@link ErrorClass} for the failure-turn index
 * row (feeds `/api/logs/analytics` `errors`). Returns null when the failure has
 * no meaningful inference class (auth, malformed body, missing max_tokens, …) —
 * those are client errors, not failed turns.
 */
export function mapErrorClass(err: unknown): ErrorClass | null {
  if (err instanceof UpstreamError) {
    if (err.status === 429) return "rate_limit";
    // Upstream 5xx has no dedicated class; "network" is the closest bucket for
    // an upstream/infrastructure failure in the prompt-failure histogram.
    if (err.status >= 500) return "network";
    if (isProviderConversionBug(err)) return "conversion_bug";
    if (isContextTooLong(err)) return "context_overflow";
    return null;
  }
  if (err instanceof ProviderCooldownError) return "rate_limit";
  if (err instanceof PayloadTooLargeError) return "context_overflow";
  if (err instanceof UpstreamTimeoutError || err instanceof UpstreamUnreachableError) {
    return "network";
  }
  if (err instanceof UpstreamRequestError) return "network";
  return null;
}

/**
 * Record a MINIMAL failure turn for a failed inference dispatch, so analytics
 * `errors` is non-zero in production. Only typed failures (see
 * {@link mapErrorClass}) are recorded — never auth/validation errors — and only
 * when turn capture is enabled. The metrics seam is deliberately NOT touched
 * here: the server completion hook already owns request/latency/failover
 * counters, so a failure is counted exactly once.
 */
function recordFailedTurn(
  store: LogStore,
  req: Request,
  serving: RequestServingInfo | undefined,
  err: unknown,
  requestedAt: string,
): void {
  // Minimal Runtime stubs in tests may omit capturesTurns; a metrics/failure
  // hook must never break the response path. Optional METHOD call (not a
  // detached reference) so `this` stays bound to the store.
  if ((store as { capturesTurns?: () => boolean }).capturesTurns?.() !== true) return;
  const errorClass = mapErrorClass(err);
  if (errorClass === null) return;
  const sessionHeader = req.headers.get("x-claude-code-session-id")?.trim();
  const model = serving?.servedModel ?? serving?.requestedModel ?? "unknown";
  void store
    .recordTurn({
      sessionId: sessionHeader || `failed-${crypto.randomUUID()}`,
      canonicalModel: model,
      invocationModel: "unknown",
      backend: "unknown",
      translationPath: "unknown",
      streamed: false,
      systemHash: null,
      messages: [],
      responseContent: [],
      stopReason: null,
      usage: { inputTokens: 0, outputTokens: 0 },
      ...(serving?.servedModel !== undefined ? { modelServed: serving.servedModel } : {}),
      ...(serving?.keyLabel !== undefined ? { servingKeyLabel: serving.keyLabel } : {}),
      failover: (serving?.attempts ?? 1) > 1,
      errorClass,
      requestedAt,
      respondedAt: new Date().toISOString(),
    })
    .catch(() => {
      // Failure recording is best-effort telemetry; never disturb the error path.
    });
}

/**
 * Persist one raw upstream error body (opt-in `logging.capture.upstreamErrors`)
 * so future fixture captures can record real provider error bodies instead of
 * hand-authored payloads. Only surfaced {@link UpstreamError}s reach this hook
 * (failover-consumed intermediate errors and in-stream SSE errors do not — see
 * the upstream-errors module doc). A final context-too-long upstream 400 is
 * surfaced to the client as a typed 413 `PayloadTooLargeError` (R14) carrying
 * the original UpstreamError as `cause`; that cause is unwrapped here so the
 * raw upstream body (e.g. z.ai 1261) is still captured with its upstream
 * status/context. Nothing here reads request headers or credentials: the
 * serving key travels as a LABEL, and free-text context is redacted inside the
 * capture. Minimal-Runtime stubs in tests may omit the method, so it is called
 * as an OPTIONAL method — a missing hook must never break the error path.
 */
export function noteUpstreamError(
  store: LogStore,
  err: unknown,
  serving: RequestServingInfo | undefined,
  requestId: string,
  pathname: string,
): void {
  const upstream =
    err instanceof UpstreamError
      ? err
      : err instanceof PayloadTooLargeError &&
          err.cause instanceof UpstreamError &&
          isContextTooLong(err.cause)
        ? err.cause
        : undefined;
  if (upstream === undefined) return;
  // Optional method call (never a detached reference) so `this` stays bound to
  // the store: minimal Runtime stubs in tests may omit the method entirely.
  const capture = (store as { captureUpstreamError?: (e: UpstreamError, m: unknown) => void })
    .captureUpstreamError;
  if (capture === undefined) return;
  const context = upstream.context ?? {};
  store.captureUpstreamError(upstream, {
    requestId,
    path: pathname,
    route: typeof context.route === "string" ? context.route : null,
    provider: typeof context.provider === "string" ? context.provider : (serving?.provider ?? null),
    requestedModel: serving?.requestedModel ?? null,
    servedModel: typeof context.model === "string" ? context.model : (serving?.servedModel ?? null),
    servingKey:
      serving?.provider !== undefined && serving.keyLabel !== undefined
        ? servingKeyToken(serving.provider, serving.keyLabel)
        : null,
  });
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
  inboundBytes?: number,
  compactionFrontierStore?: CompactionFrontierStore,
  callerKey?: InboundKeyEntry,
): Promise<{
  response: Response;
  canonicalId: ReturnType<typeof parseCanonicalId>;
  target: ReturnType<typeof route>;
  /** Canonical id of the candidate that actually served (after failover). */
  servedModel: string;
  keyLabel?: string;
  /** Failover attempts beyond the first that served this request. */
  failoverAttempts: number;
  /**
   * Token-optimizer stats of the attempt that served (arm, triggered, byte
   * sizes, block counts) for the per-turn `turn_optimizer` row; absent while
   * the optimizer is disabled.
   */
  optimizer?: TurnOptimizerStats;
  /**
   * Effective reasoning effort emitted by the attempt that served (after
   * capability mapping/defaults); absent when no effort field was emitted.
   * Consumed by request metadata in Task 5.3.
   */
  effectiveEffort?: ReasoningEffort;
  /**
   * Input-size estimate supplied to the failover engine (post-optimizer
   * preview, see estimateInputTokensFromBytes); threaded to M5 metadata.
   */
  estimatedInputTokens?: number;
  /**
   * Exact input token count from the provider's count_tokens call (R12), when
   * the near-limit exact count ran and succeeded for the serving candidate.
   */
  exactInputTokens?: number;
}> {
  const canonicalId = parseCanonicalId(modelFromBody(parsed));
  // Record what the client ASKED for (may be a virtual tier id); the engine
  // records what actually SERVED — both land on the request-completed line.
  updateRequestContext({ requestedModel: formatCanonicalId(canonicalId) });
  // ORDERING CONTRACT: MCP normalization runs BEFORE context optimization. The
  // optimizer must see MCP-connector blocks as standard tool_use/tool_result so
  // their content counts toward its size estimate and char caps. `parsed` (used
  // by turn capture) is never mutated.
  const mcpNormalized = normalizeMcpContentBlocks(parsed);
  if (mcpNormalized.changed) {
    logger.debug("normalized MCP content blocks for outbound request", {
      ...mcpNormalized.stats,
    });
  }
  const baseBody = mcpNormalized.body;
  // The precomputed inbound byte length only describes the UNCHANGED body; when
  // MCP normalization rewrote blocks the optimizer re-measures (omit `bytes`).
  const bytesOption = mcpNormalized.changed ? undefined : inboundBytes;

  // Per-target optimization (memoized by the stripThinking flag): targets only
  // resolve inside the failover exec, so each target optimizes on demand. The
  // compaction frontier store is process-wide (constructed once per Runtime) so
  // frozen frontiers survive hot reloads like the cooldown store. Each cached
  // pass keeps its own stats so the per-turn record can carry the ones of the
  // attempt that actually served (see `servingOptimizer` below).
  const optimizedCache = new Map<
    boolean,
    { body: JsonObject; bytesAfter: number; stats: ContextOptimizationStats }
  >();
  // A/B arm for the token optimizer (tokenOptimization.experiment*Weight):
  // hashed once per request from the session id; only computed while the
  // optimizer is enabled — the disabled path never reads it.
  const optimizerEnabled = config.tokenOptimization?.enabled === true;
  const arm: TurnOptimizerArm = optimizerEnabled
    ? selectOptimizerArm(
        sessionId,
        config.tokenOptimization?.experimentActiveWeight ?? 0,
        config.tokenOptimization?.experimentControlWeight ?? 0,
      )
    : "active";
  // `onPruned` is deduped per request: the first pass that actually prunes
  // records the (global, unlabeled) Prometheus counters — the per-target
  // stripThinking variant may prune a little more, but the counters are
  // request-scoped, not pass-scoped.
  let prunedRecorded = false;
  const onPruned = (stats: { bytesBefore: number; bytesAfter: number }): void => {
    if (prunedRecorded) return;
    prunedRecorded = true;
    metricsRegistry.observeContextPruned(stats);
  };
  const optimizeFor = (
    stripThinking: boolean,
  ): {
    body: JsonObject;
    bytesAfter: number;
    stats: ContextOptimizationStats;
  } => {
    const cached = optimizedCache.get(stripThinking);
    if (cached !== undefined) return cached;
    const result = optimizeContext(baseBody, config.tokenOptimization, {
      ...(bytesOption !== undefined ? { bytes: bytesOption } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(compactionFrontierStore !== undefined ? { frontierStore: compactionFrontierStore } : {}),
      stripThinking,
      arm,
      onPruned,
    });
    const entry = { body: result.body, bytesAfter: result.stats.bytesAfter, stats: result.stats };
    optimizedCache.set(stripThinking, entry);
    return entry;
  };
  // Context-window guard estimate from the OPTIMIZED body (Sonnet finding #2):
  // a request that fits after pruning must not be 413'd by a raw-body estimate.
  // stripThinking:false is the conservative preview (the largest body a target
  // may receive). When the optimizer is disabled AND MCP rewrote the body the
  // stats carry no byte count, so measure that one rare path directly.
  const preview = optimizeFor(false);
  const guardBytes =
    preview.bytesAfter > 0
      ? preview.bytesAfter
      : new TextEncoder().encode(JSON.stringify(preview.body)).length;
  const estimatedInputTokens = estimateInputTokensFromBytes(guardBytes);
  // Failure metadata rows after routing carry the post-optimizer guard estimate
  // (equal to the raw inbound estimate while the optimizer is off).
  updateRequestContext({ estimatedInputTokens });

  // Optimizer stats of the attempt that actually SERVES. Every exec records
  // the stats of the body it dispatches; the engine stops at the first success,
  // so a failed attempt's stats are simply overwritten by the next one — never
  // attributed to a turn. Persisted only while the optimizer is enabled.
  let servingOptimizer: ContextOptimizationStats | undefined;
  // Effective effort of the attempt that actually SERVES (overwritten per
  // attempt; the engine stops at the first success).
  let servingEffectiveEffort: ReasoningEffort | undefined;
  const outcome = await executeWithFailover({
    config,
    catalog,
    tokenProvider,
    canonicalId,
    ...(signal ? { signal } : {}),
    ...(cooldownStore ? { cooldownStore } : {}),
    ...(sessionAffinityStore ? { sessionAffinityStore } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(callerKey !== undefined ? { callerKey } : {}),
    estimatedInputTokens,
    // Near-limit exact counting (R12): when the preview estimate is >= 90% of
    // the inbound key's contextWindowTokens or the candidate's provider window
    // and the target has a count_tokens surface, count the OUTBOUND preview
    // body (same reasoning controls/auth/headers as the message call) once per
    // candidate before the message attempt.
    exactCount: {
      ...(callerKey?.contextWindowTokens !== undefined
        ? { keyLimit: callerKey.contextWindowTokens }
        : {}),
      ...(callerKey !== undefined ? { keyLabel: callerKey.label } : {}),
      estimate: estimatedInputTokens,
      count: async ({ target, entry }) => {
        const { bearer, authStyle } = await resolveOutboundAuth(
          config,
          tokenProvider,
          target,
          entry,
        );
        return countTokensForTarget(
          target,
          preview.body,
          bearer,
          authStyle,
          inboundHeaders,
          signal,
          callerKey,
        );
      },
    },
    exec: async ({ target, entry, callerKey: execCallerKey }) => {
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
      // Native Anthropic/Bedrock passthrough and z.ai's zaiWire replay depend on
      // the thinking blocks — never strip them (optimizeContext option
      // `stripThinking: false`). External non-zaiWire targets may strip old
      // thinking when stripOldThinking is enabled.
      const preserveThinking =
        target.translationPath === "passthrough" || target.zaiWire !== undefined;
      const optimized = optimizeFor(!preserveThinking);
      servingOptimizer = optimized.stats;
      const outboundBody = optimized.body;
      const reasoningOptions: PathReasoningOptions = {
        ...(execCallerKey !== undefined ? { callerKey: execCallerKey } : {}),
        onEffectiveEffort: (effort) => {
          servingEffectiveEffort = effort;
        },
      };
      switch (target.translationPath) {
        case "passthrough":
          return handlePassthroughMessages(
            target,
            inboundHeaders,
            bearer,
            outboundBody,
            authStyle,
            signal,
            reasoningOptions,
          );
        case "converse":
          return handleConverseMessages(target, bearer, outboundBody, signal, reasoningOptions);
        case "mantle":
          return handleMantleMessages(target, bearer, outboundBody, signal, reasoningOptions);
      }
    },
  });
  // Audible account-switch alert (config-gated): ping when this request was
  // served by a DIFFERENT account than the previous one. Identity is the shared
  // credential scope (clone providers share their base account, design §1.7).
  noteServing(config, outcome.target.credentialScope, outcome.keyLabel, outcome.servedModel);
  return {
    response: outcome.response,
    canonicalId,
    target: outcome.target,
    servedModel: outcome.servedModel,
    failoverAttempts: Math.max(0, outcome.attempts - 1),
    ...(outcome.keyLabel ? { keyLabel: outcome.keyLabel } : {}),
    // Threaded into turn capture -> `turn_optimizer`. Absent while the
    // optimizer is disabled (no row, zero cost) — and never a failed
    // attempt's stats.
    ...(optimizerEnabled && servingOptimizer !== undefined ? { optimizer: servingOptimizer } : {}),
    ...(servingEffectiveEffort !== undefined ? { effectiveEffort: servingEffectiveEffort } : {}),
    // Always present on the messages path (the engine was given this estimate);
    // read from the outcome so the returned metadata matches what the engine saw.
    estimatedInputTokens: outcome.estimatedInputTokens ?? estimatedInputTokens,
    ...(outcome.exactInputTokens !== undefined
      ? { exactInputTokens: outcome.exactInputTokens }
      : {}),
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
  compactionFrontierStore?: CompactionFrontierStore,
): Promise<Response> {
  const caller = authenticateInbound(req.headers, config.inboundAuth.keys);
  updateRequestContext({ callerKeyLabel: caller.label });
  const requestedAt = new Date().toISOString();
  // Parse the inbound body ONCE here; thread the parsed object through
  // inference and capture (no re-parse in extractModel/safeParse/the handler).
  // `bytes` is the whole-body size the capture layer uses to decide whether the
  // conversation fits the per-turn body budget (oversized -> `messagesOmitted`).
  const { text, bytes } = await readBodyWithLimit(req);
  // Raw inbound estimate (R11): computed from the raw body bytes BEFORE parse /
  // optimizer / routing — key limits are a caller budget and must reject before
  // any work. The provider context-window guard keeps its post-optimizer
  // preview estimate inside runInference.
  const inboundEstimate = estimateInputTokensFromBytes(bytes);
  // Pre-routing failures (e.g. key-limit 413 / 400) still record the raw
  // inbound estimate; runInference overwrites it with the post-optimizer guard
  // estimate once that is computed.
  updateRequestContext({ estimatedInputTokens: inboundEstimate });
  const parsed = parseJsonObject(text);
  assertInboundLimits(parsed, config.limits);
  assertMaxTokens(parsed);
  // Record the canonical requested model BEFORE key-limit enforcement (and the
  // optimizer/routing inside runInference) so a pre-routing failure (e.g. the
  // 413 key-limit rejection) still attributes its metadata row + metrics to the
  // model the caller asked for instead of "unknown".
  updateRequestContext({
    requestedModel: formatCanonicalId(parseCanonicalId(modelFromBody(parsed))),
  });
  assertKeyLimits(parsed, caller, inboundEstimate);
  // Session-sticky affinity + experiment arms key off the Claude Code session
  // header — only when present (absent/blank ⇒ configured order, as before).
  const sessionHeader = req.headers.get("x-claude-code-session-id")?.trim();
  const sessionId = sessionHeader ? sessionHeader : undefined;
  if (sessionId !== undefined) updateRequestContext({ sessionId });
  const {
    response,
    canonicalId,
    target,
    keyLabel,
    servedModel,
    failoverAttempts,
    optimizer,
    effectiveEffort,
    estimatedInputTokens,
    exactInputTokens,
  } = await runInference(
    config,
    catalog,
    tokenProvider,
    parsed,
    req.headers,
    req.signal,
    cooldownStore,
    sessionAffinityStore,
    sessionId,
    bytes,
    compactionFrontierStore,
    caller,
  );

  // Always-on observational capture (metadata + metrics + optional turn
  // capture) through ONE pull-driven tee; never blocks/alters the client
  // response. Reuses the parsed body.
  const toolTrace = summarizeTools(parsed.tools);
  const requestTelemetry = extractRequestTelemetry(parsed);
  const canonicalModel = formatCanonicalId(canonicalId);
  const tier = canonicalId.provider === VIRTUAL_PROVIDER ? canonicalId.nativeModelId : undefined;
  // Fingerprint the FULL instruction surface — the system prompt, the tool
  // definitions WITH their schemas, and injected instruction envelopes lifted out
  // of the conversation — so the prompt library distinguishes a tool-schema or
  // `<system-reminder>` change from a system-prompt one. DEFERRED (a thunk): the
  // ~244 KB canonical serialization is only computed inside the detached capture
  // task, never on the request/TTFB path.
  const promptSurface = store.captureActive()
    ? deferredPromptSurface({
        system: parsed.system,
        tools: parsed.tools,
        messages: parsed.messages,
      })
    : undefined;
  const captureCtx: CaptureContext = {
    sessionId: sessionId ?? `anon-${crypto.randomUUID()}`,
    canonicalModel,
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
    // Per-turn token-optimizer row (absent while the optimizer is disabled).
    ...(optimizer ? { optimizer } : {}),
    failoverAttempts,
    requestedAt,
  };
  const streamed = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  return withServedModel(
    observeInferenceResponse(
      store,
      response,
      {
        requestId: currentRequestContext()?.requestId ?? newRequestId(),
        requestedAt,
        ...(sessionId !== undefined ? { sessionId } : {}),
        callerKeyLabel: caller.label,
        modelRequested: canonicalModel,
        modelServed: servedModel,
        provider: target.provider,
        backend: target.backend,
        translationPath: target.translationPath,
        ...(tier !== undefined ? { tier } : {}),
        streamed,
        ...(estimatedInputTokens !== undefined ? { estimatedInputTokens } : {}),
        ...(exactInputTokens !== undefined ? { exactInputTokens } : {}),
        ...(requestTelemetry.effort !== undefined
          ? { requestedEffort: requestTelemetry.effort }
          : {}),
        ...(effectiveEffort !== undefined ? { effectiveEffort } : {}),
        ...(keyLabel !== undefined ? { servingKeyLabel: keyLabel } : {}),
        failoverAttempts,
        capture: captureCtx,
      },
      req.signal,
    ),
    servedModel,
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
  compactionFrontierStore?: CompactionFrontierStore,
): Promise<Response> {
  if (!config.chatPage.enabled) {
    return Response.json({ error: "chat page disabled" }, { status: 404 });
  }
  const requestedAt = new Date().toISOString();
  updateRequestContext({ sessionId: "chat-ui" });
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
  // Whole inbound body size: the capture layer uses it for the messagesOmitted
  // decision (same omission behavior as dispatchMessages — E4).
  const bodyBytes = new TextEncoder().encode(JSON.stringify(body)).length;
  const noHeaders = { get: () => null };
  // No session header on the chat page ⇒ no sticky/arm ordering (the optimizer
  // arm falls back to active); the context-window guard still applies,
  // estimated from the (possibly pruned) body inside runInference.
  const {
    response,
    canonicalId,
    target,
    keyLabel,
    servedModel,
    failoverAttempts,
    optimizer,
    effectiveEffort,
    estimatedInputTokens,
    exactInputTokens,
  } = await runInference(
    config,
    catalog,
    tokenProvider,
    body,
    noHeaders,
    req.signal,
    cooldownStore,
    sessionAffinityStore,
    undefined,
    bodyBytes,
    compactionFrontierStore,
    // Admin chat runs on the server credential with no inbound-key default effort.
    undefined,
  );

  const canonicalModel = formatCanonicalId(canonicalId);
  const tier = canonicalId.provider === VIRTUAL_PROVIDER ? canonicalId.nativeModelId : undefined;
  const captureCtx: CaptureContext = {
    sessionId: "chat-ui",
    canonicalModel,
    invocationModel: target.invocationId,
    backend: target.backend,
    translationPath: target.translationPath,
    system: raw.system ?? "You are a helpful assistant.",
    messages: Array.isArray(raw.messages) ? raw.messages : [],
    // Whole inbound body size for the messagesOmitted decision (E4).
    inboundBytes: bodyBytes,
    // The chat page offers no tools, so the tool part of the surface is
    // genuinely empty; injected instruction envelopes are still extracted.
    // Deferred (a thunk) so the canonicalization stays off the response path.
    // The chat body never carries effort/thinking fields (the builder above
    // drops them), so no telemetry enums are forwarded here.
    ...(store.captureActive()
      ? {
          promptSurface: deferredPromptSurface({
            system: body.system,
            tools: undefined,
            messages: body.messages,
          }),
        }
      : {}),
    ...(keyLabel ? { servingKeyLabel: keyLabel } : {}),
    modelServed: servedModel,
    // Per-turn token-optimizer row (absent while the optimizer is disabled).
    ...(optimizer ? { optimizer } : {}),
    failoverAttempts,
    requestedAt,
  };
  const streamed = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  return withServedModel(
    observeInferenceResponse(
      store,
      response,
      {
        requestId: currentRequestContext()?.requestId ?? newRequestId(),
        requestedAt,
        sessionId: "chat-ui",
        callerKeyLabel: currentRequestContext()?.callerKeyLabel ?? "unknown",
        modelRequested: canonicalModel,
        modelServed: servedModel,
        provider: target.provider,
        backend: target.backend,
        translationPath: target.translationPath,
        ...(tier !== undefined ? { tier } : {}),
        streamed,
        ...(estimatedInputTokens !== undefined ? { estimatedInputTokens } : {}),
        ...(exactInputTokens !== undefined ? { exactInputTokens } : {}),
        ...(effectiveEffort !== undefined ? { effectiveEffort } : {}),
        ...(keyLabel !== undefined ? { servingKeyLabel: keyLabel } : {}),
        failoverAttempts,
        capture: captureCtx,
      },
      req.signal,
    ),
    servedModel,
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
  const bedrockSecret = config.providers.bedrock?.credential;
  const bedrockCred = bedrockSecret === undefined ? undefined : resolveSecret(bedrockSecret);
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
    const resolvedCredential = resolveSecret(p.credential);
    external[key] = {
      type: p.type,
      auth: p.auth,
      credential: resolvedCredential,
      state: credentialState(resolvedCredential),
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
  const caller = authenticateInbound(req.headers, config.inboundAuth.keys);
  updateRequestContext({ callerKeyLabel: caller.label });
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
    callerKey: caller,
    countTokensOnly: true,
    ...(cooldownStore ? { cooldownStore } : {}),
    exec: async ({ target, entry, callerKey: execCallerKey }) => {
      if (target.translationPath !== "passthrough" || !target.countTokensPath) {
        // Filtered above; kept for the type checker + defense in depth.
        throw new BadRequestError("count_tokens is not supported for this backend/model");
      }
      const { bearer, authStyle } = await resolveOutboundAuth(config, tokenProvider, target, entry);
      return countTokensResponseForTarget(
        target,
        countBody,
        bearer,
        authStyle,
        req.headers,
        req.signal,
        execCallerKey,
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
  /**
   * Token-optimizer compaction frontiers — process-wide so frozen boundaries
   * survive hot reloads (constructed once per process, like the cooldown store).
   */
  compactionFrontierStore: CompactionFrontierStore;
}

/** Options for {@link buildRuntime} beyond the carried-over stores. */
export interface BuildRuntimeOptions {
  /**
   * Reuse an existing LogStore instead of constructing one (hot-reload when the
   * logging config is unchanged). Prevents two writers from racing on the same
   * index.db/spool.
   */
  readonly reuseLogStore?: LogStore;
  /** Reuse the process-wide compaction frontier store (hot reloads). */
  readonly existingCompactionFrontierStore?: CompactionFrontierStore;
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
  opts: BuildRuntimeOptions = {},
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
  // Reuse the existing store when the logging config is unchanged (hot reload):
  // constructing a second store would open a second writer on the SAME
  // index.db/spool and race the running one.
  const logStore = opts.reuseLogStore ?? new LogStore(config.logging);
  if (opts.reuseLogStore === undefined) await logStore.verifyWritable();
  // Reuse an existing cooldown store across hot-reloads so in-flight cooldowns
  // are preserved when config changes (e.g. a UI save). On first boot, create
  // a new one backed by a state file in the (mounted, persistent) logging
  // dir, so cooldowns + quota marks survive restarts/reboots too. When
  // `logging.dir` changed on a reload, repoint the EXISTING store's persistence
  // to the new path (in-memory marks are preserved).
  const cooldownStatePath = cooldownStatePathFor(config.logging.dir);
  const cooldownStore =
    existingCooldownStore ?? new CredentialCooldownStore({ statePath: cooldownStatePath });
  if (existingCooldownStore !== undefined) existingCooldownStore.setStatePath(cooldownStatePath);
  // Reuse an existing affinity store across hot-reloads (like the cooldown
  // store): pins are (sessionId, tier)-keyed and simply expire on their TTL
  // when a reload changes the tiers. In-memory only, by design.
  const sessionAffinityStore = existingSessionAffinityStore ?? new SessionAffinityStore();
  // Process-wide compaction frontiers (see Runtime) — reuse across reloads so
  // a frozen optimizer boundary survives a config save.
  const compactionFrontierStore =
    opts.existingCompactionFrontierStore ?? createCompactionFrontierStore();
  return {
    config,
    tokenProvider: mode.enabled ? mode.tokenProvider : null,
    catalogManager,
    logStore,
    cooldownStore,
    sessionAffinityStore,
    compactionFrontierStore,
  };
}

/** Cooldown persistence file for a logging dir (trailing slashes stripped). */
function cooldownStatePathFor(loggingDir: string): string {
  return `${loggingDir.replace(/\/+$/, "")}/cooldown-state.json`;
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
  /** Token-optimizer compaction frontier store (shared runtime reference). */
  compactionFrontierStore: CompactionFrontierStore;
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

function handleRegistryPage({ config }: RouteContext): Response {
  // The HTML shell is public markup with NO embedded snapshot: /status.json is
  // admin-key gated, and the page refreshes it via window.adminFetch once the
  // browser holds the admin key.
  return new Response(renderRegistryHtml(emptyRegistrySnapshot(), config.chatPage.enabled), {
    headers: htmlHeaders,
  });
}

function handleRegistryJson({ config, catalogManager }: RouteContext): Response {
  return Response.json(buildRegistrySnapshot(config, catalogManager.current()));
}

function handleModelsList({ config, catalogManager }: RouteContext): Response {
  const catalog = catalogManager.current();
  const models = catalog.models
    .map((m) => ({
      id: formatCanonicalId({
        provider: m.provider,
        backend: m.backend,
        profilePrefix: m.regionKey,
        nativeModelId: m.nativeModelId,
      }),
    }))
    .filter((m) => !isBlockedCanonicalId(m.id, config.blockedModels));
  const tiers = publicTierStatuses(config, catalog)
    .map((t) => ({
      id: formatCanonicalId({
        provider: VIRTUAL_PROVIDER,
        backend: "anthropic",
        profilePrefix: "global",
        nativeModelId: t.name,
      }),
      aliasOf: t.resolution,
      candidates: t.candidates,
      available: t.available,
      reasons: t.reasons,
    }))
    // A blocked tier id is omitted; blocked candidates were already excluded
    // from the public view's candidates/available/reasons.
    .filter((t) => !isBlockedCanonicalId(t.id, config.blockedModels));
  const data = models.concat(tiers).sort((a, b) => a.id.localeCompare(b.id));
  return Response.json({ data });
}

/** GET /v1/tiers — configured virtual tiers in config order (R3 drift check). */
function handleTiersList({ config, catalogManager }: RouteContext): Response {
  return Response.json({ tiers: publicTierStatuses(config, catalogManager.current()) });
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

/**
 * Cumulative byte cap enforced WHILE collecting export entries (before buildZip
 * materializes the archive). It matches buildZip's own 512 MiB total-bytes cap,
 * so a runaway export is rejected early — before every decompressed body is
 * buffered in memory — rather than after the whole archive is assembled.
 */
export const EXPORT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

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
 * `{ days, data: AnalyticsRow[], optimizer }` where each `data` row is
 * `{ day, tier, provider, requests, inputTokens, outputTokens,
 *    cacheReadTokens, thinkingTokens, toolUseCount, avgLatencyMs, errors }`.
 * Tier = requested id, with `virtual.<backend>.<profile>.<tier>` collapsed to
 * the tier name; provider = first segment of the canonical served id, or
 * `legacy:<native id>` for bare legacy ids (see IndexDb.analytics).
 *
 * `optimizer` (additive, backward compatible) is the token-optimizer A/B
 * readout over the SAME window: `{ arms: OptimizerArmStats[] }`, one row per
 * arm (`active` / `control`) present — `{ arms: [] }` on an optimizer-disabled
 * deployment. See IndexDb.optimizerAnalytics.
 */
async function handleLogsAnalytics({ url, logStore }: RouteContext): Promise<Response> {
  const days = parseClampedIntParam(url.searchParams.get("days"), 7, 1, 90);
  const [data, optimizer] = await Promise.all([
    logStore.analytics(days),
    logStore.optimizerAnalytics(days),
  ]);
  return Response.json({ days, data, optimizer });
}

/**
 * Parse a bounded integer query parameter: absent OR EMPTY -> `fallback`,
 * non-finite -> `fallback`, otherwise `floor` clamped to `[min, max]`.
 * Shared by `/api/logs/analytics` (`days` 1..90 default 7) and
 * `/api/logs/metadata` (`days` 1..90 default 7, `limit` 1..5000 default 500,
 * `offset` >= 0 default 0). `Number("")` would be 0, which is why an empty
 * value must mean the documented default rather than the lower bound.
 */
function parseClampedIntParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/**
 * GET /api/logs/metadata?days=7&key=&tier=&limit=500&offset=0 — always-on
 * request-metadata rows (newest first) plus a `byKey` summary grouped by
 * `(caller_key_label, tier)` over the full filtered window (spec §4.2).
 * `days` clamps 1..90 (default 7), `limit` 1..5000 (default 500), `offset`
 * >= 0 (default 0); `key` / `tier` are exact filters (empty = absent).
 * Shape: `{ days, limit, offset, rows, total, byKey }`; an empty or disabled
 * store answers with empty `rows`/`byKey` and `total: 0`.
 */
async function handleLogsMetadata({ url, logStore }: RouteContext): Promise<Response> {
  const days = parseClampedIntParam(url.searchParams.get("days"), 7, 1, 90);
  const limit = parseClampedIntParam(url.searchParams.get("limit"), 500, 1, 5000);
  const offset = parseClampedIntParam(
    url.searchParams.get("offset"),
    0,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const rawKey = url.searchParams.get("key");
  const rawTier = url.searchParams.get("tier");
  const filters: RequestMetadataFilters = {
    ...(rawKey !== null && rawKey !== "" ? { keyLabel: rawKey } : {}),
    ...(rawTier !== null && rawTier !== "" ? { tier: rawTier } : {}),
  };
  const [list, byKey] = await Promise.all([
    logStore.listRequestMetadata({ days, ...filters, limit, offset }),
    logStore.summarizeRequestMetadata(days, filters),
  ]);
  return Response.json({ days, limit, offset, rows: list.rows, total: list.total, byKey });
}

/**
 * GET /metrics — Prometheus text exposition of the in-memory counters
 * (requests/tokens/thinking/latency/TTFB/failover/cooldown gauge). No secrets
 * or prompt content; labels are provider × served-model × status × key_label ×
 * tier (bounded cardinality, overflow collapsed to other/other).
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
  // segment matches the writer's raw-id allow-list `[A-Za-z0-9._-]` (dots are
  // legitimate in a session id), with the degenerate `.`/`..` segments rejected
  // so a traversal-shaped id can never be addressed. The turn segment is the
  // turn's integer `seq`.
  const rawSession = params[0];
  if (
    rawSession === undefined ||
    rawSession === "." ||
    rawSession === ".." ||
    !/^[a-zA-Z0-9._-]+$/.test(rawSession)
  ) {
    return Response.json({ error: "not found" }, { status: 404 });
  }
  const sessionId = rawSession;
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
    // A many-version library is still a large ZIP — yield to the macrotask
    // queue so the export never starves concurrent inference streams.
    if (entries.length % EXPORT_YIELD_INTERVAL === 0) await yieldToEventLoop();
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
  const cutoffIso = cutoff === null ? null : new Date(cutoff).toISOString();
  const sessions = await logStore.listSessions();
  const entries: { name: string; content: string }[] = [];
  let totalBytes = 0;
  for (const session of sessions) {
    // Sanitize the session id BEFORE it enters an archive path: it is a raw
    // client-supplied header value, and an unsanitized `../` in the entry name
    // would let a non-sanitizing unzip write outside the extraction directory.
    const segment = safeExportSessionSegment(session.id);
    // Range filtering is pushed into SQL (listTurnsSince) so a today/1h export
    // never scans a session's full history and decompresses every old body.
    const turns =
      cutoffIso === null
        ? await logStore.listTurns(session.id)
        : await logStore.listTurnsSince(session.id, cutoffIso);
    for (const turn of turns) {
      const body = await logStore.getTurnBody(session.id, turn.seq);
      const content =
        body === null
          ? JSON.stringify({ ...turn, bodyUnavailable: true }, null, 2)
          : JSON.stringify(body, null, 2);
      // Cumulative cap enforced WHILE collecting (before buildZip materializes
      // the archive) so a runaway export is rejected before every decompressed
      // body is buffered in memory.
      totalBytes += new TextEncoder().encode(content).byteLength;
      if (totalBytes > EXPORT_MAX_TOTAL_BYTES) {
        throw new PayloadTooLargeError(
          `Session export exceeds the ${EXPORT_MAX_TOTAL_BYTES}-byte cap`,
        );
      }
      entries.push({
        name: `sessions/${segment}/${String(turn.seq).padStart(5, "0")}.json`,
        content,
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
  compactionFrontierStore,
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
    compactionFrontierStore,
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
  compactionFrontierStore,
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
    compactionFrontierStore,
  );
}

function handleConfigGet({ config }: RouteContext): Response {
  // Resolved values for display/edit — safe only because this route requires
  // auth (an unauthenticated client is rejected before the handler runs).
  return Response.json(serializeConfig(config, undefined, { resolveSecrets: true }));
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
    // A clone's discovery runs via its base provider: join the base source's
    // status (source per base, design §1.7) so failures surface identically.
    const src = sources.get(p.cloneOf ?? key);
    // Pool summary: LABELS only, never values (this surface is auth-gated but
    // labels suffice for "which key is serving" visibility).
    const poolSummary = (pool: readonly CredentialPoolEntry[]) => ({
      size: pool.length,
      labels: pool.map((e) => e.label ?? "default"),
      primary: pool[0]?.label ?? "default",
    });
    // Multi-region providers: one SourceStatus per region (provider:region),
    // aggregated so a dead region (skipped) is visible next to live siblings.
    const regionStates = p.regions
      ? Object.entries(p.regions).map(([regionKey, r]) => {
          const rsrc = sources.get(`${p.cloneOf ?? key}:${regionKey}`);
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
  // The cooldown store is keyed by the STABLE pool-entry identity
  // (poolEntryIdentities), NOT the raw `label` — an unlabeled entry is
  // `unnamed-#<index>` and a duplicate label gets a `#<n>` suffix there. Using
  // that same identity here is what makes a benched key actually match its
  // cooldown/quota state (and keeps unlabeled/duplicate entries distinct).
  const keyStatus = (provider: string, entry: CredentialPoolEntry, identity: string) => {
    const c = cooled.find((e) => e.provider === provider && e.label === identity);
    // Last-known quota picture (persists after the cooldown expires): the REAL
    // provider-side reset stamp, e.g. z.ai's weekly "limit will reset at" date.
    const q = quotaMarks.find((e) => e.provider === provider && e.label === identity);
    return {
      label: identity,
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
  /** Map a pool to its key-status rows, index-aligned with poolEntryIdentities. */
  const keyPool = (provider: string, pool: readonly CredentialPoolEntry[]) => {
    const identities = poolEntryIdentities(pool);
    return pool.map((entry, i) => keyStatus(provider, entry, identities[i] ?? "unnamed-#1"));
  };
  const providers = Object.entries(config.providers.external).map(([key, p]) => {
    const models = cat.models.filter((m) => m.provider === key);
    // Clones share the base credential scope (cooldown/quota keys) and the
    // base discovery source; their model count still uses the clone id.
    const scope = p.cloneOf ?? key;
    const src = sources.get(scope);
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
    // providers hold a single (possibly unlabeled) pool.
    if (p.regions !== undefined) {
      return {
        ...base,
        regions: Object.entries(p.regions).map(([regionKey, r]) => ({
          region: regionKey,
          state: (sources.get(`${scope}:${regionKey}`)?.state ?? "skipped") as
            | "ok"
            | "error"
            | "skipped"
            | "disabled",
          ...(r.inactiveReason ? { inactiveReason: r.inactiveReason } : {}),
          keys: keyPool(scope, r.credentials ?? []),
        })),
      };
    }
    return { ...base, keys: keyPool(scope, p.credentials) };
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
  // Trust-boundary read: bounded body + object-validating JSON parse (no
  // unbounded req.json(), and malformed JSON is a clean 400, not a 500).
  const raw = parseJsonObject((await readBodyWithLimit(req)).text, "Config body");
  const outcome = await reloadRuntime(raw);
  // An ephemeral inbound deployment rotates its key on every reload (the old
  // literal is stripped by validation) — surface the new one or the operator
  // cannot authenticate until a restart. A STRUCTURED field carries it for the
  // Web UI (PR #21); the `message` string is kept for compatibility.
  return Response.json({
    ok: true,
    message:
      outcome?.ephemeralInboundKey !== undefined
        ? `Config saved and hot-reloaded. PROXY_INBOUND_KEY is unset — new ephemeral inbound key: ${outcome.ephemeralInboundKey}`
        : "Config saved and hot-reloaded.",
    ...(outcome?.ephemeralInboundKey !== undefined
      ? { ephemeralInboundKey: outcome.ephemeralInboundKey }
      : {}),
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

/** Which listener surface a handler serves (design §1.5, R23). */
export type Surface = "inference" | "admin";

/**
 * Inference listener routes (PORT, default 8787): the Anthropic Messages API,
 * count_tokens, the key-gated model/tier listings, and the public health probe.
 * Everything else 404s on this listener. Management routes are never reachable
 * here (and inference keys never authorize them).
 */
export const INFERENCE_ROUTES: Route[] = [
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
  // Health/version JSON (R26); HEAD above stays the cheap 204 probe.
  {
    method: "GET",
    name: "hello",
    match: exact("/api/hello"),
    requiresAuth: false,
    handler: () => Response.json({ status: "ok", version: VERSION, commit: commitSha() }),
  },
  // Model listing — inference-key gated (no longer public on any listener).
  {
    method: "GET",
    name: "models",
    match: exact("/v1/models"),
    requiresAuth: true,
    handler: handleModelsList,
  },
  // Tier routing view — inference-key gated (R3 drift checks).
  {
    method: "GET",
    name: "tiers",
    match: exact("/v1/tiers"),
    requiresAuth: true,
    handler: handleTiersList,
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
];

/**
 * Admin listener routes (ADMIN_PORT, default 8788): the entire management /
 * observability surface. Every authenticated route accepts `config.admin.keys`
 * ONLY; without an `admin` block no admin listener starts and this whole
 * surface 404s (the public health probe aside).
 */
export const ADMIN_ROUTES: Route[] = [
  // Connection-warming probe (also present on the admin listener).
  {
    method: "HEAD",
    name: "hello",
    match: exact("/api/hello"),
    requiresAuth: false,
    handler: ({ config }) => {
      warmUpstreamConnections(config);
      return new Response(null, { status: 204 });
    },
  },
  // Health/version JSON (R26); HEAD above stays the cheap 204 probe.
  {
    method: "GET",
    name: "hello",
    match: exact("/api/hello"),
    requiresAuth: false,
    handler: () => Response.json({ status: "ok", version: VERSION, commit: commitSha() }),
  },
  // Management HTML shells — public markup, no embedded secret (admin-key gated
  // APIs are called same-origin from the browser session).
  {
    method: "GET",
    name: "registry",
    match: exact("/", "/status"),
    requiresAuth: false,
    handler: handleRegistryPage,
  },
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
  {
    method: "GET",
    name: "providers-page",
    match: exact("/providers"),
    requiresAuth: false,
    handler: ({ config }) =>
      new Response(renderProvidersPageHtml(config.chatPage.enabled), { headers: htmlHeaders }),
  },
  // Registry snapshot + metrics — admin-key gated (no longer public).
  {
    method: "GET",
    name: "status.json",
    match: exact("/status.json"),
    requiresAuth: true,
    handler: handleRegistryJson,
  },
  {
    method: "GET",
    name: "metrics",
    match: exact("/metrics"),
    requiresAuth: true,
    handler: handleMetrics,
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
    name: "logs-metadata",
    match: exact("/api/logs/metadata"),
    requiresAuth: true,
    handler: handleLogsMetadata,
  },
  {
    method: "GET",
    name: "logs-session-detail",
    match: prefix("/api/logs/sessions/"),
    requiresAuth: true,
    handler: handleLogsSessionDetail,
  },
  // Config management API — gated (admin key only).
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
  // Chat test API — gated by the ADMIN key (dispatcher also enforces
  // config.chatPage.enabled). CSRF-gated like config-save: it runs real
  // server-side-credentialed inference, so a same-origin-ish page must not be
  // able to drive it.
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
 * @param surface     which listener surface this handler serves ("inference"
 *                    routes on PORT, "admin" management routes on ADMIN_PORT)
 */
export function createFetchHandler(
  getRuntime: () => Runtime,
  reloadRuntime: (rawConfig: unknown) => Promise<ReloadOutcome | undefined>,
  surface: Surface,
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
      const isAdmin = surface === "admin";
      // Without an admin block no admin listener starts; every admin route
      // 404s (the public health probe is the one exception, matching the
      // inference listener's always-public /api/hello).
      const adminDisabled = isAdmin && runtime.config.admin === undefined;
      // The chat page is opt-in; register its shell route only when enabled so
      // a disabled deployment returns 404 (the /api/chat dispatcher likewise
      // enforces the flag). Kept out of the static table to avoid a stale flag.
      // It lives on the admin surface only.
      const chatPageRoute: Route | undefined =
        isAdmin && runtime.config.chatPage.enabled
          ? {
              method: "GET",
              name: "chat-page",
              match: exact("/chat"),
              requiresAuth: false,
              handler: () => new Response(renderChatPageHtml(), { headers: htmlHeaders }),
            }
          : undefined;
      const routes = isAdmin ? ADMIN_ROUTES : INFERENCE_ROUTES;

      let matched: { route: Route; params: string[] } | undefined;
      for (const route of chatPageRoute ? [...routes, chatPageRoute] : routes) {
        if (route.method !== method) continue;
        const params = route.match(pathname);
        if (params !== null) {
          matched = { route, params };
          break;
        }
      }
      if (matched !== undefined && adminDisabled && matched.route.name !== "hello") {
        matched = undefined;
      }

      let res: Response;
      // Per-request serving context (see logging/request-context.ts): opened
      // around handler execution; the engine records the REAL model + serving
      // key into it and the completion log below reads them back.
      let serving: RequestServingInfo | undefined;
      let failureRecorded = false;
      if (!matched) {
        res = notFound();
      } else {
        let callerKeyLabel: string | undefined;
        try {
          if (matched.route.requiresAuth) {
            // The two listeners never share credentials: admin routes accept
            // config.admin.keys only, inference routes config.inboundAuth.keys.
            callerKeyLabel = isAdmin
              ? authenticateManagement(req, runtime.config).label
              : authenticateInbound(req.headers, runtime.config.inboundAuth.keys).label;
          }
          if (matched.route.requiresCsrf) {
            assertCsrf(req, url);
          }
        } catch (err) {
          // Pre-dispatch auth/CSRF rejection on an inference route: count the
          // request in metrics exactly once (single metrics owner) WITHOUT
          // persisting a metadata row (no authenticated caller label exists).
          if (matched.route.name === "messages" || matched.route.name === "chat") {
            const rendered = errorResponse(err, { requestId, method, path: pathname });
            recordFailedMetadata(
              undefined,
              failedMetadataInput(undefined, requestId, new Date(startedAt).toISOString()),
              rendered.status,
              null,
              Date.now() - startedAt,
            );
            return rendered;
          }
          throw err;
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
          compactionFrontierStore: runtime.compactionFrontierStore,
          reloadRuntime,
          params: matched.params,
        };
        const handle = matched.route.handler;
        const sessionHeader = req.headers.get("x-claude-code-session-id")?.trim();
        serving = {
          requestId,
          ...(callerKeyLabel !== undefined ? { callerKeyLabel } : {}),
          ...(sessionHeader ? { sessionId: sessionHeader } : {}),
        };
        // Errors are rendered INSIDE the request-context scope so errorResponse
        // can attribute them (requested model + attempted key), same as the
        // completion line. Failed inference turns are recorded as minimal
        // failure rows (with a mapped error_class) so /api/logs/analytics
        // `errors` is non-zero in production; the dispatch-error path is the
        // single metrics owner for failure requests.
        res = await requestContext.run(serving, () =>
          Promise.resolve(handle(ctx)).catch((err: unknown) => {
            const isInference = matched.route.name === "messages" || matched.route.name === "chat";
            if (isInference) {
              recordFailedTurn(
                runtime.logStore,
                req,
                serving,
                err,
                new Date(startedAt).toISOString(),
              );
            }
            noteUpstreamError(runtime.logStore, err, serving, requestId, pathname);
            const rendered = errorResponse(err, { requestId, method, path: pathname });
            if (isInference) {
              // Auth failures happen inside the messages dispatcher (the
              // route itself is unauthenticated so the dispatcher owns it):
              // count the request in metrics once but do NOT persist a
              // metadata row — no authenticated caller label exists.
              const persistStore = err instanceof UnauthorizedError ? undefined : runtime.logStore;
              recordFailedMetadata(
                persistStore,
                failedMetadataInput(serving, requestId, new Date(startedAt).toISOString()),
                rendered.status,
                mapErrorClass(err),
                Date.now() - startedAt,
              );
              failureRecorded = true;
            }
            return rendered;
          }),
        );
      }

      const isApi = pathname.startsWith("/v1/") || pathname.startsWith("/api/");
      const routeName = matched?.route.name;
      if ((routeName === "messages" || routeName === "chat") && !res.ok && !failureRecorded) {
        // A non-thrown error Response (e.g. chat disabled 404) is still one
        // failed inference request: record it once.
        recordFailedMetadata(
          runtime.logStore,
          failedMetadataInput(serving, requestId, new Date(startedAt).toISOString()),
          res.status,
          null,
          Date.now() - startedAt,
        );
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
        ...(serving?.ttfbMs !== undefined ? { ttfbMs: serving.ttfbMs } : {}),
        ...(serving?.provider !== undefined && serving.keyLabel !== undefined
          ? { key: servingKeyToken(serving.provider, serving.keyLabel) }
          : {}),
        ...(serving?.attempts !== undefined && serving.attempts > 1
          ? { attempts: serving.attempts }
          : {}),
        // Caller key attribution (label only, never the key value).
        ...(serving?.callerKeyLabel !== undefined ? { keyLabel: serving.callerKeyLabel } : {}),
      });
      return res;
    } catch (err) {
      return errorResponse(err, { requestId, method, path: pathname });
    }
  };
}

/** True when two logging configs are storage-identical (nothing to rebuild). */
export function loggingConfigEqual(a: LoggingConfig, b: LoggingConfig): boolean {
  return (
    a.enabled === b.enabled &&
    a.dir === b.dir &&
    a.systemDir === b.systemDir &&
    a.sessionDir === b.sessionDir &&
    a.captureTimeoutMs === b.captureTimeoutMs &&
    a.retentionDays === b.retentionDays &&
    a.maxTurnBytes === b.maxTurnBytes &&
    a.inFlightBudgetBytes === b.inFlightBudgetBytes &&
    a.indexFlushMs === b.indexFlushMs &&
    a.zstdLevel === b.zstdLevel &&
    a.compression.enabled === b.compression.enabled &&
    a.capture.systemPrompts === b.capture.systemPrompts &&
    a.capture.chatTurns === b.capture.chatTurns &&
    a.capture.upstreamErrors === b.capture.upstreamErrors
  );
}

/** Result of {@link performConfigReload}: the next runtime + save outcome. */
export interface ConfigReloadResult {
  readonly runtime: Runtime;
  readonly outcome: ReloadOutcome | undefined;
}

/**
 * Build + validate + persist the next runtime (hot-reload core, extracted from
 * main() so its lifecycle ordering is unit-testable without Bun.serve).
 *
 * Lifecycle rules (the Wave-2 fix):
 *   - Logging config UNCHANGED: the existing LogStore is REUSED (never stop it —
 *     it becomes the new runtime's store), so no second writer races the running
 *     one on the same index.db/spool.
 *   - Logging config CHANGED: the old store's writer is awaited-closed BEFORE the
 *     new one opens; on a save failure the NEW store is also closed (no leak).
 *   - On a save failure the new catalog manager is stopped either way, and the
 *     caller rethrows so the running runtime stays referenced.
 */
export async function performConfigReload(input: {
  readonly current: Runtime;
  readonly rawConfig: unknown;
  readonly save: (next: ProxyConfig) => Promise<void>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<ConfigReloadResult> {
  const { current, rawConfig, save, env = {} } = input;
  const next = preserveSecretRefsFrom(current.config, validateConfig(rawConfig));
  // Listener topology (server/admin host, port, TLS paths) is read at startup
  // only; a reload that changes it saves the config but leaves the running
  // listeners untouched, so warn the operator that a restart is required.
  const topologyChanged =
    listenerTopologyKey(current.config, env) !== listenerTopologyKey(next, env);
  const loggingUnchanged = loggingConfigEqual(current.config.logging, next.logging);
  let newRuntime: Runtime;
  if (loggingUnchanged) {
    newRuntime = await buildRuntime(next, current.cooldownStore, current.sessionAffinityStore, {
      reuseLogStore: current.logStore,
      existingCompactionFrontierStore: current.compactionFrontierStore,
    });
  } else {
    // Await the old writer's flush/close BEFORE the new store opens (both may
    // target the same index.db/spool). In-flight captures that already enqueued
    // are flushed; anything not yet enqueued drops cleanly (documented).
    await current.logStore.close();
    newRuntime = await buildRuntime(next, current.cooldownStore, current.sessionAffinityStore, {
      existingCompactionFrontierStore: current.compactionFrontierStore,
    });
  }
  try {
    await save(next);
  } catch (err) {
    newRuntime.catalogManager.stop();
    if (!loggingUnchanged) await newRuntime.logStore.close();
    throw err;
  }
  current.catalogManager.stop();
  if (topologyChanged) {
    logger.warn("restart required for listener changes");
  }
  // When the store was REUSED it is now owned by the new runtime (never stop);
  // when REPLACED it was already closed above.
  return {
    runtime: newRuntime,
    outcome: next.inboundAuth.ephemeralKey
      ? { ephemeralInboundKey: ephemeralInboundKeyValue(next) }
      : undefined,
  };
}

/** A Bun-style server surface with just the stop() method shutdown needs. */
export interface StoppableServer {
  stop(closeActiveConnections?: boolean): void | Promise<void>;
}

/**
 * Graceful shutdown: stop accepting new connections, then flush/close the log
 * store with a bounded wait (the writer could be stuck on a hung worker). After
 * the bound elapses the process may exit even if close() has not resolved.
 */
export async function shutdownGracefully(
  servers: StoppableServer | readonly StoppableServer[],
  logStore: LogStore,
  timeoutMs = 5000,
): Promise<void> {
  const list: readonly StoppableServer[] = Array.isArray(servers)
    ? (servers as readonly StoppableServer[])
    : [servers as StoppableServer];
  await Promise.all(list.map((server) => server.stop(true)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([logStore.close(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Minimal EventEmitter surface the shutdown installer needs (injectable in tests). */
export interface SignalEmitter {
  on(event: string, cb: () => void): unknown;
  off?(event: string, cb: () => void): unknown;
}

/** Options for {@link installShutdownHandlers} (all injectable for tests). */
export interface ShutdownOptions {
  readonly server: StoppableServer;
  /** Optional dual-mode HTTPS inference listener stopped in the same shutdown. */
  readonly inferenceTlsServer?: StoppableServer;
  /** Optional second listener (the admin listener) stopped in the same shutdown. */
  readonly adminServer?: StoppableServer;
  readonly logStore: LogStore;
  /** Final exit, called after the bounded shutdown completes (injected in tests). */
  readonly exit: (code: number) => never;
  readonly timeoutMs?: number;
}

/**
 * Install SIGINT/SIGTERM handlers with a once-guard (a second signal never
 * starts a second shutdown). Returns an uninstall function so tests never leak
 * process handlers. All side effects (server, store, exit) are injected so the
 * handler body is unit-testable without binding a port or exiting the process.
 */
export function installShutdownHandlers(
  opts: ShutdownOptions,
  processLike: SignalEmitter = process,
): () => void {
  let fired = false;
  const handler = (): void => {
    if (fired) return;
    fired = true;
    const servers: StoppableServer[] = [opts.server];
    if (opts.inferenceTlsServer !== undefined) servers.push(opts.inferenceTlsServer);
    if (opts.adminServer !== undefined) servers.push(opts.adminServer);
    void shutdownGracefully(servers, opts.logStore, opts.timeoutMs).then(() => opts.exit(0));
  };
  processLike.on("SIGINT", handler);
  processLike.on("SIGTERM", handler);
  return () => {
    if (typeof processLike.off === "function") {
      processLike.off("SIGINT", handler);
      processLike.off("SIGTERM", handler);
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
    const key = ephemeralInboundKeyValue(initialConfig);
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
   * leaked CatalogManager timer). The runtime-swap lifecycle (LogStore reuse /
   * close ordering, save-failure cleanup) lives in {@link performConfigReload}
   * so it is unit-testable; this closure only serializes + swaps the reference.
   */
  function reloadRuntime(rawConfig: unknown): Promise<ReloadOutcome | undefined> {
    return serializeReload(async (): Promise<ReloadOutcome | undefined> => {
      const result = await performConfigReload({
        current: runtime,
        rawConfig,
        save: saveConfig.bind(null, CONFIG_PATH),
        env: Bun.env,
      });
      runtime = result.runtime; // atomic single-reference swap
      console.log(
        `Config hot-reloaded: ${runtime.catalogManager.current().models.length} models across ${runtime.config.regions.map((r) => r.awsRegion).join(", ")}.`,
      );
      if (result.outcome?.ephemeralInboundKey !== undefined) {
        console.warn(
          `Inbound key is EPHEMERAL (PROXY_INBOUND_KEY unset): new key ${result.outcome.ephemeralInboundKey} — previous ephemeral key is no longer accepted.`,
        );
      }
      return result.outcome;
    });
  }

  const inferenceHandler = createFetchHandler(() => runtime, reloadRuntime, "inference");
  const adminHandler = createFetchHandler(() => runtime, reloadRuntime, "admin");
  const {
    inference: server,
    inferenceTls: inferenceTlsServer,
    admin: adminServer,
  } = startListeners({
    config: initialConfig,
    inferenceHandler,
    adminHandler,
    env: Bun.env,
  });

  // Graceful shutdown: stop accepting on ALL listeners (plain inference,
  // optional HTTPS inference, admin) + flush/close the log store (bounded)
  // before exiting, so queued turn metadata and body files are not dropped.
  installShutdownHandlers({
    server,
    ...(inferenceTlsServer !== undefined ? { inferenceTlsServer } : {}),
    ...(adminServer !== undefined ? { adminServer } : {}),
    logStore: runtime.logStore,
    exit: process.exit,
  });

  const dualInference =
    initialConfig.server.tls !== undefined && initialConfig.server.tlsPort !== undefined;
  const inferenceScheme =
    initialConfig.server.tls !== undefined && !dualInference ? "https" : "http";
  console.log(
    `claude-code-provider-proxy listening on ${inferenceScheme}://${server.hostname}:${server.port}`,
  );
  if (inferenceTlsServer !== undefined) {
    console.log(
      `Inference TLS listener listening on https://${inferenceTlsServer.hostname}:${inferenceTlsServer.port}`,
    );
  }
  if (adminServer !== undefined) {
    const adminTls = initialConfig.admin?.tls ?? initialConfig.server.tls;
    const adminScheme = adminTls !== undefined ? "https" : "http";
    console.log(
      `Admin listener listening on ${adminScheme}://${adminServer.hostname}:${adminServer.port}`,
    );
  }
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
