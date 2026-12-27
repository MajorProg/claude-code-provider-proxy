/**
 * Extended telemetry + Prometheus metrics tests (hermetic).
 *
 * Covers:
 *   - capture-time extraction: `output_tokens_details.thinking_tokens` from
 *     REAL captured fixtures (Meta non-streaming JSON, Anthropic streaming
 *     SSE), tool_use counting, and inbound effort/thinking enums;
 *   - the `turn_telemetry` table: writer round-trip through the real
 *     LogStore/IndexDb, and opening a pre-telemetry index.db (table created
 *     on open, legacy turns read back with no telemetry);
 *   - `IndexDb.analytics`: day × tier × provider buckets incl. virtual-tier
 *     collapse and `legacy:<native>` providers;
 *   - `MetricsRegistry`: exposition format, labels, failover + cooldown.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggingConfig } from "../src/config.ts";
import {
  AnthropicStreamAccumulator,
  type CaptureContext,
  captureTurn,
  extractRequestTelemetry,
  extractThinkingTokens,
} from "../src/logging/capture.ts";
import { IndexDb, type TurnRow } from "../src/logging/index-db.ts";
import { LogStore, type TurnRecord } from "../src/logging/log-store.ts";
import { MetricsRegistry, resetMetricsRegistryForTests } from "../src/logging/metrics.ts";
import { readFixtureText, streamOf } from "./helpers/fetch-mock.ts";

const flush = () => new Promise((r) => setTimeout(r, 50));

function sse(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

/* ------------------------------ capture ------------------------------ */

interface Recorded {
  turns: TurnRecord[];
}

function stubStore(rec: Recorded): LogStore {
  return {
    isEnabled: () => true,
    capturesTurns: () => true,
    capturesPrompts: () => true,
    recordPromptSurface: () => {},
    captureTimeoutMs: 120_000,
    recordSystemPrompt: async () => "hash",
    recordTurn: async (turn: TurnRecord) => {
      rec.turns.push(turn);
    },
  } as unknown as LogStore;
}

function ctx(over: Partial<CaptureContext> = {}): CaptureContext {
  return {
    sessionId: "sess-telemetry",
    canonicalModel: "meta.anthropic.global.muse-ember-1.1",
    invocationModel: "muse-ember-1.1",
    backend: "anthropic",
    translationPath: "passthrough",
    system: "You are helpful.",
    messages: [{ role: "user", content: "hi" }],
    modelServed: "meta.anthropic.global.muse-ember-1.1",
    requestedAt: new Date().toISOString(),
    ...over,
  };
}

