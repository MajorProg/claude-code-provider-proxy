/**
 * Bounded capture tests (src/logging/capture.ts) — the most important guarantee
 * in the logging subsystem.
 *
 * Capture tees a streaming response: one branch relays to the client and the
 * other accumulates a turn for the log. Only the LOG branch is bounded — a
 * per-turn byte cap truncates one turn's body and a global in-flight budget
 * sheds new turns' bodies — and **the client branch is never affected**. These
 * tests prove that by running the SAME captured upstream stream through
 * `captureTurn` with an exhausted budget and a tiny cap and asserting the client
 * reader still sees every byte, identical to the unlogged case.
 *
 * The exact body-state transitions (shed / truncated) are additionally pinned
 * deterministically against `AnthropicStreamAccumulator` with an explicit
 * `CaptureBudget`, so no scheduling is involved.
 *
 * Hermetic: replays a REAL captured upstream stream; no network.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggingConfig } from "../src/config.ts";
import {
  AnthropicStreamAccumulator,
  CaptureBudget,
  type CaptureContext,
  captureCounters,
  captureTurn,
  configureCaptureBudget,
  planContentCapture,
  resetCaptureBudget,
} from "../src/logging/capture.ts";
import { LogStore } from "../src/logging/log-store.ts";
import type { TurnMeta } from "../src/logging/log-types.ts";
import { readFixtureText, streamOf } from "./helpers/fetch-mock.ts";

const DEFAULT_CAP = 8 * 1024 * 1024;
const DEFAULT_BUDGET = 256 * 1024 * 1024;

/** The real captured Anthropic SSE stream, as the client would receive it. */
const UPSTREAM = new TextEncoder().encode(readFixtureText("anthropic-stream.sse"));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-logging-capture-"));
  resetCaptureBudget();
});

afterEach(() => {
  resetCaptureBudget();
  configureCaptureBudget({ maxTurnBytes: DEFAULT_CAP, inFlightBudgetBytes: DEFAULT_BUDGET });
  rmSync(root, { recursive: true, force: true });
});

function logConfig(over: Partial<LoggingConfig> = {}): LoggingConfig {
  return {
    enabled: true,
    dir: root,
    systemDir: "system",
    sessionDir: "sessions",
    captureTimeoutMs: 5_000,
    compression: { enabled: false, minAgeMinutes: 10 },
    capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
    retentionDays: 30,
    maxTurnBytes: DEFAULT_CAP,
    inFlightBudgetBytes: DEFAULT_BUDGET,
    indexFlushMs: 60_000,
    zstdLevel: 3,
    ...over,
  };
}

function store(over: Partial<LoggingConfig> = {}): LogStore {
  return new LogStore(logConfig(over), { writerMode: "inline" });
}

function response(): Response {
  return new Response(streamOf(UPSTREAM, 4), {
    headers: { "content-type": "text/event-stream" },
  });
}

/**
 * A streaming response that emits a few SSE frames and then HANGS (the source
 * never closes and never enqueues again) — a stand-in for a stalled upstream, so
 * the log branch can only end via a cancel (timeout or client disconnect).
 */
function hangingResponse(frames = 3): Response {
  const enc = new TextEncoder();
  let emitted = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (emitted < frames) {
        const frame = sse("content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: `chunk${emitted}` },
        });
        controller.enqueue(enc.encode(frame));
        emitted++;
        return;
      }
      return new Promise<void>(() => {}); // hang: no more pulls, never close
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

