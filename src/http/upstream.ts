/**
 * Outbound HTTP helpers (DESIGN §9, §8.2).
 *
 * Centralizes calling upstream providers: injects the outbound Bedrock bearer
 * credential and forwards the Anthropic protocol headers the upstream needs.
 */
import { UpstreamError, UpstreamTimeoutError, UpstreamUnreachableError } from "../errors.ts";
import { errorMessage, logger } from "../logging/logger.ts";

const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

/** Minimal header reader (decoupled from DOM/undici/Bun Headers types). */
export interface HeaderReader {
  get(name: string): string | null;
}

/**
 * Build outbound headers for the native Anthropic passthrough route (Path P).
 *
 * Used for `bedrock.mantle.*` Claude models via Mantle's `/anthropic/v1/messages`
 * (`x-api-key`) and for external native-Anthropic providers (DeepSeek/Alibaba use
 * `x-api-key`; z.ai uses `bearer`). Forwards `anthropic-version` (default
 * 2023-06-01).
 *
 * `anthropic-beta` is deliberately NOT forwarded. It is a Claude Code ↔
 * Anthropic-public-API contract; none of the Path P targets are the Anthropic
 * public API. Bedrock's native `/anthropic/v1/messages` route strictly
 * validates beta flags and rejects unknown ones with `400 invalid beta flag`
 * (Claude Code sends 20+ that Bedrock does not recognise), and the external
 * Anthropic-compatible providers (z.ai/DeepSeek/Alibaba/Moonshot) implement
 * their own subsets rather than Anthropic's beta set. All the features these
 * flags gate (thinking, tool use, vision, prompt caching) are enabled
 * server-side on the passthrough path without the header, so dropping it is
 * both necessary (to stop the 400s) and lossless. A blocklist/allowlist of
 * flag names would drift as Claude Code and providers change; unconditional
 * drop keeps this free of a hardcoded, maintained flag catalog.
 *
 * @param authStyle "x-api-key" (default) or "bearer" (Authorization: Bearer).
 */
export function buildAnthropicHeaders(
  inbound: HeaderReader,
  bearerToken: string,
  authStyle: "x-api-key" | "bearer" = "x-api-key",
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": inbound.get("anthropic-version") ?? DEFAULT_ANTHROPIC_VERSION,
  };
  if (authStyle === "bearer") {
    headers.authorization = `Bearer ${bearerToken}`;
  } else {
    headers["x-api-key"] = bearerToken;
  }
  return headers;
}

/**
 * Build outbound headers for the Converse route (Path C).
 *
 * The Converse route REQUIRES `Authorization: Bearer <token>` and rejects
 * `x-api-key` with 403 (live-verified, DESIGN §5.5).
 */
export function buildConverseHeaders(bearerToken: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${bearerToken}`,
  };
}

/**
 * Build outbound headers for the Mantle OpenAI route (Path M).
 * Accepts either header style; we use `Authorization: Bearer` (DESIGN §5.5).
 */
export function buildOpenAIHeaders(bearerToken: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${bearerToken}`,
  };
}

/** Transient failures worth a brief retry (network hiccups, throttling, 5xx). */
function isTransientStatus(status: number): boolean {
  return TRANSIENT_STATUS_CODES.has(status);
}

/** Retry/timeout policy constants (named rather than inline magic numbers). */
const TRANSIENT_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
/**
 * Exponential-backoff with full jitter (PC4). The ceiling doubles per attempt
 * (base, 2·base, 4·base, …) capped at {@link RETRY_BACKOFF_CAP_MS}, then a
 * uniform random in [0, ceiling) is taken ("full jitter", AWS Architecture
 * Blog) — this decorrelates concurrent retriers far better than fixed/linear
 * backoff. Always subordinate to a server `Retry-After` (PC3), which wins.
 */
const RETRY_BACKOFF_BASE_MS = 150;
const RETRY_BACKOFF_CAP_MS = 10_000;
/**
 * Upper bound (ms) on how long we will honor an upstream `Retry-After` before a
 * transient-status retry (PC3). A server can legitimately ask us to wait, but an
 * unbounded (or hostile) value must not hang the request/retry loop, so we cap
 * it. If `Retry-After` exceeds the cap we still wait the cap, not the full value.
 */
