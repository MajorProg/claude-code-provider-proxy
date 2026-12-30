/**
 * captureTurn / captureStreaming wiring tests (hermetic, no network).
 *
 * Covers the tee-based capture path and the Task 0 signal/timeout logic:
 *   - a streaming turn is reconstructed + recorded from a real Anthropic SSE
 *     fixture, while the client branch is relayed intact;
 *   - a non-streaming turn is recorded from a clone;
 *   - capture is a no-op when the store is disabled or the response is not ok;
 *   - aborting the inbound signal cancels the log branch (no turn recorded),
 *     and the client branch is still consumable.
 *
 * Uses a stub LogStore (captureTurn only calls isEnabled/recordSystemPrompt/
 * recordTurn) and real Anthropic SSE bytes captured from live Bedrock.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../src/config.ts";
import { type CaptureContext, captureTurn } from "../src/logging/capture.ts";
import { LogStore, type TurnRecord } from "../src/logging/log-store.ts";
import type { PromptSurface } from "../src/logging/log-types.ts";
import { metricsRegistry } from "../src/logging/metrics.ts";
import { computePromptSurface } from "../src/logging/prompt-surface.ts";
import { readFixtureText, streamOf } from "./helpers/fetch-mock.ts";

interface Recorded {
  turns: TurnRecord[];
  systemHashes: number;
  promptSurfaces: PromptSurface[];
}

function stubStore(enabled = true, turns = enabled): { store: LogStore; rec: Recorded } {
  const rec: Recorded = { turns: [], systemHashes: 0, promptSurfaces: [] };
  const store = {
    isEnabled: () => enabled,
    capturesTurns: () => enabled && turns,
    capturesPrompts: () => enabled,
    recordPromptSurface: (surface: PromptSurface) => {
      rec.promptSurfaces.push(surface);
    },
    captureTimeoutMs: 120_000,
    recordSystemPrompt: async (_system: unknown) => {
      rec.systemHashes++;
      return "hash";
    },
    recordTurn: async (turn: TurnRecord) => {
      rec.turns.push(turn);
    },
  } as unknown as LogStore;
  return { store, rec };
}

function ctx(): CaptureContext {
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

/** Poll (bounded) until the detached capture task has recorded `count` turns. */
async function waitForTurns(rec: Recorded, count = 1, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (rec.turns.length < count && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** Yield a few bounded ticks for a no-record path to settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
}

function sseResponse(bytes: Uint8Array, chunks = 3): Response {
  return new Response(streamOf(bytes, chunks), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

describe("captureTurn (streaming)", () => {
  test("records a reconstructed turn and relays the client branch intact", async () => {
    const bytes = new TextEncoder().encode(readFixtureText("anthropic-stream.sse"));
    const { store, rec } = stubStore();
    const out = captureTurn(store, ctx(), sseResponse(bytes));

    // Client branch is fully readable (relayed unchanged).
    const clientText = await out.text();
    expect(clientText).toContain("event: message_start");

    await waitForTurns(rec);
    expect(rec.turns).toHaveLength(1);
    const turn = rec.turns[0];
    expect(turn?.streamed).toBe(true);
    expect(turn?.sessionId).toBe("sess-1");
    expect(Array.isArray(turn?.responseContent)).toBe(true);
    // Usage was extracted from the SSE stream.
    expect(typeof turn?.usage.inputTokens).toBe("number");
  });

  test("PC8: cancelling the client branch stops the log branch promptly (no inbound signal)", async () => {
    const { store, rec } = stubStore();
    // A stream that emits one chunk then stalls forever (upstream never closes).
    const stalling = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
        // never close / never enqueue again
      },
    });
    const resp = new Response(stalling, {
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
    // No inbound signal — the ONLY thing that can stop the log branch here is
    // the client-branch-ended follower wiring (PC8).
    const out = captureTurn(store, ctx(), resp);
    // Read one chunk from the client branch, then cancel it (client disconnect).
    const reader = out.body?.getReader();
    await reader?.read();
    await reader?.cancel(new Error("client hung up"));

    // The log-branch pump must complete promptly (records a partial turn OR
    // bails) rather than hanging forever on the stalled upstream.
    const start = Date.now();
    while (rec.turns.length === 0 && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(Date.now() - start).toBeLessThan(1000);
    expect(rec.turns).toHaveLength(1); // partial turn recorded after follower cancel
  });

  test("no-op when the store is disabled (returns the same response object)", async () => {
    const bytes = new TextEncoder().encode(readFixtureText("anthropic-stream.sse"));
    const { store, rec } = stubStore(false);
    const resp = sseResponse(bytes);
    const out = captureTurn(store, ctx(), resp);
    expect(out).toBe(resp);
    await settle();
    expect(rec.turns).toHaveLength(0);
  });

  test("aborting the inbound signal stops the log branch promptly (does not hang)", async () => {
    const { store, rec } = stubStore();
    // A stream that emits one chunk then stalls forever. Without the Task 0
    // abort wiring the log-branch pump would await read() indefinitely; with it,
    // the abort cancels the reader so the pump completes promptly. We assert it
    // finishes within a bound (not that it hangs).
    const stalling = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
        // never close / never enqueue again
      },
    });
    const resp = new Response(stalling, {
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
    const controller = new AbortController();
    const out = captureTurn(store, ctx(), resp, controller.signal);
    expect(out.body).not.toBeNull();

    await new Promise((r) => setTimeout(r, 10));
    controller.abort(new Error("client gone"));

    // Poll for the pump to finish (record a partial turn OR bail) within 1s.
    // A hung pump (no abort wiring) would never resolve and this would time out.
    const start = Date.now();
    while (rec.turns.length === 0 && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // The pump completed after abort rather than hanging forever on read().
    expect(Date.now() - start).toBeLessThan(1000);
    await out.body?.cancel().catch(() => {});
  });
});

describe("captureTurn (non-streaming)", () => {
  test("records a turn from a JSON clone and returns the response", async () => {
    const body = readFixtureText("anthropic-text.json");
    const { store, rec } = stubStore();
    const resp = new Response(body, { headers: { "content-type": "application/json" } });
    const out = captureTurn(store, ctx(), resp);
    // Original response body is still readable by the client.
    const json = (await out.json()) as Record<string, unknown>;
    expect(json.type).toBe("message");
    await waitForTurns(rec);
    expect(rec.turns).toHaveLength(1);
    expect(rec.turns[0]?.streamed).toBe(false);
  });

  test("no-op when the response is not ok", async () => {
    const { store, rec } = stubStore();
    const resp = new Response("nope", { status: 500 });
    const out = captureTurn(store, ctx(), resp);
    expect(out).toBe(resp);
    await settle();
    expect(rec.turns).toHaveLength(0);
  });

  test("a throwing metrics hook never disturbs capture (best-effort telemetry)", async () => {
    const { store, rec } = stubStore();
    // Capture records TOKEN counters (the server hook owns requests); inject the
    // fault on the exact seam capture calls.
    const registry = metricsRegistry as unknown as { observeTokens: (obs: unknown) => void };
    const original = registry.observeTokens;
    registry.observeTokens = () => {
      throw new Error("metrics boom");
    };
    try {
      const body = {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const resp = new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
      const out = captureTurn(store, ctx(), resp);
      await out.text();
      await waitForTurns(rec);
      // The turn was still recorded; the metrics failure was swallowed.
      expect(rec.turns).toHaveLength(1);
    } finally {
      registry.observeTokens = original;
    }
  });
});

describe("captureTurn servingKeyLabel (docs/VIRTUAL_MODELS.md cost attribution)", () => {
  const bytes = () => new TextEncoder().encode(readFixtureText("anthropic-stream.sse"));

  test("streaming turn carries the serving key LABEL (never a value)", async () => {
    const { store, rec } = stubStore();
    const labeled: CaptureContext = { ...ctx(), servingKeyLabel: "primary" };
    const out = captureTurn(store, labeled, sseResponse(bytes()));
    await out.text();
    await waitForTurns(rec);
    expect(rec.turns[0]?.servingKeyLabel).toBe("primary");
  });

  test("non-streaming turn carries the label too", async () => {
    const { store, rec } = stubStore();
    const body = {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "OK" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const resp = new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
    const out = captureTurn(store, { ...ctx(), servingKeyLabel: "secondary" }, resp);
    await out.text();
    await waitForTurns(rec);
    expect(rec.turns[0]?.servingKeyLabel).toBe("secondary");
  });

  test("the field is omitted when no label was provided (old-record shape)", async () => {
    const { store, rec } = stubStore();
    const out = captureTurn(store, ctx(), sseResponse(bytes()));
    await out.text();
    await waitForTurns(rec);
    expect("servingKeyLabel" in (rec.turns[0] ?? {})).toBe(false);
  });
});

describe("captureTurn modelServed (canonical served id for per-provider reporting)", () => {
  const bytes = () => new TextEncoder().encode(readFixtureText("anthropic-stream.sse"));
  const SERVED = "deepseek.anthropic.global.deepseek-flash";

  test("streaming turn carries the canonical served id", async () => {
    const { store, rec } = stubStore();
    const out = captureTurn(store, { ...ctx(), modelServed: SERVED }, sseResponse(bytes()));
    await out.text();
    await waitForTurns(rec);
    expect(rec.turns[0]?.modelServed).toBe(SERVED);
  });

  test("non-streaming turn carries the canonical served id", async () => {
    const { store, rec } = stubStore();
    const body = {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "OK" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const resp = new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
    const out = captureTurn(store, { ...ctx(), modelServed: SERVED }, resp);
    await out.text();
    await waitForTurns(rec);
    expect(rec.turns[0]?.modelServed).toBe(SERVED);
  });

  test("omitted when absent (writer falls back to invocationModel)", async () => {
    const { store, rec } = stubStore();
    const out = captureTurn(store, ctx(), sseResponse(bytes()));
    await out.text();
    await waitForTurns(rec);
    expect("modelServed" in (rec.turns[0] ?? {})).toBe(false);
  });
});

describe("captureTurn with chat-turn capture off (prompt library only)", () => {
  const surface = computePromptSurface({
    system: "You are helpful.",
    tools: [],
    messages: [{ role: "user", content: "hi" }],
  });

  test("streaming: records the prompt surface and returns the response untouched", async () => {
    const { store, rec } = stubStore(true, false);
    const resp = sseResponse(new TextEncoder().encode(readFixtureText("anthropic-stream.sse")));

    const out = captureTurn(store, { ...ctx(), promptSurface: surface }, resp);

    // No tee at all: the caller gets the SAME Response back.
    expect(out).toBe(resp);
    expect(rec.promptSurfaces.map((s) => s.hash)).toEqual([surface.hash]);
    await settle();
    expect(rec.turns).toEqual([]);
    expect(rec.systemHashes).toBe(0);
  });

  test("non-streaming: no clone is taken and no turn is recorded", async () => {
    const { store, rec } = stubStore(true, false);
    const body = {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "OK" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const resp = new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });

    const out = captureTurn(store, { ...ctx(), promptSurface: surface }, resp);
    expect(out).toBe(resp);
    expect(rec.promptSurfaces.map((s) => s.hash)).toEqual([surface.hash]);
    await settle();
    expect(rec.turns).toEqual([]);
  });

  test("a FAILED response still records the prompt surface (it was used)", () => {
    const { store, rec } = stubStore(true, false);
    const resp = new Response("upstream boom", { status: 502 });

    const out = captureTurn(store, { ...ctx(), promptSurface: surface }, resp);
    expect(out).toBe(resp);
    expect(rec.promptSurfaces.map((s) => s.hash)).toEqual([surface.hash]);
    expect(rec.turns).toEqual([]);
  });

  test("a failed response with chat turns ON records the prompt but no turn", () => {
    const { store, rec } = stubStore(true, true);
    const resp = new Response("upstream boom", { status: 502 });

    captureTurn(store, { ...ctx(), promptSurface: surface }, resp);
    expect(rec.promptSurfaces).toHaveLength(1);
    expect(rec.turns).toEqual([]);
  });

  test("no prompt surface computed means nothing is recorded", async () => {
    const { store, rec } = stubStore(true, false);
    const out = captureTurn(store, ctx(), sseResponse(new TextEncoder().encode("")));
    await out.text();
    await settle();
    expect(rec.promptSurfaces).toEqual([]);
  });
});

describe("capture defaults (R21): logging enabled with no capture block captures nothing", () => {
  test("LogStore built from validated defaults has every capture module off", async () => {
    const root = mkdtempSync(join(tmpdir(), "ccpp-capture-defaults-"));
    const cfg = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        bedrock: {
          credential: "bedrock-api-key-xxx",
          hosts: {
            converse: "bedrock-runtime.{region}.amazonaws.com",
            mantle: "bedrock-mantle.{region}.api.aws",
          },
        },
      },
      logging: { enabled: true, dir: root },
    });
    const store = new LogStore(cfg.logging, { writerMode: "inline" });
    try {
      expect(store.isEnabled()).toBe(true);
      expect(store.capturesPrompts()).toBe(false);
      expect(store.capturesTurns()).toBe(false);
      expect(store.captureActive()).toBe(false);
      expect(await store.recordSystemPrompt("You are helpful.")).toBeNull();
      // A captureTurn call with the default store records nothing.
      const out = captureTurn(store, ctx(), sseResponse(new TextEncoder().encode("")));
      await out.text();
      await settle();
      expect(await store.listSessions()).toEqual([]);
    } finally {
      await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