/** A non-streaming Anthropic JSON response carrying the given content blocks. */
function jsonResponse(content: unknown[]): Response {
  return new Response(
    JSON.stringify({
      content,
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 2 },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

function context(sessionId: string): CaptureContext {
  return {
    sessionId,
    canonicalModel: "bedrock.converse.global.m",
    invocationModel: "m",
    backend: "converse",
    translationPath: "converse",
    system: "You are terse.",
    messages: [{ role: "user", content: "hi" }],
    requestedAt: new Date().toISOString(),
  };
}

async function collect(resp: Response): Promise<Uint8Array> {
  return new Uint8Array(await resp.arrayBuffer());
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Wait (bounded) for the detached log branch to record its turn. */
async function waitForTurns(s: LogStore, sid: string, min = 1): Promise<TurnMeta[]> {
  for (let i = 0; i < 400; i++) {
    await s.flush();
    const turns = await s.listTurns(sid);
    if (turns.length >= min) return turns;
    await new Promise((r) => setTimeout(r, 5));
  }
  return s.listTurns(sid);
}

/** Encode one Anthropic SSE frame. */
function sse(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

/** A tool-using turn: usage at the start, a tool_use block, stop_reason at the end. */
function feedToolTurn(acc: AnthropicStreamAccumulator, body: string): void {
  acc.push(sse("message_start", { message: { usage: { input_tokens: 11 } } }));
  acc.push(
    sse("content_block_start", {
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name: "get_weather" },
    }),
  );
  acc.push(
    sse("content_block_delta", {
      index: 0,
      delta: { type: "input_json_delta", partial_json: body },
    }),
  );
  acc.push(
    sse("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }),
  );
}

describe("client stream is never affected by capture bounds", () => {
  test("baseline: the unlogged client stream is the upstream bytes verbatim", async () => {
    expect(bytesEqual(await collect(response()), UPSTREAM)).toBe(true);
  });

  test("budget ~zero SHEDS the body; the client still sees every byte", async () => {
    // A 1-byte in-flight budget means every captured body is shed on its first
    // byte of bulk content. The client branch must be untouched.
    const s = store({ inFlightBudgetBytes: 1 });
    const out = captureTurn(s, context("shed"), response(), undefined);

    const seen = await collect(out);
    expect(bytesEqual(seen, UPSTREAM)).toBe(true);
    expect(seen.byteLength).toBe(UPSTREAM.byteLength);

    const metas = await waitForTurns(s, "shed");
    expect(metas.length).toBeGreaterThan(0);
    expect(metas[0]?.bodyState).toBe("shed");
    expect(metas[0]?.bodyFile).toBeNull();
    // Metadata survives the shed body.
    expect(metas[0]?.modelRequested).toBe("bedrock.converse.global.m");
    expect(metas[0]?.stopReason).toBe("end_turn");
    expect(metas[0]?.inputTokens).toBe(19);
    await s.close();
  });

  test("a tiny per-turn cap drops the body whole; the client still sees every byte", async () => {
    // 64 bytes is smaller than the whole ENCODED turn record, so the writer
    // cannot store a valid-JSON body and drops it honestly (bodyState "shed",
    // never a corrupt byte-clip). Only the log body is affected — the client
    // stream is untouched.
    const s = store({ maxTurnBytes: 64 });
    const out = captureTurn(s, context("trunc"), response(), undefined);

    const seen = await collect(out);
    expect(bytesEqual(seen, UPSTREAM)).toBe(true);

    const metas = await waitForTurns(s, "trunc");
    expect(metas.length).toBeGreaterThan(0);
    expect(metas[0]?.bodyState).toBe("shed");
    expect(metas[0]?.bodyFile).toBeNull();
    await s.close();
  });

  test("plenty of budget leaves the body full and the client identical", async () => {
    const s = store();
    const out = captureTurn(s, context("full"), response(), undefined);
    const seen = await collect(out);
    expect(bytesEqual(seen, UPSTREAM)).toBe(true);

    const metas = await waitForTurns(s, "full");
    expect(metas[0]?.bodyState).toBe("full");
    expect(metas[0]?.bodyFile).not.toBeNull();
    await s.close();
  });
});

describe("an early-terminated stream is recorded bodyState truncated (E1)", () => {
  // The bug: a cancel (client disconnect, capture timeout) makes the log branch's
  // read loop exit `done === true`, so the turn was recorded with whatever the
  // accumulator saw AND bodyState "full" — a silently incomplete payload that
  // looked complete in the viewer and in exports.

  test("a client that cancels mid-stream records truncated, not full", async () => {
    const s = store();
    const out = captureTurn(s, context("cancel"), hangingResponse(), undefined);
    const reader = out.body?.getReader();
    if (reader === undefined) throw new Error("expected a streamed body");
    await reader.read();
    await reader.read();
    await reader.cancel(); // client disconnects mid-stream

    const metas = await waitForTurns(s, "cancel");
    expect(metas[0]?.bodyState).toBe("truncated");
    await s.close();
  });

  test("the capture timeout records truncated (a hung upstream is incomplete)", async () => {
    const s = store({ captureTimeoutMs: 20 });
    // The source hangs, so the log branch is only ended by the wall-clock timeout.
    captureTurn(s, context("timeout"), hangingResponse(), undefined);

    const metas = await waitForTurns(s, "timeout");
    expect(metas[0]?.bodyState).toBe("truncated");
    await s.close();
  });

  test("a fully-consumed stream still records full (regression guard)", async () => {
    const s = store();
    // Normal end-of-stream: the client reads the whole body. This MUST stay
    // "full" — the early-cut flag must not fire on a normal close.
    const out = captureTurn(s, context("complete"), response(), undefined);
    await collect(out);

    const metas = await waitForTurns(s, "complete");
    expect(metas[0]?.bodyState).toBe("full");
    await s.close();
  });
});

describe("capture: outcome signals actually reach the turn", () => {
  // Both real captured fixtures report cache_read_input_tokens: 0, so asserting
  // a reported ZERO (not null) is what proves the plumbing works end to end —
  // the field being null is exactly the bug these tests exist to catch.

  test("a streamed turn records the cached-read tokens the upstream reported", async () => {
    const s = store();
    const out = captureTurn(s, context("out-stream"), response(), undefined);
    await collect(out);

    const metas = await waitForTurns(s, "out-stream");
    expect(metas[0]?.cacheReadTokens).toBe(0);
    expect(metas[0]?.cacheReadTokens).not.toBeNull();
    // Latency is derived from timestamps already on the turn, so it is always set.
    expect(typeof metas[0]?.latencyMs).toBe("number");
    await s.close();
  });

  test("a non-streamed turn records cached-read tokens and latency too", async () => {
    const s = store();
    const resp = new Response(readFixtureText("anthropic-text.json"), {
      headers: { "content-type": "application/json" },
    });

    captureTurn(s, context("out-json"), resp, undefined);

    const metas = await waitForTurns(s, "out-json");
    expect(metas[0]?.cacheReadTokens).toBe(0);
    expect(typeof metas[0]?.latencyMs).toBe("number");
    await s.close();
  });

  test("a non-zero cached-read count is carried through, not flattened", () => {
    const acc = new AnthropicStreamAccumulator(new CaptureBudget(DEFAULT_CAP, DEFAULT_BUDGET));
    acc.push(
      sse("message_start", {
        message: { usage: { input_tokens: 5, cache_read_input_tokens: 900 } },
      }),
    );
    expect(acc.cacheReadTokens).toBe(900);
  });
});

describe("AnthropicStreamAccumulator bounds (deterministic)", () => {
  test("sheds the body under budget pressure but keeps usage, stop reason and tool names", () => {
    const acc = new AnthropicStreamAccumulator(new CaptureBudget(DEFAULT_CAP, 1));
    feedToolTurn(acc, '{"city":"Berlin"}');

    expect(acc.bodyState).toBe("shed");
    expect(acc.content()).toEqual([]);
    // Metadata is captured regardless of the shed body.
    expect(acc.toolCalls).toEqual(["get_weather"]);
    expect(acc.stopReason).toBe("tool_use");
    expect(acc.inputTokens).toBe(11);
    expect(acc.outputTokens).toBe(7);
    acc.dispose();
  });

  test("truncates at the per-turn cap and appends a truncation marker", () => {
    // Cap large enough to hold a single SSE frame (so events are parsed) but
    // small enough that the text deltas overflow it.
    const acc = new AnthropicStreamAccumulator(new CaptureBudget(200, DEFAULT_BUDGET));
    acc.push(sse("message_start", { message: { usage: { input_tokens: 11 } } }));
    acc.push(sse("content_block_start", { index: 0, content_block: { type: "text" } }));
    for (let i = 0; i < 15; i++) {
      acc.push(
        sse("content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: "x".repeat(20) },
        }),
      );
    }
    acc.push(
      sse("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
    );

    expect(acc.bodyState).toBe("truncated");
    const blocks = acc.content() as Array<{ type: string; text?: string }>;
    const marker = blocks[blocks.length - 1];
    expect(marker?.type).toBe("text");
    expect(marker?.text).toContain("capture truncated");
    // Metadata survives the truncation.
    expect(acc.stopReason).toBe("end_turn");
    expect(acc.inputTokens).toBe(11);
    expect(acc.outputTokens).toBe(4);
    acc.dispose();
  });

  test("an unbounded accumulator keeps the full body and no marker", () => {
    const acc = new AnthropicStreamAccumulator(new CaptureBudget(DEFAULT_CAP, DEFAULT_BUDGET));
    acc.push(sse("content_block_start", { index: 0, content_block: { type: "text" } }));
    acc.push(
      sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hello" } }),
    );
    expect(acc.bodyState).toBe("full");
    expect(acc.content()).toEqual([{ type: "text", text: "hello" }]);
    acc.dispose();
  });
});

describe("CaptureBudget accounting", () => {
  test("reserve respects the global budget and release saturates at zero", () => {
    const budget = new CaptureBudget(1024, 100);
    expect(budget.reserve(60)).toBe(true);
    expect(budget.freeBytes()).toBe(40);
    expect(budget.reserve(50)).toBe(false); // would exceed 100
    expect(budget.freeBytes()).toBe(40);
    budget.release(1000); // saturating
    expect(budget.freeBytes()).toBe(100);
    expect(budget.reserve(0)).toBe(true); // no-op
  });

  test("captureCounters reflects the shared budget's shed tally", () => {
    configureCaptureBudget({ maxTurnBytes: DEFAULT_CAP, inFlightBudgetBytes: 1 });
    const acc = new AnthropicStreamAccumulator(); // shared budget
    acc.push(sse("content_block_start", { index: 0, content_block: { type: "text" } }));
    acc.push(
      sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hello" } }),
    );
    acc.dispose();

    expect(acc.bodyState).toBe("shed");
    const counters = captureCounters();
    expect(counters.turnsShed).toBe(1);
    expect(counters.inFlightBudgetBytes).toBe(1);

    resetCaptureBudget();
    expect(captureCounters().turnsShed).toBe(0);
    expect(captureCounters().bytesInFlight).toBe(0);
  });
});

describe("body sizing stays byte-exact after the metering change (E3)", () => {
  test("at exactly the cap every block is kept; one byte over clips (byte-exact)", () => {
    const blocks = [
      { type: "text", text: "hello world" },
      { type: "text", text: "second block here" },
    ];
    // Exact JSON array size: "[" + blocks joined by "," + "]".
    const exact =
      2 +
      blocks.reduce((n, b) => n + Buffer.byteLength(JSON.stringify(b), "utf8"), 0) +
      (blocks.length - 1);

    // At exactly the array size the true-size fit check keeps everything.
    const fit = planContentCapture(blocks, exact);
    expect(fit.truncated).toBe(false);
    expect(fit.stored).toEqual(blocks);
    expect(fit.bytes).toBe(exact);

    // One byte under: the exact fit fails and the trailing block is dropped.
    const over = planContentCapture(blocks, exact - 1);
    expect(over.truncated).toBe(true);
    expect(over.stored).toEqual([blocks[0]]);
    // The reported size is the EXACT size of the kept blocks, not a round number.
    expect(over.bytes).toBe(2 + Buffer.byteLength(JSON.stringify(blocks[0]), "utf8"));
  });

  test("the in-flight budget sheds the streaming body at the same delta", () => {
    // A 20-byte budget holds exactly two 10-byte deltas; the third sheds.
    const acc = new AnthropicStreamAccumulator(new CaptureBudget(DEFAULT_CAP, 20));
    acc.push(sse("content_block_start", { index: 0, content_block: { type: "text" } }));
    for (let i = 0; i < 2; i++) {
      acc.push(
        sse("content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: "x".repeat(10) },
        }),
      );
    }
    expect(acc.bodyState).toBe("full");
    acc.push(
      sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "x".repeat(10) } }),
    );
    expect(acc.bodyState).toBe("shed");
    // Further deltas are skipped by the accept guard without changing state.
    acc.push(
      sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "x".repeat(10) } }),
    );
    expect(acc.bodyState).toBe("shed");
    expect(acc.content()).toEqual([]);
    acc.dispose();
  });
});

