/**
 * Always-on request metadata observer + single metrics owner (R10, R17, R20).
 *
 * `observeInferenceResponse` wraps every successful `/v1/messages` and
 * `/api/chat` response in ONE pull-driven tee:
 *   - the client receives the exact upstream bytes/status/headers, pulled on
 *     demand (no eager buffering, backpressure preserved);
 *   - the observer records `ttfbMs` when the first body chunk is forwarded to
 *     the client;
 *   - it accumulates ONLY usage counters (input/output/cache-read/
 *     cache-creation/thinking tokens) and stop_reason — never content — via the
 *     shared Anthropic SSE/JSON extraction helpers in `capture.ts`;
 *   - at stream end (or cancel/client disconnect) it records the request/token/
 *     latency/TTFB metrics ONCE (success path = single metrics owner) and
 *     enqueues one `request_metadata` row when `logging.enabled` is true
 *     (independent of `logging.capture.*`). Observation itself always runs.
 *
 * When chat-turn capture is enabled the SAME tee feeds the turn accumulator
 * (`recordCapturedStreamTurn` / `recordCapturedJsonTurn`) — there is never a
 * second tee, and turn capture records no metrics of its own.
 *
 * `recordFailedMetadata` is the dispatch-error counterpart: it records the
 * request/latency/failover metrics once and enqueues a failure metadata row
 * (status/error class, null usage/TTFB) when persistence is enabled.
 */

import { parseCanonicalId } from "../model/canonical-id.ts";
import { VIRTUAL_PROVIDER } from "../router.ts";
import {
  type AnthropicMessageBody,
  AnthropicStreamAccumulator,
  type CaptureContext,
  captureBudgetFor,
  type ExtractedUsage,
  extractUsage,
  recordCapturedJsonTurn,
  recordCapturedStreamTurn,
  resolveCapturePromptSurface,
  StreamUsageAccumulator,
} from "./capture.ts";
import type { LogStore } from "./log-store.ts";
import type { ErrorClass, PromptSurface, RequestMetadataRecord } from "./log-types.ts";
import { errorMessage, logger } from "./logger.ts";
import { metricsRegistry } from "./metrics.ts";
import { currentRequestContext, type RequestServingInfo } from "./request-context.ts";

/** Everything the observer needs to emit one metadata row + metrics once. */
export interface RequestMetadataInput {
  readonly requestId: string;
  /** ISO timestamp of request receipt (base for TTFB/latency when no startMs). */
  readonly requestedAt: string;
  readonly sessionId?: string | undefined;
  readonly callerKeyLabel: string;
  /** Canonical requested model id (may be a virtual tier id). */
  readonly modelRequested: string;
  /** Canonical id of the candidate that actually served. */
  readonly modelServed?: string | undefined;
  readonly provider?: string | undefined;
  readonly backend?: string | undefined;
  readonly translationPath?: string | undefined;
  /** Virtual tier name when the request targeted a virtual tier. */
  readonly tier?: string | undefined;
  readonly streamed: boolean;
  /** Guard estimate handed to the context-window guard (runInference outcome). */
  readonly estimatedInputTokens?: number | undefined;
  /** Exact count_tokens result when the near-limit exact count ran. */
  readonly exactInputTokens?: number | undefined;
  /** Client-sent effort only (`output_config.effort` / `ccpp_reasoning_effort`). */
  readonly requestedEffort?: string | undefined;
  /** Effort actually emitted after precedence/mapping (null when none). */
  readonly effectiveEffort?: string | undefined;
  readonly servingKeyLabel?: string | undefined;
  readonly failoverAttempts: number;
  /**
   * Turn-capture context. When present and chat-turn capture is enabled the
   * same observer tee feeds the turn record (no second tee).
   */
  readonly capture?: CaptureContext | undefined;
}

interface UsageResult {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly thinkingTokens: number | null;
}

const EMPTY_USAGE: UsageResult = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheCreationTokens: null,
  thinkingTokens: null,
};

interface UsageState {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly thinkingTokens: number | null;
}

function usageFromState(state: UsageState): UsageResult {
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    cacheReadTokens: state.cacheReadTokens,
    cacheCreationTokens: state.cacheCreationTokens,
    thinkingTokens: state.thinkingTokens,
  };
}

function usageFromExtracted(extracted: ExtractedUsage): UsageResult {
  return {
    inputTokens: extracted.inputTokens ?? null,
    outputTokens: extracted.outputTokens ?? null,
    cacheReadTokens: extracted.cacheReadTokens ?? null,
    cacheCreationTokens: extracted.cacheCreationTokens ?? null,
    thinkingTokens: extracted.thinkingTokens ?? null,
  };
}

