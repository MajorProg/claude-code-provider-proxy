/**
 * Line-coverage closure for the streaming decoders/emitter and capture error
 * branches under Bun's stricter lcov attribution. Every test drives the real
 * implementation (crafted SSE/eventstream wire bytes, real emitter/decoder);
 * no production code is stubbed.
 */
import { describe, expect, jest, test } from "bun:test";
import { type CaptureContext, captureTurn } from "../src/logging/capture.ts";
import type { LogStore, TurnRecord } from "../src/logging/log-store.ts";
import { AnthropicSseEmitter } from "../src/stream/anthropic-sse.ts";
import { converseStreamToAnthropicSse, EventStreamDecoder } from "../src/stream/converse-events.ts";
import { openAiStreamToAnthropicSse, SseLineParser } from "../src/stream/openai-sse.ts";

const enc = new TextEncoder();

const timers = jest as unknown as {
  useFakeTimers(): void;
  advanceTimersByTime(ms: number): void;
  useRealTimers(): void;
};

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  return await new Response(stream).text();
}

/** Poll (bounded) until `pred()` holds (condition polling, no fixed sleep). */
async function waitFor(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 1));
  }
}

/* ---------------------- AnthropicSseEmitter ---------------------- */

interface EmitterController {
  enqueue(bytes: Uint8Array): void;
  close(): void;
  desiredSize: number;
}
function controllerOf(e: AnthropicSseEmitter): EmitterController {
  return (e as unknown as { controller: EmitterController }).controller;
}

describe("AnthropicSseEmitter cache/backpressure/fault paths", () => {
  test("periodic usage delta carries cache read and cache write counters", async () => {
    const e = new AnthropicSseEmitter(1_000_000, 5);
    const reader = e.readable.getReader();
    const dec = new TextDecoder();
    let sse = "";
    const consume = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) sse += dec.decode(value, { stream: true });
      }
    })();
    e.start("m", 7);
    const idx = e.startTextBlock();
    e.appendText(idx, "some output");
    e.updateUsage(4, 7, { cacheReadInputTokens: 2, cacheWriteInputTokens: 3 });
    // Wait for the REAL periodic tick to emit the interim usage delta instead of
    // sleeping a fixed real-time interval.
    await waitFor(() => sse.includes('"cache_creation_input_tokens":3'));
    e.finish("end_turn", { outputTokens: 9, inputTokens: 7 });
    await consume;
    expect(sse).toContain(
      '"usage":{"output_tokens":4,"input_tokens":7,"cache_read_input_tokens":2,"cache_creation_input_tokens":3}',
    );
  });

  test("a periodic usage tick under backpressure is skipped", async () => {
    timers.useFakeTimers();
    try {
      const e = new AnthropicSseEmitter(1_000_000, 5);
      e.start("m", 0);
      e.startTextBlock();
      e.updateUsage(4, 7);
      // Do not read the stream: desiredSize <= 0 so the timer tick returns early.
      timers.advanceTimersByTime(30);
      e.finish("end_turn", { outputTokens: 4, inputTokens: 7 });
      const sse = await drain(e.readable);
      expect(sse).not.toContain('"type":"message_delta","delta":{"stop_reason":null');
    } finally {
      timers.useRealTimers();
    }
  });

  test("a throwing controller.enqueue is swallowed as an implicit close", () => {
    const e = new AnthropicSseEmitter(1_000_000, 1_000_000);
    controllerOf(e).enqueue = () => {
      throw new Error("consumer gone");
    };
    expect(() => e.start("m", 0)).not.toThrow();
    // After the failed enqueue the emitter is closed: further writes are no-ops.
    expect(() => e.appendText(0, "late")).not.toThrow();
  });

  test("a throwing controller.close during finish is swallowed", () => {
    const e = new AnthropicSseEmitter(1_000_000, 1_000_000);
    e.start("m", 0);
    controllerOf(e).close = () => {
      throw new Error("already closed");
    };
    expect(() => e.finish("end_turn", { outputTokens: 0 })).not.toThrow();
  });
});

/* ------------------------- OpenAI SSE --------------------------- */

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

