/**
 * Byte-preserving keep-alive idle-tee for Path P (native Anthropic passthrough).
 *
 * Path P relays the upstream SSE stream verbatim (to preserve thinking blocks,
 * signatures, and every byte exactly). It therefore injects none of the
 * synthetic pings that `AnthropicSseEmitter` provides for the translated paths.
 * That leaves Path P dependent on the upstream sending its own keep-alives — an
 * unverified, per-provider assumption. Claude Code's stream idle watchdog fires
 * at ~180s (claude-code #85322/#88900); keep-alive during tool execution is a
 * still-open upstream gap (claude-code #45224), and external `type: anthropic`
 * providers give no ping guarantee at all. A long silent gap → the client
 * aborts.
 *
 * This tee wraps the upstream body and:
 *   - passes ALL upstream bytes through UNCHANGED (verbatim passthrough intact);
 *   - tracks SSE framing and injects a STANDARD Anthropic
 *     `event: ping\ndata: {"type":"ping"}\n\n` frame ONLY at a safe event
 *     boundary (a blank-line event terminator, or the very start of the stream),
 *     never mid-line or mid-event (which would corrupt the in-flight JSON frame);
 *   - is pull-driven: it reads at most one upstream chunk per consumer pull and
 *     pauses while the consumer applies backpressure, so the queue stays
 *     bounded;
 *   - stops cleanly when the upstream ends, errors, or the client cancels.
 *
 * It never parses, reorders, or modifies the stream — it only interleaves ping
 * frames into the idle gaps between complete SSE events, which are valid to
 * insert between any two events.
 */
import {
  DEFAULT_STREAM_IDLE_MS,
  readWithIdleTimeout,
  type StreamReadResult,
} from "../http/upstream.ts";

/** Default idle gap (ms) before a synthetic ping is injected on Path P. */
export const DEFAULT_PASSTHROUGH_PING_IDLE_MS = 5_000;

const PING_FRAME = new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n');

/** Incremental SSE framing tracker (only the boundary state we need). */
interface SseFramingState {
  /** True when the last relayed byte ended a complete event (blank line) or at stream start. */
  atBoundary: boolean;
  /** True once a non-empty line has been seen since the last blank line. */
  eventInProgress: boolean;
  /** Length of the line currently being relayed (resets on a line terminator). */
  lineLen: number;
  /** Previous byte was CR, so an immediately following LF is part of CRLF. */
  lastWasCR: boolean;
}

/**
 * Advance the SSE framing state over a relayed chunk. Handles LF, CR, and CRLF
 * line terminators; a blank line (zero-length line) after at least one line
 * closes the current event and puts the stream at a safe ping boundary.
 */
function trackSseFraming(state: SseFramingState, bytes: Uint8Array): void {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    if (b === 0x0a && state.lastWasCR) {
      // LF half of a CRLF pair — the CR already terminated the line.
      state.lastWasCR = false;
      continue;
    }
    state.lastWasCR = b === 0x0d;
    if (b === 0x0a || b === 0x0d) {
      if (state.lineLen === 0) {
        // Blank line: terminates the current event (if any).
        if (state.eventInProgress) {
          state.eventInProgress = false;
          state.atBoundary = true;
        }
      } else {
        state.eventInProgress = true;
        state.atBoundary = false;
      }
      state.lineLen = 0;
    } else {
      state.lineLen++;
      state.atBoundary = false;
    }
  }
}

/**
 * Wrap an upstream SSE byte stream with a keep-alive idle-tee (P1).
 *
 * @param upstream  The upstream response body (verbatim SSE bytes).
 * @param idleMs    Silence (ms) before injecting a ping. Default 5s.
 * @param streamIdleMs  Max gap (ms) between upstream chunks before the stream is
 *                      failed (PC1 stall bound). Default {@link DEFAULT_STREAM_IDLE_MS}.
 * @returns A ReadableStream that relays `upstream` byte-for-byte and injects
 *          standard ping frames at safe event boundaries during idle gaps.
 */
export function keepAliveTee(
  upstream: ReadableStream<Uint8Array>,
  idleMs: number = DEFAULT_PASSTHROUGH_PING_IDLE_MS,
  streamIdleMs: number = DEFAULT_STREAM_IDLE_MS,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  let closed = false;
  let lastEnqueueAt = Date.now();
  /** A single in-flight upstream read, reused across ping races (bounded queue). */
  let pendingRead: Promise<StreamReadResult<Uint8Array | undefined>> | undefined;
  const framing: SseFramingState = {
    atBoundary: true,
    eventInProgress: false,
    lineLen: 0,
    lastWasCR: false,
  };

  const stop = (): void => {
    closed = true;
  };

  return new ReadableStream<Uint8Array>(
    {
      // Pull-driven: highWaterMark 0 means pull() runs only while a consumer
      // read is pending — no prefetch and no unbounded internal queue, so a slow
      // consumer pauses upstream reads immediately.
      async pull(controller) {
        try {
          for (;;) {
            if (closed) return;
            if (pendingRead === undefined) pendingRead = readWithIdleTimeout(reader, streamIdleMs);

            // A ping is only safe at a complete-event boundary. Mid-event we just
            // wait for the upstream (the stall bound on pendingRead still applies).
            const pingAllowed = framing.atBoundary && idleMs > 0;
            let outcome: StreamReadResult<Uint8Array | undefined> | "ping";
            if (!pingAllowed) {
              outcome = await pendingRead;
            } else {
              const remaining = Math.max(0, idleMs - (Date.now() - lastEnqueueAt));
              let pingTimer: ReturnType<typeof setTimeout> | undefined;
              const pingPromise = new Promise<"ping">((resolve) => {
                pingTimer = setTimeout(() => resolve("ping"), remaining);
                if (pingTimer && typeof pingTimer === "object" && "unref" in pingTimer) {
                  (pingTimer as { unref: () => void }).unref();
                }
              });
              try {
                const winner = await Promise.race([
                  pendingRead.then((result) => ({ kind: "read" as const, result })),
                  pingPromise.then(() => ({ kind: "ping" as const })),
                ]);
                outcome = winner.kind === "ping" ? "ping" : winner.result;
              } finally {
                // Always clear the ping timer, including when the upstream read
                // rejects (idle-timeout / stream error) and wins the race.
                if (pingTimer) clearTimeout(pingTimer);
              }
            }

            if (closed) return;
            if (outcome === "ping") {
              controller.enqueue(PING_FRAME);
              lastEnqueueAt = Date.now();
              return;
            }
            pendingRead = undefined;
            if (outcome.done) {
              stop();
              controller.close();
              return;
            }
            if (outcome.value) {
              // Advance framing BEFORE enqueue so a timer/pull race can never see
              // mid-event bytes at a boundary.
              trackSseFraming(framing, outcome.value);
              controller.enqueue(outcome.value);
              lastEnqueueAt = Date.now();
              return;
            }
          }
        } catch (err) {
          pendingRead = undefined;
          if (!closed) {
            stop();
            controller.error(err);
          }
        }
      },
      cancel(reason) {
        stop();
        void reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}