describe("capture telemetry extraction", () => {
  test("non-streaming Meta fixture: thinking_tokens + effort/thinking from ctx", async () => {
    resetMetricsRegistryForTests();
    const rec: Recorded = { turns: [] };
    const body = readFixtureText("meta-messages.json"); // usage...thinking_tokens: 50
    const resp = new Response(body, { headers: { "content-type": "application/json" } });
    const out = captureTurn(stubStore(rec), ctx({ effort: "high", thinkingType: "enabled" }), resp);
    await out.json();
    await flush();
    expect(rec.turns).toHaveLength(1);
    expect(rec.turns[0]?.telemetry).toEqual({
      thinkingTokens: 50,
      effort: "high",
      thinkingType: "enabled",
      toolUseCount: 0,
    });
  });

  test("non-streaming Anthropic fixture: a reported thinking_tokens of 0 is preserved", async () => {
    const rec: Recorded = { turns: [] };
    const resp = new Response(readFixtureText("anthropic-text.json"), {
      headers: { "content-type": "application/json" },
    });
    const out = captureTurn(stubStore(rec), ctx(), resp);
    await out.json();
    await flush();
    expect(rec.turns[0]?.telemetry?.thinkingTokens).toBe(0);
  });

  test("streaming fixture: thinking_tokens read from message_delta usage", async () => {
    const rec: Recorded = { turns: [] };
    const bytes = new TextEncoder().encode(readFixtureText("anthropic-stream.sse"));
    const resp = new Response(streamOf(bytes, 3), {
      headers: { "content-type": "text/event-stream" },
    });
    const out = captureTurn(stubStore(rec), ctx(), resp);
    await out.text();
    await flush();
    expect(rec.turns).toHaveLength(1);
    expect(rec.turns[0]?.telemetry?.thinkingTokens).toBe(0);
    expect(rec.turns[0]?.telemetry?.toolUseCount).toBe(0);
  });

  test("accumulator: thinking tokens + tool_use count from message_delta/content_block_start", () => {
    const acc = new AnthropicStreamAccumulator();
    acc.push(sse("message_start", { message: { usage: { input_tokens: 5 } } }));
    acc.push(
      sse("content_block_start", {
        index: 0,
        content_block: { type: "tool_use", id: "toolu_1", name: "Read" },
      }),
    );
    acc.push(
      sse("content_block_start", {
        index: 1,
        content_block: { type: "tool_use", id: "toolu_2", name: "Grep" },
      }),
    );
    acc.push(
      sse("message_delta", {
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 20, output_tokens_details: { thinking_tokens: 9 } },
      }),
    );
    expect(acc.thinkingTokens).toBe(9);
    expect(acc.toolCalls).toEqual(["Read", "Grep"]);
  });

  test("extractThinkingTokens: spellings + guards", () => {
    expect(extractThinkingTokens({ output_tokens_details: { thinking_tokens: 7 } })).toBe(7);
    expect(extractThinkingTokens({ output_tokens_details: { reasoning_tokens: 3 } })).toBe(3);
    expect(extractThinkingTokens({ reasoning_tokens: 4 })).toBe(4);
    expect(extractThinkingTokens({ output_tokens: 10 })).toBeUndefined();
    expect(
      extractThinkingTokens({ output_tokens_details: { thinking_tokens: -1 } }),
    ).toBeUndefined();
    expect(extractThinkingTokens(null)).toBeUndefined();
    expect(extractThinkingTokens("nope")).toBeUndefined();
  });

  test("extractRequestTelemetry: output_config.effort wins, ccpp_reasoning_effort is the fallback", () => {
    expect(
      extractRequestTelemetry({
        output_config: { effort: "max" },
        ccpp_reasoning_effort: "low",
        thinking: { type: "adaptive" },
      }),
    ).toEqual({ effort: "max", thinkingType: "adaptive" });
    expect(extractRequestTelemetry({ ccpp_reasoning_effort: "xhigh" })).toEqual({
      effort: "xhigh",
    });
    expect(extractRequestTelemetry({ thinking: { type: "disabled" } })).toEqual({
      thinkingType: "disabled",
    });
    expect(extractRequestTelemetry({ output_config: { effort: 3 }, thinking: "x" })).toEqual({});
    expect(extractRequestTelemetry(null)).toEqual({});
  });
});

/* --------------------------- index + writer --------------------------- */

let root: string;
let indexPath: string;
const openDbs: IndexDb[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-telemetry-"));
  indexPath = join(root, "index.db");
});

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
  rmSync(root, { recursive: true, force: true });
});

function db(): IndexDb {
  const handle = new IndexDb(indexPath);
  openDbs.push(handle);
  return handle;
}

function row(sessionId: string, seq: number, over: Partial<TurnRow> = {}): TurnRow {
  const stamp = String(seq).padStart(2, "0");
  return {
    sessionId,
    seq,
    requestedAt: `2026-09-12T10:00:${stamp}.000Z`,
    respondedAt: `2026-09-12T10:00:${stamp}.500Z`,
    modelRequested: "virtual.anthropic.global.cheap",
    modelServed: "deepseek.anthropic.global.deepseek-flash",
    backend: "anthropic",
    path: "passthrough",
    promptVersion: "H1",
    stopReason: "end_turn",
    inputTokens: 100,
    outputTokens: 40,
    cacheReadTokens: 10,
    latencyMs: 200,
    ...over,
  };
}