const MAX_RETRY_AFTER_MS = 30_000;
/**
 * Time-to-headers timeout (PC1): bounds connect + first byte, i.e. how long we
 * wait for the upstream to RESOLVE the fetch (return response headers). It is
 * cleared the instant the response resolves, so it never limits the lifetime of
 * an actively-streaming body — a long but healthy stream is not killed. Idle
 * gaps WITHIN a stream are bounded separately by {@link readWithIdleTimeout}.
 */
const DEFAULT_TIME_TO_HEADERS_MS = 120_000;
/**
 * Abort-reason message for the time-to-headers timeout (PC1). Exported so the
 * transport classifier (`classifyTransportFailure`) and tests share the exact
 * wording.
 */
export const UPSTREAM_HEADER_TIMEOUT_MESSAGE = "Upstream timed out waiting for response headers";

/** Build the header-timeout abort error (named TimeoutError for classification). */
function headerTimeoutError(cause?: unknown): Error {
  const err =
    cause === undefined
      ? new Error(UPSTREAM_HEADER_TIMEOUT_MESSAGE)
      : new Error(UPSTREAM_HEADER_TIMEOUT_MESSAGE, { cause });
  err.name = "TimeoutError";
  return err;
}
/**
 * Per-chunk idle-read timeout (PC1): the maximum gap allowed BETWEEN streamed
 * chunks. Resets on every chunk, so it protects against a hung/stalled upstream
 * mid-stream without capping total stream duration. Generous enough to cover a
 * slow model's inter-token latency + a long tool "thinking" pause.
 */
export const DEFAULT_STREAM_IDLE_MS = 60_000;

/** Options for {@link postJson}. */
export interface PostJsonOptions {
  maxRetries?: number;
  /**
   * Time-to-headers timeout in ms (PC1). Bounds waiting for the upstream to
   * return response headers; does NOT bound a streaming body's lifetime.
   */
  timeoutMs?: number;
  /** Inbound request signal — aborting the client request aborts the upstream. */
  signal?: AbortSignal;
  /**
   * Whether to retry on a transient upstream *status* (429/5xx) by replaying the
   * request body (PC2). Default `true` for non-streaming requests. Streaming
   * callers MUST pass `false`: a transient status means the upstream already
   * received (and may have partially processed) the request, so replaying the
   * body risks a duplicated/double-billed generation.
   */
  retryTransientStatus?: boolean;
  /**
   * Whether to retry a request whose fetch threw before any response headers
   * arrived (connection reset / pre-header timeout). Defaults to the value of
   * {@link retryTransientStatus}: callers that disabled status replay for a
   * non-idempotent message body (`passthrough`/`converse`/`mantle`) therefore
   * also never replay that body on a pre-header connection error or timeout —
   * the upstream may have received and billed the generation even though no
   * headers came back. `count_tokens` leaves the default `true` and may retry.
   * Set explicitly to `true` only for idempotent/non-billed requests.
   */
  retryConnectionErrors?: boolean;
  /**
   * Whether a 429 is retried in place (default `true`). Message-path callers
   * pass `false` so 429s are owned by the failover engine instead: a 429 is the
   * upstream's DECISION about this credential/account (quota, rate shaping —
   * z.ai 1302/1308/1310/1313), not a transport hiccup, and re-sending the same
   * body on the same key just hammers the rate limiter (up to 3 fetches per key
   * × every pool key when the limit is account-scoped). The engine advances to
   * the next key/candidate and starts the cooldown — strictly more available
   * than sleeping on a throttled account. 5xx retries are unaffected.
   */
  retryRateLimit?: boolean;
}

/**
 * POST a JSON body to an upstream URL with the given headers.
 *
 * Each attempt is bounded by a timeout (AbortController) so a stalled upstream
 * cannot hang the request/retry loop indefinitely or leak the socket; an
 * optional inbound `signal` propagates client disconnects to the upstream fetch.
 * Retries a small number of times on transient network errors and transient
 * upstream statuses (429/5xx) with jittered linear backoff. Non-transient
 * responses (including 4xx other than 429) are returned immediately for the
 * caller to handle and relay unmodified. A 3xx redirect is REFUSED (see
 * {@link UpstreamRedirectError}) rather than followed.
 */