describe("an oversized inbound request omits messages (E4)", () => {
  test("over-threshold stores messages: [] plus a messagesOmitted marker", async () => {
    const s = store();
    const ctx: CaptureContext = { ...context("omit"), inboundBytes: DEFAULT_CAP + 1 };
    captureTurn(s, ctx, jsonResponse([{ type: "text", text: "hi" }]), undefined);

    await waitForTurns(s, "omit");
    const body = (await s.getTurnBody("omit", 1)) as {
      messages: unknown;
      messagesOmitted: unknown;
      bodyState: string;
    };
    expect(body.messages).toEqual([]);
    expect(body.messagesOmitted).toEqual({
      inboundBytes: DEFAULT_CAP + 1,
      limitBytes: DEFAULT_CAP,
    });
    // bodyState describes the RESPONSE capture — untouched by message omission.
    expect(body.bodyState).toBe("full");
    await s.close();
  });

  test("just-under-threshold preserves messages with no marker", async () => {
    const s = store();
    const ctx: CaptureContext = { ...context("keep"), inboundBytes: DEFAULT_CAP };
    captureTurn(s, ctx, jsonResponse([{ type: "text", text: "hi" }]), undefined);

    await waitForTurns(s, "keep");
    const body = (await s.getTurnBody("keep", 1)) as {
      messages: unknown;
      messagesOmitted?: unknown;
    };
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(body.messagesOmitted).toBeUndefined();
    await s.close();
  });
});