describe("turn_telemetry table", () => {
  test("round-trips through insertTurnRows + getTurnTelemetry", () => {
    const handle = db();
    const result = handle.insertTurnRows([
      row("s1", 1, {
        telemetry: { thinkingTokens: 25, effort: "high", thinkingType: "enabled", toolUseCount: 2 },
      }),
      row("s1", 2), // no telemetry -> no row
    ]);
    const [id1, id2] = result.ids;
    expect(handle.getTurnTelemetry(id1 ?? -1)).toMatchObject({
      thinkingTokens: 25,
      effort: "high",
      thinkingType: "enabled",
      toolUseCount: 2,
    });
    expect(handle.getTurnTelemetry(id2 ?? -1)).toBeNull();
  });

  test("opens a pre-telemetry index.db: table created on open, legacy turns intact", () => {
    // Build an OLD database by hand: only the original `turns` schema.
    const legacy = new Database(indexPath);
    legacy.run(`CREATE TABLE turns (
       turn_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
       seq INTEGER NOT NULL, requested_at TEXT NOT NULL, responded_at TEXT,
       model_requested TEXT, model_served TEXT, backend TEXT, path TEXT,
       prompt_version TEXT, stop_reason TEXT, input_tokens INTEGER,
       output_tokens INTEGER, cache_read_tokens INTEGER, latency_ms INTEGER,
       failover INTEGER, error_class TEXT, body_file TEXT, body_bytes INTEGER,
       body_state TEXT, tool_calls TEXT, subagent_of INTEGER,
       UNIQUE(session_id, seq))`);
    legacy
      .prepare(
        "INSERT INTO turns (session_id, seq, requested_at, model_requested, model_served, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("old", 1, "2026-09-12T09:00:00.000Z", "muse-ember-1.1", "muse-ember-1.1", 3, 4);
    legacy.close();

    const handle = db(); // must not throw; creates turn_telemetry
    const turn = handle.getTurn("old", 1);
    expect(turn?.inputTokens).toBe(3);
    expect(handle.getTurnTelemetry(turn?.turnId ?? -1)).toBeNull();

    // New writes carry telemetry into the same (old) database.
    handle.insertTurnRows([row("old", 2, { telemetry: { thinkingTokens: 5, toolUseCount: 1 } })]);
    const written = handle.getTurn("old", 2);
    expect(handle.getTurnTelemetry(written?.turnId ?? -1)).toMatchObject({
      thinkingTokens: 5,
      toolUseCount: 1,
    });
  });

  test("LogStore inline-writer round-trip: telemetry lands beside the turn row", async () => {
    const config: LoggingConfig = {
      enabled: true,
      dir: root,
      systemDir: "system",
      sessionDir: "sessions",
      captureTimeoutMs: 120_000,
      compression: { enabled: false, minAgeMinutes: 10 },
      capture: { systemPrompts: true, chatTurns: true },
      retentionDays: 30,
      maxTurnBytes: 8 * 1024 * 1024,
      inFlightBudgetBytes: 256 * 1024 * 1024,
      indexFlushMs: 60_000,
      zstdLevel: 3,
    };
    const store = new LogStore(config, { writerMode: "inline" });
    const now = new Date().toISOString();
    const turn: TurnRecord = {
      sessionId: "tele1",
      canonicalModel: "virtual.anthropic.global.cheap",
      invocationModel: "deepseek-flash",
      backend: "anthropic",
      translationPath: "passthrough",
      streamed: false,
      systemHash: null,
      messages: [],
      responseContent: [],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      telemetry: { thinkingTokens: 12, effort: "low", thinkingType: "adaptive", toolUseCount: 3 },
      requestedAt: now,
      respondedAt: now,
    };
    await store.recordTurn(turn);
    await store.flush();
    const turns = await store.listTurns("tele1");
    expect(turns).toHaveLength(1);
    const telemetry = await store.getTurnTelemetry(turns[0]?.turnId ?? -1);
    expect(telemetry).toMatchObject({
      thinkingTokens: 12,
      effort: "low",
      thinkingType: "adaptive",
      toolUseCount: 3,
    });
    await store.close();
  });
});

/* ------------------------------ analytics ------------------------------ */

describe("IndexDb.analytics", () => {
  const now = new Date("2026-09-13T12:00:00.000Z");

  test("buckets by day × tier × provider; virtual collapses, legacy is labelled", () => {
    const handle = db();
    handle.insertTurnRows([
      row("s1", 1, {
        telemetry: { thinkingTokens: 30, toolUseCount: 1 },
        cacheReadTokens: 10,
        latencyMs: 100,
      }),
      row("s1", 2, {
        telemetry: { thinkingTokens: 10, toolUseCount: 2 },
        cacheReadTokens: 20,
        latencyMs: 300,
        errorClass: "rate_limit",
      }),
      // Same day, direct (non-virtual) canonical request, different provider.
      row("s1", 3, {
        modelRequested: "meta.anthropic.global.muse-ember-1.1",
        modelServed: "meta.anthropic.global.muse-ember-1.1",
        requestedAt: "2026-09-12T11:00:00.000Z",
      }),
      // Legacy bare native id as served.
      row("s1", 4, {
        modelRequested: "muse-ember-1.1",
        modelServed: "muse-ember-1.1",
        requestedAt: "2026-09-12T12:00:00.000Z",
        telemetry: { thinkingTokens: 50 },
      }),
      // Outside the 7-day window (now - 7d = 2026-09-06T12:00Z).
      row("s1", 5, { requestedAt: "2026-09-01T10:00:00.000Z" }),
    ]);

    const rows = handle.analytics(7, now);
    expect(rows).toHaveLength(3);

    const virtual = rows.find((r) => r.tier === "cheap" && r.provider === "deepseek");
    expect(virtual).toMatchObject({
      day: "2026-09-12",
      requests: 2,
      inputTokens: 200,
      outputTokens: 80,
      cacheReadTokens: 30,
      thinkingTokens: 40,
      toolUseCount: 3,
      avgLatencyMs: 200,
      errors: 1,
    });

    const direct = rows.find((r) => r.provider === "meta");
    expect(direct).toMatchObject({ tier: "meta.anthropic.global.muse-ember-1.1", requests: 1 });

    const legacy = rows.find((r) => r.provider === "legacy:muse-ember-1.1");
    expect(legacy).toMatchObject({ tier: "muse-ember-1.1", requests: 1, thinkingTokens: 50 });
  });

  test("days are clamped to 1..90 and a missing window yields no rows", () => {
    const handle = db();
    handle.insertTurnRows([row("s1", 1)]); // 2026-09-12T10:00:01Z
    const sameDay = new Date("2026-09-12T12:00:00.000Z");
    expect(handle.analytics(0, sameDay)).toHaveLength(1); // clamped to 1 day
    expect(handle.analytics(9999, sameDay)).toHaveLength(1); // clamped to 90 days
    expect(handle.analytics(Number.NaN, new Date("2030-01-01T00:00:00.000Z"))).toEqual([]);
  });
});

/* ------------------------------- metrics ------------------------------- */

describe("MetricsRegistry", () => {
  test("renders HELP/TYPE + counters with bounded, escaped labels", () => {
    const registry = new MetricsRegistry();
    registry.observeTurn({
      provider: "meta",
      model: 'meta.anthropic.global.muse-"ember"',
      status: 200,
      inputTokens: 16,
      outputTokens: 59,
      cacheReadTokens: 0,
      thinkingTokens: 50,
      latencyMs: 123,
      failoverAttempts: 2,
    });
    registry.observeRequest({ provider: "meta", model: "x", status: 429, latencyMs: 5 });
    const text = registry.render(3);
    expect(text).toContain("# HELP ccpp_requests_total");
    expect(text).toContain("# TYPE ccpp_requests_total counter");
    expect(text).toContain(
      'ccpp_requests_total{provider="meta",model="meta.anthropic.global.muse-\\"ember\\"",status="200"} 1',
    );
    expect(text).toContain('ccpp_requests_total{provider="meta",model="x",status="429"} 1');
    expect(text).toContain(
      'ccpp_tokens_thinking_total{provider="meta",model="meta.anthropic.global.muse-\\"ember\\""} 50',
    );
    expect(text).toContain(
      'ccpp_failover_attempts_total{provider="meta",model="meta.anthropic.global.muse-\\"ember\\""} 2',
    );
    expect(text).toContain("ccpp_request_latency_ms_sum 128");
    expect(text).toContain("ccpp_request_latency_ms_count 2");
    expect(text).toContain("ccpp_cooldown_keys 3");
    expect(text.endsWith("\n")).toBe(true);
  });

  test("reset zeroes everything; unknown labels for absent provider/model", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ status: 500 });
    expect(registry.render()).toContain(
      'ccpp_requests_total{provider="unknown",model="unknown",status="500"} 1',
    );
    registry.reset();
    expect(registry.render()).not.toContain('status="500"');
    expect(registry.render()).toContain("ccpp_request_latency_ms_count 0");
  });

  test("captured turns feed the process registry (capture seam)", async () => {
    resetMetricsRegistryForTests();
    const rec: Recorded = { turns: [] };
    const resp = new Response(readFixtureText("meta-messages.json"), {
      headers: { "content-type": "application/json" },
    });
    const out = captureTurn(stubStore(rec), ctx({ failoverAttempts: 1 }), resp);
    await out.json();
    await flush();
    // Imported lazily via the module singleton the capture seam writes to.
    const { metricsRegistry } = await import("../src/logging/metrics.ts");
    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_tokens_thinking_total{provider="meta",model="meta.anthropic.global.muse-ember-1.1"} 50',
    );
    expect(text).toContain('ccpp_failover_attempts_total{provider="meta"');
    expect(text).toContain('status="200"} 1');
    resetMetricsRegistryForTests();
  });
});