export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  options: PostJsonOptions = {},
): Promise<Response> {
  const maxRetries = options.maxRetries ?? 2;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIME_TO_HEADERS_MS;
  const retryTransientStatus = options.retryTransientStatus ?? true;
  const retryConnectionErrors = options.retryConnectionErrors ?? retryTransientStatus;
  const retryRateLimit = options.retryRateLimit ?? true;
  let lastError: unknown;
  let attemptsMade = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // If the client already went away, stop before spending another attempt.
    if (options.signal?.aborted) {
      throw abortReason(options.signal);
    }
    attemptsMade++;
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    // PC1: this timer bounds only time-to-headers. We clear it the moment fetch
    // resolves (headers arrived), so a long streaming body is never aborted by
    // it; inter-chunk idle is bounded separately by readWithIdleTimeout.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(headerTimeoutError());
    }, timeoutMs);
    let handoffListener = false;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
        // A3: never follow a provider-issued redirect. assertSafeExternalOrigin
        // validates only the CONFIGURED origin — never a response header — so a
        // 3xx Location is attacker-chosen and could aim the proxy at a
        // link-local/RFC-1918/cloud-metadata host, whose body would then be
        // relayed to the client as a normal 200 (blind SSRF). "manual" surfaces
        // the 3xx to us; we refuse it below instead of fetching it.
        redirect: "manual",
      });
      // Headers arrived — stop the time-to-headers timer immediately so it can
      // never fire against the streaming body that follows.
      clearTimeout(timer);
      // A3: refuse a redirect rather than following it (see `redirect: "manual"`).
      if (res.status >= 300 && res.status < 400) {
        // Release the refused response body before throwing.
        await res.body?.cancel().catch(() => {});
        throw new UpstreamRedirectError(url, res.status, res.headers.get("location") ?? undefined);
      }
      const rateLimited = res.status === 429 && !retryRateLimit;
      if (
        isTransientStatus(res.status) &&
        !rateLimited &&
        retryTransientStatus &&
        attempt < maxRetries
      ) {
        // PC3: honor a server-provided Retry-After (capped) over our own
        // backoff. Falls back to jittered backoff when the header is absent.
        const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
        const delayMs =
          retryAfterMs !== undefined
            ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS)
            : backoffDelay(attempt);
        logger.warn("upstream transient status, retrying", {
          url,
          status: res.status,
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          retryAfter: retryAfterMs !== undefined,
        });
        // Release the connection without buffering the discarded body.
        await res.body?.cancel().catch(() => {});
        await sleep(delayMs, options.signal);
        continue;
      }
      // Hand the inbound abort listener off to the response body lifecycle so a
      // client disconnect AFTER headers still aborts the upstream body read.
      if (options.signal) {
        handoffListener = true;
        const signal = options.signal;
        const abortListener = onAbort;
        return bindBodyAbortCleanup(res, () => {
          signal.removeEventListener("abort", abortListener);
        });
      }
      return res;
    } catch (err) {
      // A3: a redirect is a terminal security rejection — never retried. Any
      // retry would just re-hit the same redirecting endpoint (and a redirect
      // is not a transport hiccup). Rethrow before the retry bookkeeping.
      if (err instanceof UpstreamRedirectError) throw err;
      // A header timeout is typed even when the runtime discards the abort
      // reason and rejects with a reasonless AbortError.
      lastError = timedOut ? headerTimeoutError(err) : err;
      // A client-driven abort is terminal — don't retry it.
      if (options.signal?.aborted) throw err;
      if (!retryConnectionErrors || attempt >= maxRetries) break;
      logger.warn("upstream request error, retrying", {
        url,
        attempt: attempt + 1,
        maxRetries,
        message: errorMessage(err),
      });
      await sleep(backoffDelay(attempt), options.signal);
    } finally {
      clearTimeout(timer);
      if (!handoffListener) options.signal?.removeEventListener("abort", onAbort);
    }
  }
  throw new UpstreamRequestError(url, attemptsMade, { cause: lastError });
}

/**
 * postJson exhaustion: every attempt failed at the network/connect level
 * (DNS, TLS, refused, timeout-to-headers) — no HTTP status was ever received.
 * The failover engine matches on this type to advance to the next key/model/
 * provider (VIRTUAL_MODELS.md). Only the FINAL surfaced instance is converted
 * into a typed client error via {@link toTransportError} (R15: 504 timeout /
 * 502 unreachable); intermediate ones drive failover unchanged.
 */