describe("an oversized conversation does not shed a fitting response (E5)", () => {
  test("non-streaming: messages are dropped while the response survives", async () => {
    const s = store({ maxTurnBytes: 1024 });
    const bigMessages = [{ role: "user", content: "x".repeat(2_000) }];
    const ctx: CaptureContext = { ...context("combo"), messages: bigMessages };
    captureTurn(s, ctx, jsonResponse([{ type: "text", text: "short reply" }]), undefined);

    await waitForTurns(s, "combo");
    const body = (await s.getTurnBody("combo", 1)) as {
      messages: unknown;
      messagesOmitted: { inboundBytes: number; limitBytes: number };
      responseContent: Array<{ type?: string; text?: string }>;
      bodyState: string;
    };
    // The response is the valuable half: it is stored whole, not shed with the
    // oversized conversation.
    expect(body.bodyState).toBe("full");
    expect(body.responseContent).toEqual([{ type: "text", text: "short reply" }]);
    expect(body.messages).toEqual([]);
    expect(body.messagesOmitted).toEqual({
      inboundBytes: Buffer.byteLength(JSON.stringify(bigMessages), "utf8"),
      limitBytes: 1024,
    });
    await s.close();
  });

  test("streaming: messages are dropped while the reconstructed response survives", async () => {
    const s = store({ maxTurnBytes: 1024 });
    const bigMessages = [{ role: "user", content: "x".repeat(2_000) }];
    const ctx: CaptureContext = { ...context("combo-stream"), messages: bigMessages };
    const out = captureTurn(s, ctx, response(), undefined);
    await collect(out);

    await waitForTurns(s, "combo-stream");
    const body = (await s.getTurnBody("combo-stream", 1)) as {
      messages: unknown;
      messagesOmitted?: { inboundBytes: number; limitBytes: number };
      responseContent: Array<{ type?: string; text?: string }>;
      bodyState: string;
    };
    expect(body.bodyState).toBe("full");
    expect(body.messages).toEqual([]);
    expect(body.messagesOmitted?.limitBytes).toBe(1024);
    expect(body.responseContent).toEqual([{ type: "text", text: "hello fixture" }]);
    await s.close();
  });
});