describe("openai-sse.ts uncovered branches", () => {
  test("SseLineParser throws when one event accumulates over the buffer cap", () => {
    const parser = new SseLineParser();
    const chunk = enc.encode(`data: ${"x".repeat(1024 * 1024)}\n`);
    for (let i = 0; i < 16; i++) parser.push(chunk);
    expect(() => parser.push(chunk)).toThrow(/SSE event accumulated over/);
  });

  test("appends a second text delta to the already-open text block", async () => {
    const out = await drain(
      openAiStreamToAnthropicSse(
        sseStream([
          'data: {"choices":[{"delta":{"content":"He"},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{"content":"llo"},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop","index":0}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        "m",
      ),
    );
    expect(out).toContain('"text":"He"');
    expect(out).toContain('"text":"llo"');
  });

  test("a streamed refusal opens a text block when none exists, or appends to one", async () => {
    const solo = await drain(
      openAiStreamToAnthropicSse(
        sseStream([
          'data: {"choices":[{"delta":{"refusal":"I cannot"},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop","index":0}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        "m",
      ),
    );
    expect(solo).toContain("I cannot");
    const appended = await drain(
      openAiStreamToAnthropicSse(
        sseStream([
          'data: {"choices":[{"delta":{"content":"hi "},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{"refusal":"no"},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop","index":0}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        "m",
      ),
    );
    expect(appended).toContain('"text":"no"');
  });

  test("tool-call arguments before the id are buffered and flushed when the id arrives", async () => {
    const out = await drain(
      openAiStreamToAnthropicSse(
        sseStream([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"calc","arguments":"{\\"a\\""}}]},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"arguments":":1}"}}]},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls","index":0}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        "m",
      ),
    );
    expect(out).toContain('"id":"call_1"');
    expect(out).toContain('"name":"calc"');
    expect(out).toContain('"partial_json":"{\\"a\\""');
    expect(out).toContain('"partial_json":":1}"');
  });

  test("a tool call without an id that never receives arguments is opened at close", async () => {
    const out = await drain(
      openAiStreamToAnthropicSse(
        sseStream([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"calc","arguments":"{\\"a\\":1}"}}]},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls","index":0}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        "m",
      ),
    );
    expect(out).toContain('"name":"calc"');
    expect(out).toContain('"partial_json":"{\\"a\\":1}"');
  });

  test("an unparseable SSE data chunk is skipped and the stream continues", async () => {
    const out = await drain(
      openAiStreamToAnthropicSse(
        sseStream([
          "data: {not json}\n\n",
          'data: {"choices":[{"delta":{"content":"ok"},"index":0}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop","index":0}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        "m",
      ),
    );
    expect(out).toContain('"text":"ok"');
    expect(out).toContain("message_stop");
  });
});

/* --------------------- Converse eventstream --------------------- */

function encodeFrameHeaderTest(
  eventType: string | null,
  payload: unknown,
  leading: Array<{ type: number; bytes: number[] }> = [],
): Uint8Array {
  const headerChunks: number[] = [];
  const pushName = (name: string) => {
    const nb = enc.encode(name);
    headerChunks.push(nb.length, ...nb);
  };
  for (const [i, h] of leading.entries()) {
    pushName(`:h${i}`);
    headerChunks.push(h.type, ...h.bytes);
  }
  if (eventType !== null) {
    const nb = enc.encode(":event-type");
    const vb = enc.encode(eventType);
    headerChunks.push(nb.length, ...nb, 7, (vb.length >> 8) & 0xff, vb.length & 0xff, ...vb);
  }
  const headerBytes = Uint8Array.from(headerChunks);
  const payloadBytes = enc.encode(JSON.stringify(payload));
  const totalLen = 4 + 4 + 4 + headerBytes.length + payloadBytes.length + 4;
  const buf = new Uint8Array(totalLen);
  const dv = new DataView(buf.buffer);
  let o = 0;
  dv.setUint32(o, totalLen);
  o += 4;
  dv.setUint32(o, headerBytes.length);
  o += 4;
  dv.setUint32(o, 0);
  o += 4;
  buf.set(headerBytes, o);
  o += headerBytes.length;
  buf.set(payloadBytes, o);
  o += payloadBytes.length;
  dv.setUint32(o, 0);
  return buf;
}