function usageHasValues(usage: UsageResult): boolean {
  return (
    usage.inputTokens !== null ||
    usage.outputTokens !== null ||
    usage.cacheReadTokens !== null ||
    usage.cacheCreationTokens !== null ||
    usage.thinkingTokens !== null
  );
}

/** Provider for an input: explicit, else first canonical segment, else "unknown". */
function providerLabel(input: RequestMetadataInput, model: string): string {
  if (input.provider !== undefined) return input.provider;
  const dot = model.indexOf(".");
  return dot > 0 ? model.slice(0, dot) : "unknown";
}

/**
 * Virtual tier name for an input: the explicit tier, else derived from a
 * virtual canonical requested model id, else undefined (metrics default to
 * "direct").
 */
function tierLabel(input: RequestMetadataInput): string | undefined {
  if (input.tier !== undefined && input.tier !== "") return input.tier;
  try {
    const parsed = parseCanonicalId(input.modelRequested);
    return parsed.provider === VIRTUAL_PROVIDER ? parsed.nativeModelId : undefined;
  } catch {
    return undefined;
  }
}

/** Metrics labels (provider/model/key_label/tier) from the metadata input. */
function metricsLabels(input: RequestMetadataInput): {
  provider: string;
  model: string;
  keyLabel: string;
  tier: string | undefined;
} {
  const model = input.modelServed ?? input.modelRequested;
  return {
    provider: providerLabel(input, model),
    model,
    keyLabel: input.callerKeyLabel,
    tier: tierLabel(input),
  };
}

/** Safe optional-method calls so minimal test stubs never break a response. */
function safeMetadataEnabled(store: LogStore): boolean {
  return (store as { metadataEnabled?: () => boolean }).metadataEnabled?.() === true;
}

function safeCapturesTurns(store: LogStore): boolean {
  return (store as { capturesTurns?: () => boolean }).capturesTurns?.() === true;
}

function safeRecordPromptSurface(store: LogStore, surface: PromptSurface): void {
  (store as { recordPromptSurface?: (s: PromptSurface) => void }).recordPromptSurface?.(surface);
}

/** Swallow a best-effort stream cancel rejection (never an unhandled rejection). */
function swallowRejection(promise: Promise<unknown>): void {
  void promise.catch(() => {});
}

function requestedAtMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function respondedAtFor(requestedAt: string, latencyMs?: number): string {
  const start = Date.parse(requestedAt);
  if (latencyMs !== undefined && Number.isFinite(latencyMs) && Number.isFinite(start)) {
    return new Date(start + Math.max(0, latencyMs)).toISOString();
  }
  return new Date().toISOString();
}

interface RecordOverrides {
  readonly respondedAt: string;
  readonly status: number;
  readonly errorClass?: ErrorClass | null;
  readonly usage?: UsageResult;
  readonly ttfbMs?: number | null;
  readonly latencyMs?: number | null;
}

function buildRecord(
  input: RequestMetadataInput,
  overrides: RecordOverrides,
): RequestMetadataRecord {
  const usage = overrides.usage;
  return {
    requestId: input.requestId,
    requestedAt: input.requestedAt,
    respondedAt: overrides.respondedAt,
    sessionId: input.sessionId ?? null,
    callerKeyLabel: input.callerKeyLabel,
    servingKeyLabel: input.servingKeyLabel ?? null,
    modelRequested: input.modelRequested,
    modelServed: input.modelServed ?? null,
    provider: providerLabel(input, input.modelServed ?? input.modelRequested),
    tier: tierLabel(input) ?? null,
    status: overrides.status,
    errorClass: overrides.errorClass ?? null,
    requestedEffort: input.requestedEffort ?? null,
    effectiveEffort: input.effectiveEffort ?? null,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    cacheReadTokens: usage?.cacheReadTokens ?? null,
    cacheCreationTokens: usage?.cacheCreationTokens ?? null,
    thinkingTokens: usage?.thinkingTokens ?? null,
    estimatedInputTokens: input.estimatedInputTokens ?? null,
    exactInputTokens: input.exactInputTokens ?? null,
    ttfbMs: overrides.ttfbMs ?? null,
    latencyMs: overrides.latencyMs ?? null,
    failoverAttempts: input.failoverAttempts,
    streamed: input.streamed,
    backend: input.backend ?? null,
    translationPath: input.translationPath ?? null,
  };
}

/**
 * Record one failed inference request: request/latency/failover metrics ONCE
 * (regardless of logging.enabled) and a failure metadata row (null usage/TTFB)
 * only when persistence is enabled. `store` may be undefined for pre-dispatch
 * failures that must still be counted in metrics without persisting a row.
 */