describe("normal stream completion drains the tee to the final event", () => {
  test("the final message_delta/usage survive a normal end (no follower-cancel race)", async () => {
    const s = store();
    const out = captureTurn(s, context("drain"), response(), undefined);
    await collect(out);

    const metas = await waitForTurns(s, "drain");
    expect(metas[0]?.bodyState).toBe("full");
    // The fixture's terminal message_delta carries stop_reason + output_tokens.
    // Under the old follower-cancel race these would be lost while bodyState
    // still claimed "full".
    expect(metas[0]?.stopReason).toBe("end_turn");
    expect(metas[0]?.outputTokens).toBe(7);
    await s.close();
  });

  test("a healthy long stream is not truncated by the idle timeout", async () => {
    // The idle timeout must cap SILENCE, not total wall clock: a stream that
    // keeps delivering data for longer than captureTimeoutMs must stay "full".
    const s = store({ captureTimeoutMs: 120 });
    const enc = new TextEncoder();
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (i >= 15) {
          controller.enqueue(
            enc.encode(
              sse("message_delta", {
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 1 },
              }),
            ),
          );
          controller.close();
          return;
        }
        controller.enqueue(
          enc.encode(
            sse("content_block_delta", {
              index: 0,
              delta: { type: "text_delta", text: `x${i}` },
            }),
          ),
        );
        i++;
        // 10ms between chunks over ~150ms total: continuous data well inside
        // the 120ms idle window, but longer than the OLD fixed wall-clock cap.
        await new Promise((r) => setTimeout(r, 10));
      },
    });
    const out = captureTurn(
      s,
      context("long"),
      new Response(stream, { headers: { "content-type": "text/event-stream" } }),
      undefined,
    );
    await collect(out);

    const metas = await waitForTurns(s, "long");
    expect(metas[0]?.bodyState).toBe("full");
    expect(metas[0]?.stopReason).toBe("end_turn");
    await s.close();
  });
});