export class UpstreamRequestError extends Error {
  readonly url: string;
  readonly attempts: number;
  constructor(url: string, attempts: number, options: { cause?: unknown } = {}) {
    super(`Upstream request failed for ${url} after ${attempts} attempts`, {
      cause: options.cause,
    });
    this.name = "UpstreamRequestError";
    this.url = url;
    this.attempts = attempts;
  }
}

/** Transport failure classification (R15). */
export type TransportFailureKind = "timeout" | "unreachable";

/** True when this link in a cause chain is a timeout abort. */
function isTimeoutCause(err: object): boolean {
  const { name, message } = err as { name?: unknown; message?: unknown };
  if (name === "TimeoutError") return true;
  return typeof message === "string" && message.includes(UPSTREAM_HEADER_TIMEOUT_MESSAGE);
}

/**
 * Classify a transport-level failure (no HTTP response ever arrived) by walking
 * the Error.cause chain: a header-timeout abort (header-timeout message or
 * TimeoutError name) is "timeout"; everything else (DNS, connect, TLS, refused)
 * is "unreachable". Client-disconnect aborts never reach this — they stay on
 * the 499 path.
 */
export function classifyTransportFailure(err: unknown): TransportFailureKind {
  const seen = new Set<object>();
  let current: unknown = err;
  while (typeof current === "object" && current !== null) {
    if (seen.has(current)) break;
    seen.add(current);
    if (isTimeoutCause(current)) return "timeout";
    current = (current as { cause?: unknown }).cause;
  }
  return "unreachable";
}

/** Convert a final UpstreamRequestError into its typed client-facing error. */
export function toTransportError(
  err: UpstreamRequestError,
): UpstreamTimeoutError | UpstreamUnreachableError {
  return classifyTransportFailure(err) === "timeout"
    ? new UpstreamTimeoutError({ cause: err })
    : new UpstreamUnreachableError({ cause: err });
}

/**
 * A 3xx redirect received from an upstream endpoint (A3).
 *
 * Every outbound fetch sets `redirect: "manual"`, so the proxy never follows a
 * Location it did not choose. `assertSafeExternalOrigin` validates only the
 * CONFIGURED origin — never a response header — so without this a provider (or
 * a compromised/misconfigured endpoint) answering 302 could point the proxy at
 * a link-local/RFC-1918/cloud-metadata host (e.g. `http://169.254.169.254/…`)
 * and have that internal body relayed to the client as an ordinary 200: a blind
 * SSRF. The redirect is surfaced as an explicit error instead.
 *
 * Extends {@link UpstreamError} (status 502) so the route/model context rides
 * the standard error log line and the client gets a clean Anthropic
 * `api_error`. It is NOT failover-eligible: 502 is outside the failover status
 * set, and a redirecting endpoint is a config/provider fault, not an
 * auth/quota/transport blip — retrying the tier would just re-hit it.
 */
export class UpstreamRedirectError extends UpstreamError {
  /** The Location header the upstream tried to send us to (when present). */
  readonly location: string | undefined;

  constructor(url: string, status: number, location: string | undefined) {
    super(
      502,
      `Refusing upstream ${status} redirect from ${url}${
        location !== undefined ? ` to ${location}` : ""
      } — redirects are not followed (the target is outside the configured origin)`,
      {
        context: {
          url,
          redirectStatus: status,
          ...(location !== undefined ? { redirectLocation: location } : {}),
        },
      },
    );
    this.location = location;
  }
}

/**
 * Exponential backoff with full jitter (PC4): ceiling = min(base·2^attempt,
 * cap); returns a uniform random in [0, ceiling). Exported for testing the
 * bounds (the value itself is random).
 */
export function backoffDelay(attempt: number): number {
  const ceiling = Math.min(RETRY_BACKOFF_BASE_MS * 2 ** attempt, RETRY_BACKOFF_CAP_MS);
  return Math.random() * ceiling;
}

/** The exponential ceiling for a given attempt (PC4), for test assertions. */
export function backoffCeilingMs(attempt: number): number {
  return Math.min(RETRY_BACKOFF_BASE_MS * 2 ** attempt, RETRY_BACKOFF_CAP_MS);
}

