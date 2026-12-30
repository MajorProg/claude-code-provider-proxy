/**
 * Per-request serving context (cross-cutting log enrichment).
 *
 * The fetch-handler wrapper opens one mutable record per request (keyed by
 * requestId via AsyncLocalStorage); the failover engine records WHICH
 * provider/key/model actually served as attempts resolve, and the
 * "request completed" log line reads it back — so every completed request
 * shows the real canonical model and the serving key (e.g.
 * `served=zai.anthropic.global.glm-5.3 key=zai/secondary`), not just the
 * virtual tier the client asked for.
 *
 * All fields are metadata only: key LABELS, never credential values (the
 * logger contract — see logger.ts). Stores are absent when a dispatcher is
 * driven directly (tests); every accessor no-ops then.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface RequestServingInfo {
  /** Correlation id of the inbound request (from createFetchHandler). */
  requestId?: string;
  /** Canonical id the client asked for (may be a virtual tier id). */
  requestedModel?: string;
  /** REAL canonical id that served the request (resolved tier candidate). */
  servedModel?: string;
  /** Serving provider id (e.g. "zai", or a clone provider id like "zai-max"). */
  provider?: string;
  /**
   * Shared credential/account scope of the serving target (`cloneOf ??
   * provider` for external providers, `"bedrock"` for Bedrock) — the key used
   * for cooldown/quota state and the serving-account change alert.
   */
  credentialScope?: string;
  /** Serving pool-entry label (e.g. "secondary"); absent for bedrock. */
  keyLabel?: string;
  /** 1-based attempts consumed (failover depth). */
  attempts?: number;
  /**
   * Label of the inbound caller key that authenticated the request (the matched
   * inference InboundKeyEntry label, or the matched admin AdminKeyEntry label
   * for `/api/chat`). Metadata only — never the key value.
   */
  callerKeyLabel?: string;
  /** Claude Code session id (or `chat-ui` for `/api/chat`), when known. */
  sessionId?: string;
  /**
   * Time to first response body chunk in ms, recorded by the response metadata
   * observer once the first non-ping data event/chunk is forwarded to the
   * client; the completion log line includes it when already known.
   */
  ttfbMs?: number;
  /**
   * Input-token estimate for failure metadata rows: the raw inbound estimate
   * set by `dispatchMessages` before key-limit enforcement, overwritten with
   * the post-optimizer guard estimate once `runInference` computes it (equal
   * while the optimizer is off).
   */
  estimatedInputTokens?: number;
}

export const requestContext = new AsyncLocalStorage<RequestServingInfo>();

/**
 * Merge fields into the CURRENT request's record (no-op when called outside a
 * request scope — e.g. unit tests driving dispatchers directly).
 */
export function updateRequestContext(patch: Partial<RequestServingInfo>): void {
  const store = requestContext.getStore();
  if (store !== undefined) Object.assign(store, patch);
}

/** The current request's serving record, if any (read by log emitters). */
export function currentRequestContext(): RequestServingInfo | undefined {
  return requestContext.getStore();
}

/**
 * Default log fields contributed by the current request scope: the request id
 * and the caller key label (as `keyLabel`, only when defined/non-empty). The
 * logger merges these under explicitly passed fields, so lines outside a
 * request scope have neither and explicit fields always win. Labels only —
 * never a credential value.
 */
export function requestContextLogFields(): { requestId?: string; keyLabel?: string } {
  const ctx = requestContext.getStore();
  if (ctx === undefined) return {};
  const fields: { requestId?: string; keyLabel?: string } = {};
  if (ctx.requestId !== undefined) fields.requestId = ctx.requestId;
  if (ctx.callerKeyLabel !== undefined && ctx.callerKeyLabel !== "") {
    fields.keyLabel = ctx.callerKeyLabel;
  }
  return fields;
}

/** Compact serving token for log lines: "provider/label" or "provider". */
export function servingKeyToken(provider: string, keyLabel?: string): string {
  return keyLabel !== undefined && keyLabel !== "" ? `${provider}/${keyLabel}` : provider;
}