describe("planContentCapture keeps a block that fits the cap byte-for-byte", () => {
  test("the FIRST block is kept at exactly the cap (off-by-one fix)", () => {
    const first = { type: "text", text: "first" };
    const second = { type: "text", text: "second block that cannot fit" };
    const firstBytes = Buffer.byteLength(JSON.stringify(first), "utf8");
    // Cap == exactly "[" + first + "]": the first block fits, the second cannot.
    const cap = firstBytes + 2;
    const plan = planContentCapture([first, second], cap);
    expect(plan.truncated).toBe(true);
    expect(plan.stored).toEqual([first]);
    expect(plan.bytes).toBe(cap);
  });
});

describe("the raw-buffer cap is measured in UTF-8 bytes", () => {
  test("multi-byte content trips the byte cap even when its UTF-16 length does not", () => {
    // 30 emoji = 60 UTF-16 code units but 120 UTF-8 bytes; with the "data: "
    // prefix the buffer stays under a 100-CODE-UNIT threshold while exceeding a
    // 100-BYTE threshold. The cap must be byte-based.
    const acc = new AnthropicStreamAccumulator(new CaptureBudget(100, DEFAULT_BUDGET));
    acc.push(`data: ${"😀".repeat(30)}`);
    expect(acc.bodyState).toBe("truncated");
    acc.dispose();
  });
});