/**
 * Parse an HTTP `Retry-After` header into a delay in ms (PC3), supporting both
 * forms from RFC 9110 §10.2.3: delta-seconds (e.g. `"120"`) and an HTTP-date
 * (e.g. `"Wed, 21 Oct 2026 07:28:00 GMT"`). Returns `undefined` when the header
 * is absent or unparseable. A past date or negative delta clamps to 0. The
 * caller is responsible for capping the returned value.
 *
 * @param value  The raw header value (or null/undefined when absent).
 * @param nowMs  Current epoch ms (injectable for deterministic testing).
 */
export function parseRetryAfter(
  value: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  // delta-seconds: a bare non-negative integer.
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  // HTTP-date form.
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.max(0, dateMs - nowMs);
}

/** Normalize an AbortSignal's reason into a clean Error. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Request aborted by client");
}

/**
 * Sleep `ms` milliseconds, rejecting immediately if `signal` aborts. Used for
 * retry backoff / Retry-After waits so a client disconnect never leaves the
 * request hanging for up to 30s.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Tie the inbound abort listener to the response body lifecycle: cleanup runs
 * when the body completes, errors, or is cancelled. The wrapper is pull-driven
 * (preserves backpressure) and only constructed when an inbound signal exists.
 */
function bindBodyAbortCleanup(res: Response, cleanup: () => void): Response {
  const body = res.body;
  if (!body) {
    cleanup();
    return res;
  }
  const reader = body.getReader();
  const wrapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          cleanup();
          controller.close();
          return;
        }
        if (value) controller.enqueue(value);
      } catch (err) {
        cleanup();
        controller.error(err);
      }
    },
    async cancel(reason) {
      cleanup();
      try {
        await reader.cancel(reason);
      } catch {
        // A failing upstream cancel must not fail the client teardown.
      }
    },
  });
  return new Response(wrapped, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/**
 * Best-effort connection warming (PC5). Bun pools outbound connections with TCP
 * keep-alive by default, so subsequent requests to the same origin reuse a live
 * socket; the only cold cost is the first request's DNS + TCP + TLS. This resolves
 * DNS and establishes the TCP/TLS connection ahead of time via Bun's
 * `fetch.preconnect` (a Bun extension) so the first real message-path request
 * finds a warm socket. It is entirely best-effort: unsupported runtimes, bad
 * URLs, and connection failures are swallowed (a failed warm-up must never
 * affect correctness — the real request will just pay the cold cost).
 *
 * @param origin  An absolute URL whose origin should be pre-connected.
 */
export function preconnectOrigin(
  origin: string,
  preconnectFn: ((url: string) => void) | undefined = (
    fetch as unknown as { preconnect?: (url: string) => void }
  ).preconnect,
): void {
  try {
    if (typeof preconnectFn !== "function") return; // non-Bun runtime — no-op
    // Normalize to the origin (scheme + host + port); preconnect ignores path.
    const u = new URL(origin);
    preconnectFn(u.origin);
  } catch {
    // best-effort only — never throw from a warm-up
  }
}

/**
 * Read the next chunk from a stream reader, bounded by a per-chunk idle timeout
 * (PC1). Resets implicitly on each call, so it caps the gap BETWEEN chunks —
 * protecting against a hung mid-stream upstream — without limiting total stream
 * duration. On idle timeout it cancels the reader and throws, so the caller's
 * existing catch path fails the stream cleanly.
 *
 * @param reader  The stream reader to read from.
 * @param idleMs  Max ms to wait for the next chunk (default DEFAULT_STREAM_IDLE_MS).
 */
/** The result shape of a stream reader's `read()` (avoids a DOM-lib dependency). */
export type StreamReadResult<T> = { done: false; value: T } | { done: true; value?: T | undefined };

export async function readWithIdleTimeout<T>(
  reader: {
    read(): Promise<StreamReadResult<T | undefined>>;
    cancel(reason?: unknown): Promise<void>;
  },
  idleMs: number = DEFAULT_STREAM_IDLE_MS,
): Promise<StreamReadResult<T | undefined>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Upstream stream idle for more than ${idleMs}ms`);
      // Reject BEFORE cancelling. A real ReadableStreamDefaultReader settles a
      // pending read() with { done: true } the moment cancel() is called, so
      // cancelling first would let that clean-completion win the Promise.race —
      // a stalled upstream would be reported as a normal end-of-stream instead
      // of the error the caller's catch path needs. Settling `idle` first makes
      // the timeout the winner, then cancel releases the upstream.
      reject(err);
      void reader.cancel(err).catch(() => {});
    }, idleMs);
  });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
