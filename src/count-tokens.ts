/**
 * Shared provider `count_tokens` helper (R12).
 *
 * Wraps the single provider count_tokens call used by the public
 * `/v1/messages/count_tokens` endpoint so the failover engine's near-limit
 * exact-count path (see `exactCount` in src/failover.ts) performs the IDENTICAL
 * outbound call — same reasoning controls, model rewrite, headers, signal
 * handling and upstream status check — and then parses the returned
 * `{ input_tokens: number }` body.
 */
import type { InboundKeyEntry } from "./config.ts";
import { BadRequestError, UpstreamError } from "./errors.ts";
import type { HeaderReader } from "./http/upstream.ts";
import { handlePassthroughCountTokens } from "./paths/passthrough.ts";
import { type JsonObject, parseUpstreamJson } from "./paths/relay.ts";
import type { RouteTarget } from "./router.ts";

/**
 * True when a target exposes a native `count_tokens` surface: Path P
 * (passthrough) with a configured countTokensPath. This covers external
 * `type: "anthropic"` providers with `countTokens: true` plus Bedrock mantle
 * Claude targets; converse/mantle-translated targets have no count endpoint.
 */
export function canCountTokens(target: RouteTarget): boolean {
  return target.translationPath === "passthrough" && target.countTokensPath !== undefined;
}

/**
 * Relay-shaped provider count_tokens call for the public endpoint: one provider
 * request and the relayed upstream Response (unchanged behavior of
 * `handlePassthroughCountTokens`, guarded by {@link canCountTokens}).
 */
export async function countTokensResponseForTarget(
  target: RouteTarget,
  body: JsonObject,
  bearer: string,
  authStyle: "x-api-key" | "bearer",
  headers: HeaderReader,
  signal?: AbortSignal,
  callerKey?: InboundKeyEntry,
): Promise<Response> {
  if (!canCountTokens(target)) {
    throw new BadRequestError("count_tokens is not supported for this model");
  }
  return handlePassthroughCountTokens(
    target,
    headers,
    bearer,
    body,
    authStyle,
    signal,
    callerKey !== undefined ? { callerKey } : undefined,
  );
}

/**
 * Perform ONE provider `count_tokens` call for `target` with the given
 * credential/header style and return the exact input-token count reported by
 * the provider. Throws a 502 `UpstreamError` when the provider answers 2xx
 * without a non-negative integer `input_tokens` (a malformed count body must
 * never be mistaken for zero); upstream non-2xx statuses and transport errors
 * propagate as their normal typed errors.
 */
export async function countTokensForTarget(
  target: RouteTarget,
  body: JsonObject,
  bearer: string,
  authStyle: "x-api-key" | "bearer",
  headers: HeaderReader,
  signal?: AbortSignal,
  callerKey?: InboundKeyEntry,
): Promise<number> {
  const response = await countTokensResponseForTarget(
    target,
    body,
    bearer,
    authStyle,
    headers,
    signal,
    callerKey,
  );
  const json = await parseUpstreamJson<{ input_tokens?: unknown }>(response, target);
  const inputTokens = json.input_tokens;
  if (typeof inputTokens !== "number" || !Number.isInteger(inputTokens) || inputTokens < 0) {
    throw new UpstreamError(
      502,
      "Upstream count_tokens response is missing a non-negative integer input_tokens",
      { context: { route: target.countTokensPath ?? target.path, model: target.invocationId } },
    );
  }
  return inputTokens;
}