export function recordFailedMetadata(
  store: LogStore | undefined,
  input: RequestMetadataInput,
  status: number,
  errorClass: ErrorClass | null = null,
  latencyMs?: number,
): void {
  const labels = metricsLabels(input);
  metricsRegistry.observeRequest({
    provider: labels.provider,
    model: labels.model,
    keyLabel: labels.keyLabel,
    tier: labels.tier,
    status,
    failoverAttempts: input.failoverAttempts,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
  });
  if (store === undefined || !safeMetadataEnabled(store)) return;
  store.recordRequestMetadata(
    buildRecord(input, {
      respondedAt: respondedAtFor(input.requestedAt, latencyMs),
      status,
      errorClass,
      latencyMs: latencyMs ?? null,
    }),
  );
}

function recordSuccess(
  store: LogStore,
  input: RequestMetadataInput,
  status: number,
  usage: UsageResult,
  ttfbMs: number | undefined,
  latencyMs: number,
  respondedAt: string,
): void {
  const labels = metricsLabels(input);
  metricsRegistry.observeRequest({
    provider: labels.provider,
    model: labels.model,
    keyLabel: labels.keyLabel,
    tier: labels.tier,
    status,
    latencyMs,
    ...(ttfbMs !== undefined ? { ttfbMs } : {}),
    failoverAttempts: input.failoverAttempts,
  });
  if (usageHasValues(usage)) {
    metricsRegistry.observeTokens({
      provider: labels.provider,
      model: labels.model,
      keyLabel: labels.keyLabel,
      tier: labels.tier,
      inputTokens: usage.inputTokens ?? undefined,
      outputTokens: usage.outputTokens ?? undefined,
      cacheReadTokens: usage.cacheReadTokens ?? undefined,
      thinkingTokens: usage.thinkingTokens ?? undefined,
    });
  }
  if (safeMetadataEnabled(store)) {
    store.recordRequestMetadata(
      buildRecord(input, {
        respondedAt,
        status,
        errorClass: null,
        usage,
        ttfbMs: ttfbMs ?? null,
        latencyMs,
      }),
    );
  }
}

/** Detached turn-capture finalizers (best-effort; never disturb the client). */
function finalizeStreamCapture(
  store: LogStore,
  ctx: CaptureContext,
  acc: AnthropicStreamAccumulator,
  cancelled: boolean,
): void {
  void (async () => {
    try {
      const systemHash = await store.recordSystemPrompt(ctx.system);
      await recordCapturedStreamTurn(store, ctx, acc, {
        systemHash,
        promptSurface: resolveCapturePromptSurface(ctx.promptSurface),
        budget: captureBudgetFor(store),
        earlyTerminated: cancelled,
        clientCancelled: cancelled,
      });
    } catch (err) {
      logger.warn("log capture failed (streaming)", {
        session: ctx.sessionId,
        message: errorMessage(err),
      });
    } finally {
      acc.dispose();
    }
  })();
}

function finalizeJsonCapture(
  store: LogStore,
  ctx: CaptureContext,
  body: AnthropicMessageBody,
): void {
  void recordCapturedJsonTurn(store, ctx, body, captureBudgetFor(store)).catch((err) => {
    logger.warn("log capture failed (non-streaming)", {
      session: ctx.sessionId,
      message: errorMessage(err),
    });
  });
}

/**
 * Observe a non-streaming JSON response from a clone, so the client response
 * object/body/headers are returned completely untouched and observation does
 * not depend on the client reading the body. The JSON body is inherently a
 * single message (needed whole to read `usage`); TTFB is measured at the first
 * cloned body chunk (≈ the full JSON message).
 */
function observeJsonResponse(
  store: LogStore,
  response: Response,
  input: RequestMetadataInput,
  capture: CaptureContext | undefined,
  turnCapture: boolean,
  baseMs: number,
  servingRecord: RequestServingInfo | undefined,
): void {
  const clone = response.clone();
  void (async () => {
    let text = "";
    let readOk = true;
    try {
      text = await clone.text();
    } catch {
      readOk = false;
      logger.warn("request metadata failed to read response body", {
        requestId: input.requestId,
        reason: "response body unreadable",
      });
    }
    const respondedAtMs = Date.now();
    const ttfbMs = readOk && text.length > 0 ? Math.max(0, respondedAtMs - baseMs) : undefined;
    if (ttfbMs !== undefined && servingRecord !== undefined) servingRecord.ttfbMs = ttfbMs;
    const respondedAt = new Date(respondedAtMs).toISOString();
    const latencyMs = Math.max(0, respondedAtMs - baseMs);
    let parsedBody: AnthropicMessageBody | undefined;
    let usage: UsageResult;
    if (text.length === 0) {
      usage = EMPTY_USAGE;
    } else {
      try {
        parsedBody = JSON.parse(text) as AnthropicMessageBody;
        usage = usageFromExtracted(extractUsage(parsedBody.usage));
      } catch {
        usage = EMPTY_USAGE;
        // Static reason only: JSON.parse messages can quote a body token.
        logger.warn("request metadata failed to parse response body", {
          requestId: input.requestId,
          reason: "response body is not valid JSON",
        });
      }
    }
    recordSuccess(store, input, response.status, usage, ttfbMs, latencyMs, respondedAt);
    if (turnCapture && capture !== undefined && parsedBody !== undefined) {
      finalizeJsonCapture(store, capture, parsedBody);
    }
  })();
}