function encodeFrame(eventType: string, payload: unknown): Uint8Array {
  return encodeFrameHeaderTest(eventType, payload);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

describe("converse-events.ts uncovered branches", () => {
  test("decoder skips short/integer/long/byte-array/UUID headers before :event-type", () => {
    const buf = encodeFrameHeaderTest(
      "contentBlockDelta",
      { contentBlockIndex: 0, delta: { text: "kept" } },
      [
        { type: 7, bytes: [0, 1, 65] },
        { type: 3, bytes: [0, 1] },
        { type: 4, bytes: [0, 0, 0, 2] },
        { type: 5, bytes: [0, 0, 0, 0, 0, 0, 0, 3] },
        { type: 6, bytes: [0, 2, 65, 66] },
        { type: 9, bytes: new Array(16).fill(0) },
      ],
    );
    const frames = new EventStreamDecoder().push(buf);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.eventType).toBe("contentBlockDelta");
  });

  test("decoder returns no frame for an unknown header value type", () => {
    const buf = encodeFrameHeaderTest("messageStart", { role: "assistant" }, [
      { type: 99, bytes: [] },
    ]);
    expect(new EventStreamDecoder().push(buf)).toEqual([]);
  });

  test("decoder returns no frame when the header block has no :event-type", () => {
    const buf = encodeFrameHeaderTest(null, { role: "assistant" }, [{ type: 0, bytes: [] }]);
    expect(new EventStreamDecoder().push(buf)).toEqual([]);
  });

  test("thinking/signature, stop sequence, cache usage, and unknown event frames", async () => {
    const frames = concat([
      encodeFrame("messageStart", { role: "assistant" }),
      encodeFrame("contentBlockDelta", {
        contentBlockIndex: 0,
        delta: { reasoningContent: { text: "thinking..." } },
      }),
      encodeFrame("contentBlockDelta", {
        contentBlockIndex: 0,
        delta: { reasoningContent: { signature: "sig-1" } },
      }),
      encodeFrame("contentBlockStop", { contentBlockIndex: 0 }),
      encodeFrame("contentBlockDelta", {
        contentBlockIndex: 1,
        delta: { text: "answer" },
      }),
      encodeFrame("contentBlockStop", { contentBlockIndex: 1 }),
      encodeFrame("messageStop", { stopReason: "stop_sequence" }),
      encodeFrame("metadata", {
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
        },
      }),
      encodeFrame("unknownEventType", {}),
    ]);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(frames);
        c.close();
      },
    });
    const out = await drain(converseStreamToAnthropicSse(body, "m", 0, ["END"]));
    expect(out).toContain('"type":"thinking"');
    expect(out).toContain("thinking...");
    expect(out).toContain('"signature":"sig-1"');
    expect(out).toContain('"stop_reason":"stop_sequence","stop_sequence":"END"');
    expect(out).toContain('"cache_read_input_tokens":3');
    expect(out).toContain('"cache_creation_input_tokens":2');
  });
});

/* ------------------------- capture.ts --------------------------- */

function stubStore(): { store: LogStore; turns: TurnRecord[] } {
  const turns: TurnRecord[] = [];
  const store = {
    isEnabled: () => true,
    capturesTurns: () => true,
    capturesPrompts: () => true,
    recordPromptSurface: () => {},
    captureTimeoutMs: 120_000,
    recordSystemPrompt: async () => "hash",
    recordTurn: async (turn: TurnRecord) => {
      turns.push(turn);
    },
  } as unknown as LogStore;
  return { store, turns };
}

function captureCtx(): CaptureContext {
  return {
    sessionId: "sess-1",
    canonicalModel: "bedrock.mantle.us.anthropic.claude",
    invocationModel: "anthropic.claude",
    backend: "anthropic",
    translationPath: "passthrough",
    system: "You are helpful.",
    messages: [{ role: "user", content: "hi" }],
    requestedAt: new Date().toISOString(),
  };
}

describe("capture.ts uncovered branches", () => {
  test("a tool_use response block without a name is recorded as (unnamed)", async () => {
    const { store, turns } = stubStore();
    const body = JSON.stringify({
      type: "message",
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", input: { a: 1 } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const resp = new Response(body, { headers: { "content-type": "application/json" } });
    const out = captureTurn(store, captureCtx(), resp);
    await out.json();
    await waitFor(() => turns.length === 1);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.toolCalls).toEqual(["(unnamed)"]);
  });

  test("a non-streaming capture failure is logged and the client response survives", async () => {
    const { store, turns } = stubStore();
    const resp = new Response("{not json", {
      headers: { "content-type": "application/json" },
    });
    const out = captureTurn(store, captureCtx(), resp);
    expect(await out.text()).toBe("{not json");
    // Bounded settle for the detached parse-failure path: no turn recorded.
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
    expect(turns).toHaveLength(0);
  });
});