/**
 * Wrap a successful inference Response with the always-on metadata/metrics
 * observer. Streaming (SSE) responses are wrapped in ONE pull-driven tee whose
 * client branch carries the EXACT upstream bytes/status/headers and pulls under
 * the client's backpressure (no eager buffering); JSON responses are observed
 * from a clone and returned untouched. The same tee (or clone parse) feeds turn
 * capture when enabled — never a second tee.
 *
 * @param startMs optional epoch-ms request start override (defaults to
 *                `Date.parse(input.requestedAt)`).
 */
export function observeInferenceResponse(
  store: LogStore,
  response: Response,
  input: RequestMetadataInput,
  signal?: AbortSignal,
  startMs?: number,
): Response {
  const baseMs = startMs ?? requestedAtMs(input.requestedAt);
  const body = response.body;
  if (body === null) {
    const respondedAtMs = Date.now();
    recordSuccess(
      store,
      input,
      response.status,
      EMPTY_USAGE,
      undefined,
      Math.max(0, respondedAtMs - baseMs),
      new Date(respondedAtMs).toISOString(),
    );
    return response;
  }

  const contentType = response.headers.get("content-type") ?? "";
  const isSse = contentType.includes("text/event-stream");
  const capture = input.capture;
  const turnCapture = response.ok && capture !== undefined && safeCapturesTurns(store);
  if (!turnCapture && capture !== undefined) {
    const surface = resolveCapturePromptSurface(capture.promptSurface);
    if (surface !== undefined) safeRecordPromptSurface(store, surface);
  }

  const servingRecord = currentRequestContext();
  if (!isSse) {
    observeJsonResponse(store, response, input, capture, turnCapture, baseMs, servingRecord);
    return response;
  }

  const decoder = new TextDecoder();
  const usageTracker = new StreamUsageAccumulator();
  const captureAcc = turnCapture
    ? new AnthropicStreamAccumulator(captureBudgetFor(store))
    : undefined;
  let ttfbMs: number | undefined;
  let finalized = false;

  const finish = (cancelled: boolean): void => {
    if (finalized) return;
    finalized = true;
    signal?.removeEventListener("abort", onAbort);
    const respondedAtMs = Date.now();
    const respondedAt = new Date(respondedAtMs).toISOString();
    const latencyMs = Math.max(0, respondedAtMs - baseMs);
    const usage = usageFromState(captureAcc !== undefined ? captureAcc.usage : usageTracker.usage);
    recordSuccess(store, input, response.status, usage, ttfbMs, latencyMs, respondedAt);
    if (turnCapture && capture !== undefined && captureAcc !== undefined) {
      finalizeStreamCapture(store, capture, captureAcc, cancelled);
    }
  };

  const reader = body.getReader();
  const onAbort = (): void => {
    finish(true);
    swallowRejection(reader.cancel(new Error("client disconnected")));
  };
  if (signal !== undefined) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  const monitored = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish(false);
          controller.close();
          return;
        }
        if (value !== undefined) {
          const text = decoder.decode(value, { stream: true });
          if (captureAcc !== undefined) captureAcc.push(text);
          else usageTracker.push(text);
          if (ttfbMs === undefined) {
            // TTFB is the first NON-PING data event/chunk: proxy-synthetic
            // keepalive pings (`event: ping` / `{"type":"ping"}`) are not
            // upstream first-byte evidence.
            const dataSeen =
              captureAcc !== undefined
                ? captureAcc.usage.hasNonPingEvent
                : usageTracker.usage.hasNonPingEvent;
            if (dataSeen) {
              ttfbMs = Math.max(0, Date.now() - baseMs);
              if (servingRecord !== undefined) servingRecord.ttfbMs = ttfbMs;
            }
          }
          controller.enqueue(value);
        }
      } catch (err) {
        finish(true);
        controller.error(err);
      }
    },
    cancel(reason) {
      finish(true);
      swallowRejection(reader.cancel(reason));
    },
  });

  return new Response(monitored, {
    status: response.status,
    ...(response.statusText ? { statusText: response.statusText } : {}),
    headers: new Headers(response.headers),
  });
}
