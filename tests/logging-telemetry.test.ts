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
import type { TurnOptimizerStats } from "../src/logging/log-types.ts";
import {
  MAX_KEY_TIER_LABELS,
  MAX_MODEL_LABELS,
  MetricsRegistry,
  resetMetricsRegistryForTests,
} from "../src/logging/metrics.ts";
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
      capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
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

describe("turn_optimizer table", () => {
  const activePruned = {
    arm: "active" as const,
    triggered: true,
    estimatedTokens: 160_000,
    bytesBefore: 300_000,
    bytesAfter: 240_000,
    thinkingBlocksRemoved: 7,
    toolResultsPruned: 3,
    frontier: 42,
  };
  const control = {
    arm: "control" as const,
    triggered: false,
    estimatedTokens: 160_000,
    bytesBefore: 300_000,
    bytesAfter: 300_000,
    thinkingBlocksRemoved: 0,
    toolResultsPruned: 0,
    frontier: 0,
  };

  test("round-trips through insertTurnRows + getTurnOptimizer; no stats -> no row", () => {
    const handle = db();
    const result = handle.insertTurnRows([
      row("s1", 1, { optimizer: activePruned }),
      row("s1", 2, { optimizer: control }),
      row("s1", 3), // optimizer disabled -> no row
    ]);
    const [id1, id2, id3] = result.ids;
    const first = handle.getTurnOptimizer(id1 ?? -1);
    expect(first).toMatchObject(activePruned);
    expect(first?.turnId).toBe(id1);
    const second = handle.getTurnOptimizer(id2 ?? -1);
    expect(second).toMatchObject(control);
    expect(second?.turnId).toBe(id2);
    expect(handle.getTurnOptimizer(id3 ?? -1)).toBeNull();
    expect(handle.getTurnOptimizer(9999)).toBeNull();
  });

  test("opens a pre-optimizer index.db: table created on open, legacy turns intact", () => {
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

    const handle = db(); // must not throw; creates turn_optimizer (+ turn_telemetry)
    const turn = handle.getTurn("old", 1);
    expect(turn?.inputTokens).toBe(3);
    expect(handle.getTurnOptimizer(turn?.turnId ?? -1)).toBeNull();

    // New writes carry an optimizer row into the same (old) database.
    handle.insertTurnRows([row("old", 2, { optimizer: activePruned })]);
    const written = handle.getTurn("old", 2);
    expect(handle.getTurnOptimizer(written?.turnId ?? -1)).toMatchObject({
      arm: "active",
      triggered: true,
      bytesBefore: 300_000,
      frontier: 42,
    });
  });

  test("LogStore inline-writer round-trip: the serving attempt's stats land beside the turn", async () => {
    const config: LoggingConfig = {
      enabled: true,
      dir: root,
      systemDir: "system",
      sessionDir: "sessions",
      captureTimeoutMs: 120_000,
      compression: { enabled: false, minAgeMinutes: 10 },
      capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
      retentionDays: 30,
      maxTurnBytes: 8 * 1024 * 1024,
      inFlightBudgetBytes: 256 * 1024 * 1024,
      indexFlushMs: 60_000,
      zstdLevel: 3,
    };
    const store = new LogStore(config, { writerMode: "inline" });
    const now = new Date().toISOString();
    const base: TurnRecord = {
      sessionId: "opt1",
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
      requestedAt: now,
      respondedAt: now,
    };
    await store.recordTurn({ ...base, optimizer: control });
    await store.recordTurn({
      ...base,
      sessionId: "opt2",
      optimizer: { ...activePruned, estimatedTokens: 1 },
    });
    await store.recordTurn({ ...base, sessionId: "opt3" }); // disabled: no row
    await store.flush();
    const arms = await store.optimizerAnalytics(7);
    expect(arms.arms).toHaveLength(2);
    const active = arms.arms.find((a) => a.arm === "active");
    const ctl = arms.arms.find((a) => a.arm === "control");
    expect(active).toMatchObject({
      requests: 1,
      triggered: 1,
      pruned: 1,
      bytesBefore: 300_000,
      bytesAfter: 240_000,
    });
    expect(ctl).toMatchObject({
      requests: 1,
      triggered: 0,
      pruned: 0,
      bytesBefore: 300_000,
      bytesAfter: 300_000,
    });

    // Per-turn readback through the store, keyed by turn_id.
    const turns = await store.listTurns("opt1");
    expect(await store.getTurnOptimizer(turns[0]?.turnId ?? -1)).toMatchObject({
      arm: "control",
      triggered: false,
    });
    expect(await store.optimizerAnalytics(7)).toEqual(arms);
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

  test("window aligns to UTC day boundaries matching the day buckets", () => {
    const handle = db();
    handle.insertTurnRows([
      row("s1", 1, { requestedAt: "2026-09-06T23:59:59.999Z" }), // just before window
      row("s1", 2, { requestedAt: "2026-09-07T00:00:00.000Z" }), // first included instant
      row("s1", 3, { requestedAt: "2026-09-13T11:59:59.000Z" }),
    ]);
    // 7 days at 2026-09-13 => UTC days 09-07 .. 09-13 inclusive.
    const rows = handle.analytics(7, new Date("2026-09-13T23:30:00.000Z"));
    expect(rows.map((r) => r.day)).toEqual(["2026-09-07", "2026-09-13"]);
    // 1 day at 00:30Z covers the whole current UTC day, not now-24h.
    const today = handle.analytics(1, new Date("2026-09-13T00:30:00.000Z"));
    expect(today.map((r) => r.day)).toEqual(["2026-09-13"]);
    // Invalid `now` falls back to the clock instead of throwing.
    expect(handle.analytics(1, new Date("not-a-date"))).toBeInstanceOf(Array);
  });

  test("empty ids are unknown; canonical providers require a known second-segment backend", () => {
    const handle = db();
    const day = "2026-09-12";
    handle.insertTurnRows([
      row("s1", 1, {
        modelRequested: "",
        modelServed: "",
        requestedAt: `${day}T10:00:01.000Z`,
      }),
      row("s1", 2, {
        modelRequested: "   ",
        modelServed: "   ",
        requestedAt: `${day}T10:00:02.000Z`,
      }),
      row("s1", 3, {
        modelRequested: null,
        modelServed: null,
        requestedAt: `${day}T10:00:03.000Z`,
      }),
      // virtual id with an empty tier -> tier unknown
      row("s1", 4, {
        modelRequested: "virtual.anthropic.global.",
        modelServed: "meta.anthropic.global.muse",
        requestedAt: `${day}T10:00:04.000Z`,
      }),
      // every accepted canonical backend maps to its provider
      row("s1", 5, {
        modelRequested: "req-openai",
        modelServed: "prov.openai.global.x",
        requestedAt: `${day}T10:00:05.000Z`,
      }),
      row("s1", 6, {
        modelRequested: "req-converse",
        modelServed: "prov.converse.global.x",
        requestedAt: `${day}T10:00:06.000Z`,
      }),
      row("s1", 7, {
        modelRequested: "req-mantle",
        modelServed: "prov.mantle.global.x",
        requestedAt: `${day}T10:00:07.000Z`,
      }),
      // unknown backend in the second segment -> legacy, not a bogus provider
      row("s1", 8, {
        modelRequested: "req-badbackend",
        modelServed: "foo.unknown.global.x",
        requestedAt: `${day}T10:00:08.000Z`,
      }),
      // backend token in a LATER segment does not qualify
      row("s1", 9, {
        modelRequested: "req-lateseg",
        modelServed: "foo.bar.anthropic.x",
        requestedAt: `${day}T10:00:09.000Z`,
      }),
      // leading dot (empty provider) -> unknown
      row("s1", 10, {
        modelRequested: "req-leadingdot",
        modelServed: ".anthropic.global.x",
        requestedAt: `${day}T10:00:10.000Z`,
      }),
      // too few segments for the canonical shape -> legacy
      row("s1", 11, {
        modelRequested: "req-short",
        modelServed: "prov.anthropic.global",
        requestedAt: `${day}T10:00:11.000Z`,
      }),
      // bare legacy native id
      row("s1", 12, {
        modelRequested: "req-legacy",
        modelServed: "muse-ember-1.1",
        requestedAt: `${day}T10:00:12.000Z`,
      }),
      // a failed turn (error_class set) is counted in errors
      row("s1", 13, {
        modelRequested: "req-failed",
        modelServed: "prov.anthropic.global.m",
        errorClass: "rate_limit",
        requestedAt: `${day}T10:00:13.000Z`,
      }),
    ]);
    const rows = handle.analytics(7, new Date("2026-09-13T12:00:00.000Z"));
    const find = (tier: string, provider: string) =>
      rows.find((r) => r.tier === tier && r.provider === provider);
    // empty, whitespace-only and NULL requested/served collapse into one bucket
    expect(find("unknown", "unknown")).toMatchObject({ requests: 3, errors: 0 });
    expect(find("unknown", "meta")).toMatchObject({ requests: 1 });
    expect(find("req-openai", "prov")?.requests).toBe(1);
    expect(find("req-converse", "prov")?.requests).toBe(1);
    expect(find("req-mantle", "prov")?.requests).toBe(1);
    expect(find("req-badbackend", "legacy:foo.unknown.global.x")?.requests).toBe(1);
    expect(find("req-lateseg", "legacy:foo.bar.anthropic.x")?.requests).toBe(1);
    expect(find("req-leadingdot", "unknown")?.requests).toBe(1);
    expect(find("req-short", "legacy:prov.anthropic.global")?.requests).toBe(1);
    expect(find("req-legacy", "legacy:muse-ember-1.1")?.requests).toBe(1);
    expect(find("req-failed", "prov")).toMatchObject({ requests: 1, errors: 1 });
  });
});

describe("IndexDb.optimizerAnalytics", () => {
  const now = new Date("2026-09-13T12:00:00.000Z");
  const opt = (
    arm: "active" | "control",
    over: Partial<TurnOptimizerStats> = {},
  ): TurnOptimizerStats => ({
    arm,
    triggered: arm === "active",
    estimatedTokens: 160_000,
    bytesBefore: 300_000,
    bytesAfter: arm === "active" ? 240_000 : 300_000,
    thinkingBlocksRemoved: arm === "active" ? 4 : 0,
    toolResultsPruned: arm === "active" ? 2 : 0,
    frontier: arm === "active" ? 12 : 0,
    ...over,
  });

  test("one row per arm over the window: counts, pruned subset, real tokens, latency", () => {
    const handle = db();
    handle.insertTurnRows([
      // active: pruned
      row("s1", 1, { optimizer: opt("active"), latencyMs: 100 }),
      // active: triggered but nothing to remove (not pruned)
      row("s1", 2, {
        optimizer: opt("active", {
          bytesAfter: 300_000,
          thinkingBlocksRemoved: 0,
          toolResultsPruned: 0,
        }),
        latencyMs: 300,
        cacheReadTokens: 5,
      }),
      // active: below threshold
      row("s1", 3, {
        optimizer: opt("active", {
          triggered: false,
          estimatedTokens: 10_000,
          bytesBefore: 20_000,
          bytesAfter: 20_000,
          frontier: 0,
        }),
      }),
      // control x2 (one without a latency -> AVG ignores NULL)
      row("s1", 4, { optimizer: opt("control"), latencyMs: 500 }),
      row("s1", 5, { optimizer: opt("control"), latencyMs: null }),
      // no optimizer row (optimizer disabled): not part of the experiment
      row("s1", 6),
    ]);
    const { arms } = handle.optimizerAnalytics(7, now);
    expect(arms.map((a) => a.arm)).toEqual(["active", "control"]); // active before control
    expect(arms[0]).toEqual({
      arm: "active",
      requests: 3,
      triggered: 2,
      pruned: 1,
      inputTokens: 300,
      outputTokens: 120,
      cacheReadTokens: 25, // 10 (row 1) + 5 (row 2 override) + 10 (row 3)
      avgLatencyMs: 200, // (100 + 300 + 200) / 3
      avgEstimatedTokens: 110_000, // (160k + 160k + 10k) / 3
      bytesBefore: 620_000,
      bytesAfter: 560_000,
      thinkingBlocksRemoved: 8, // 4 (row 1) + 0 (row 2) + 4 (row 3 default)
      toolResultsPruned: 4, // 2 (row 1) + 0 (row 2) + 2 (row 3 default)
    });
    expect(arms[1]).toEqual({
      arm: "control",
      requests: 2,
      triggered: 0,
      pruned: 0,
      inputTokens: 200,
      outputTokens: 80,
      cacheReadTokens: 20,
      avgLatencyMs: 500, // AVG skips the NULL latency
      avgEstimatedTokens: 160_000,
      bytesBefore: 600_000,
      bytesAfter: 600_000,
      thinkingBlocksRemoved: 0,
      toolResultsPruned: 0,
    });
  });

  test("an arm whose turns all lack a latency reports avgLatencyMs 0", () => {
    const handle = db();
    handle.insertTurnRows([row("s1", 1, { optimizer: opt("control"), latencyMs: null })]);
    expect(handle.optimizerAnalytics(7, now).arms[0]?.avgLatencyMs).toBe(0);
  });

  test("same window as analytics: outside rows are excluded, clamped days, disabled = no arms", () => {
    const handle = db();
    expect(handle.optimizerAnalytics(7, now)).toEqual({ arms: [] }); // optimizer disabled deployment
    handle.insertTurnRows([
      row("s1", 1, { optimizer: opt("active") }),
      // Outside the 7-day window (now - 7d = 2026-09-06T12:00Z).
      row("s1", 2, { optimizer: opt("control"), requestedAt: "2026-09-01T10:00:00.000Z" }),
    ]);
    expect(handle.optimizerAnalytics(7, now).arms.map((a) => a.arm)).toEqual(["active"]);
    // Clamped to 90 days the old control row is inside again.
    expect(handle.optimizerAnalytics(9999, now).arms.map((a) => a.arm)).toEqual([
      "active",
      "control",
    ]);
    // Non-finite days -> 7 (default window); an invalid `now` falls back to the
    // real clock, i.e. the same window as passing `new Date()` explicitly.
    expect(handle.optimizerAnalytics(Number.NaN, new Date("2026-09-13T12:00:00.000Z"))).toEqual(
      handle.optimizerAnalytics(7, now),
    );
    expect(handle.optimizerAnalytics(7, new Date(Number.NaN))).toEqual(
      handle.optimizerAnalytics(7, new Date()),
    );
  });

  test("an unrecognized arm value crossing the SQLite boundary reads back as active", () => {
    const handle = db();
    handle.insertTurnRows([row("s1", 1, { optimizer: opt("control") })]);
    // Reach past the typed API to corrupt the label, as a hand-edited db might.
    const raw = new Database(indexPath);
    raw.run("UPDATE turn_optimizer SET arm = 'weird'");
    raw.close();
    const turns = handle.listTurns("s1");
    expect(handle.getTurnOptimizer(turns[0]?.turnId ?? -1)?.arm).toBe("active");
    expect(handle.optimizerAnalytics(7, now).arms.map((a) => a.arm)).toEqual(["active"]);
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
      keyLabel: "key-a",
      tier: "opus-like",
      inputTokens: 16,
      outputTokens: 59,
      cacheReadTokens: 0,
      thinkingTokens: 50,
      latencyMs: 123,
      ttfbMs: 42,
      failoverAttempts: 2,
    });
    registry.observeRequest({ provider: "meta", model: "x", status: 429, latencyMs: 5 });
    const text = registry.render(3);
    expect(text).toContain("# HELP ccpp_requests_total");
    expect(text).toContain("# TYPE ccpp_requests_total counter");
    expect(text).toContain(
      'ccpp_requests_total{provider="meta",model="meta.anthropic.global.muse-\\"ember\\"",status="200",key_label="key-a",tier="opus-like"} 1',
    );
    expect(text).toContain(
      'ccpp_requests_total{provider="meta",model="x",status="429",key_label="unknown",tier="direct"} 1',
    );
    expect(text).toContain(
      'ccpp_tokens_input_total{provider="meta",model="meta.anthropic.global.muse-\\"ember\\"",key_label="key-a",tier="opus-like"} 16',
    );
    expect(text).toContain(
      'ccpp_tokens_thinking_total{provider="meta",model="meta.anthropic.global.muse-\\"ember\\"",key_label="key-a",tier="opus-like"} 50',
    );
    expect(text).toContain(
      'ccpp_failover_attempts_total{provider="meta",model="meta.anthropic.global.muse-\\"ember\\""} 2',
    );
    expect(text).toContain("ccpp_request_latency_ms_sum 128");
    expect(text).toContain("ccpp_request_latency_ms_count 2");
    expect(text).toContain("ccpp_ttfb_ms_sum 42");
    expect(text).toContain("ccpp_ttfb_ms_count 1");
    expect(text).toContain("ccpp_cooldown_keys 3");
    expect(text.endsWith("\n")).toBe(true);
  });

  test("reset zeroes everything; unknown labels for absent provider/model", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ status: 500 });
    expect(registry.render()).toContain(
      'ccpp_requests_total{provider="unknown",model="unknown",status="500",key_label="unknown",tier="direct"} 1',
    );
    registry.reset();
    expect(registry.render()).not.toContain('status="500"');
    expect(registry.render()).toContain("ccpp_request_latency_ms_count 0");
    expect(registry.render()).toContain("ccpp_ttfb_ms_sum 0");
    expect(registry.render()).toContain("ccpp_ttfb_ms_count 0");
  });

  test("key_label/tier default to unknown/direct when absent or empty", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ provider: "p", model: "m", status: 200 });
    registry.observeTurn({
      provider: "p",
      model: "m",
      status: 200,
      keyLabel: "",
      tier: "",
    });
    const text = registry.render();
    expect(text).toContain(
      'ccpp_requests_total{provider="p",model="m",status="200",key_label="unknown",tier="direct"} 2',
    );
    expect(text).toContain(
      'ccpp_tokens_input_total{provider="p",model="m",key_label="unknown",tier="direct"} 0',
    );
  });

  test("key_label/tier are sanitized, escaped and length-bounded", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({
      provider: "p",
      model: "quoted",
      status: 200,
      keyLabel: 'k"q',
      tier: "t\\s",
    });
    registry.observeRequest({
      provider: "p",
      model: "ctrl",
      status: 200,
      keyLabel: "k\nl\tm",
      tier: "t".repeat(300),
    });
    const text = registry.render();
    const lines = text.split("\n").filter((l) => l.startsWith("ccpp_requests_total{"));
    expect(lines).toContain(
      'ccpp_requests_total{provider="p",model="quoted",status="200",key_label="k\\"q",tier="t\\\\s"} 1',
    );
    const ctrlLine = lines.find((l) => l.includes('model="ctrl"')) ?? "";
    expect(ctrlLine).toContain('key_label="k_l_m"');
    const tierMatch = /tier="([^"]*)"/.exec(ctrlLine);
    expect(tierMatch?.[1]?.length).toBe(128);
  });

  test("ttfb count/sum skip absent, non-finite and negative values; zero counts", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ provider: "p", model: "m", status: 200 });
    registry.observeRequest({ provider: "p", model: "m", status: 200, ttfbMs: Number.NaN });
    registry.observeRequest({
      provider: "p",
      model: "m",
      status: 200,
      ttfbMs: Number.POSITIVE_INFINITY,
    });
    registry.observeRequest({ provider: "p", model: "m", status: 200, ttfbMs: -3 });
    let text = registry.render();
    expect(text).toContain("ccpp_ttfb_ms_sum 0");
    expect(text).toContain("ccpp_ttfb_ms_count 0");
    registry.observeRequest({ provider: "p", model: "m", status: 200, ttfbMs: 0 });
    registry.observeRequest({ provider: "p", model: "m", status: 200, ttfbMs: 12.5 });
    text = registry.render();
    expect(text).toContain("ccpp_ttfb_ms_sum 12.5");
    expect(text).toContain("ccpp_ttfb_ms_count 2");
    expect(text).toContain("# HELP ccpp_ttfb_ms_sum");
    expect(text).toContain("# TYPE ccpp_ttfb_ms_sum counter");
    expect(text).toContain("# HELP ccpp_ttfb_ms_count");
    expect(text).toContain("# TYPE ccpp_ttfb_ms_count counter");
    registry.reset();
    text = registry.render();
    expect(text).toContain("ccpp_ttfb_ms_sum 0");
    expect(text).toContain("ccpp_ttfb_ms_count 0");
  });

  test("latency count/sum skip absent, non-finite and negative latencies", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ provider: "p", model: "m", status: 500 });
    registry.observeRequest({ provider: "p", model: "m", status: 500, latencyMs: Number.NaN });
    registry.observeRequest({ provider: "p", model: "m", status: 500, latencyMs: -5 });
    let text = registry.render();
    expect(text).toContain("ccpp_request_latency_ms_sum 0");
    expect(text).toContain("ccpp_request_latency_ms_count 0");
    // A real 0ms observation IS counted; subsequent observations accumulate.
    registry.observeRequest({ provider: "p", model: "m", status: 200, latencyMs: 0 });
    registry.observeRequest({ provider: "p", model: "m", status: 200, latencyMs: 12.5 });
    text = registry.render();
    expect(text).toContain("ccpp_request_latency_ms_sum 12.5");
    expect(text).toContain("ccpp_request_latency_ms_count 2");
  });

  test("caps distinct label tuples; overflow collapses to the 'other' bucket", () => {
    const registry = new MetricsRegistry();
    const total = MAX_MODEL_LABELS + 50;
    for (let i = 0; i < total; i++) {
      registry.observeTurn({
        provider: `prov-${i}`,
        model: `model-${i}`,
        status: 404,
        inputTokens: 1,
        outputTokens: 1,
        failoverAttempts: 1,
      });
    }
    // An already-admitted pair keeps its own label after the cap is reached.
    registry.observeRequest({ provider: "prov-0", model: "model-0", status: 404 });
    const text = registry.render();
    const requestLines = text.split("\n").filter((l) => l.startsWith("ccpp_requests_total{"));
    expect(requestLines).toHaveLength(MAX_MODEL_LABELS);
    expect(requestLines).toContain(
      'ccpp_requests_total{provider="prov-0",model="model-0",status="404",key_label="unknown",tier="direct"} 2',
    );
    const overflowCount = total - (MAX_MODEL_LABELS - 1);
    const overflowLine = requestLines.find((l) => l.includes('model="other"'));
    expect(overflowLine).toBe(
      `ccpp_requests_total{provider="other",model="other",status="404",key_label="unknown",tier="direct"} ${overflowCount}`,
    );
    // Token and failover families share the same admission decision/cap.
    expect(text.split("\n").filter((l) => l.startsWith("ccpp_tokens_input_total{"))).toHaveLength(
      MAX_MODEL_LABELS,
    );
    expect(
      text.split("\n").filter((l) => l.startsWith("ccpp_failover_attempts_total{")),
    ).toHaveLength(MAX_MODEL_LABELS);
    // reset clears the admitted-label set too.
    registry.reset();
    registry.observeTurn({ provider: "p", model: "m", status: 200 });
    expect(registry.render()).not.toContain('model="other"');
  });

  test("caps distinct (key_label, tier) pairs at 100 shared across families; overflow is other/other", () => {
    expect(MAX_KEY_TIER_LABELS).toBe(100);
    const registry = new MetricsRegistry();
    const total = MAX_KEY_TIER_LABELS + 30;
    for (let i = 0; i < total; i++) {
      registry.observeTurn({
        provider: "p",
        model: "m",
        status: 200,
        keyLabel: `key-${i}`,
        tier: "tier-a",
        inputTokens: 1,
      });
    }
    // An already-admitted pair keeps its own labels after the cap is reached.
    registry.observeRequest({
      provider: "p",
      model: "m",
      status: 200,
      keyLabel: "key-0",
      tier: "tier-a",
    });
    const text = registry.render();
    const requestLines = text.split("\n").filter((l) => l.startsWith("ccpp_requests_total{"));
    expect(requestLines).toHaveLength(MAX_KEY_TIER_LABELS);
    expect(requestLines).toContain(
      'ccpp_requests_total{provider="p",model="m",status="200",key_label="key-0",tier="tier-a"} 2',
    );
    const overflowCount = total - (MAX_KEY_TIER_LABELS - 1);
    expect(requestLines.find((l) => l.includes('key_label="other"'))).toBe(
      `ccpp_requests_total{provider="p",model="m",status="200",key_label="other",tier="other"} ${overflowCount}`,
    );
    const tokenLines = text.split("\n").filter((l) => l.startsWith("ccpp_tokens_input_total{"));
    expect(tokenLines).toHaveLength(MAX_KEY_TIER_LABELS);
    expect(tokenLines).toContain(
      'ccpp_tokens_input_total{provider="p",model="m",key_label="key-0",tier="tier-a"} 1',
    );
    expect(tokenLines.find((l) => l.includes('key_label="other"'))).toBe(
      `ccpp_tokens_input_total{provider="p",model="m",key_label="other",tier="other"} ${overflowCount}`,
    );
  });

  test("token-only traffic shares the 100-pair (key_label, tier) admission cap", () => {
    const registry = new MetricsRegistry();
    const total = MAX_KEY_TIER_LABELS + 5;
    for (let i = 0; i < total; i++) {
      registry.observeTokens({
        provider: "p",
        model: "m",
        keyLabel: `key-${i}`,
        tier: "direct",
        inputTokens: 2,
      });
    }
    const text = registry.render();
    expect(text).not.toContain("ccpp_requests_total{");
    const tokenLines = text.split("\n").filter((l) => l.startsWith("ccpp_tokens_input_total{"));
    expect(tokenLines).toHaveLength(MAX_KEY_TIER_LABELS);
    expect(tokenLines.find((l) => l.includes('key_label="other"'))).toBe(
      `ccpp_tokens_input_total{provider="p",model="m",key_label="other",tier="other"} ${(total - (MAX_KEY_TIER_LABELS - 1)) * 2}`,
    );
  });

  test("(key_label, tier) admission is shared: request-only pairs are reused by tokens", () => {
    const registry = new MetricsRegistry();
    // 99 failure-path (request-only) pairs fill the shared real-pair budget.
    for (let i = 0; i < MAX_KEY_TIER_LABELS - 1; i++) {
      registry.observeRequest({
        provider: "p",
        model: "m",
        status: 503,
        keyLabel: `key-${i}`,
        tier: "direct",
      });
    }
    // A pair admitted via the request family is reused (real labels) by tokens.
    registry.observeTokens({
      provider: "p",
      model: "m",
      keyLabel: "key-0",
      tier: "direct",
      inputTokens: 2,
    });
    // A new pair past the cap collapses consistently in BOTH families.
    registry.observeTurn({
      provider: "p",
      model: "m",
      status: 200,
      keyLabel: "key-new",
      tier: "direct",
      inputTokens: 3,
    });
    const text = registry.render();
    const requestLines = text.split("\n").filter((l) => l.startsWith("ccpp_requests_total{"));
    // 99 failure pairs + 1 overflow series (not 100 + another family's 100).
    expect(requestLines).toHaveLength(MAX_KEY_TIER_LABELS);
    expect(requestLines.filter((l) => l.includes('key_label="other"'))).toHaveLength(1);
    expect(text).toContain(
      'ccpp_requests_total{provider="p",model="m",status="200",key_label="other",tier="other"} 1',
    );
    const tokenLines = text.split("\n").filter((l) => l.startsWith("ccpp_tokens_input_total{"));
    expect(tokenLines).toHaveLength(2);
    expect(tokenLines).toContain(
      'ccpp_tokens_input_total{provider="p",model="m",key_label="key-0",tier="direct"} 2',
    );
    expect(tokenLines).toContain(
      'ccpp_tokens_input_total{provider="p",model="m",key_label="other",tier="other"} 3',
    );
    expect(tokenLines.some((l) => l.includes('key_label="key-new"'))).toBe(false);
    // reset clears the shared key/tier admission set too.
    registry.reset();
    registry.observeTurn({
      provider: "p",
      model: "m",
      status: 200,
      keyLabel: "fresh",
      tier: "direct",
      inputTokens: 1,
    });
    const after = registry.render();
    expect(after).toContain(
      'ccpp_requests_total{provider="p",model="m",status="200",key_label="fresh",tier="direct"} 1',
    );
    expect(after).toContain(
      'ccpp_tokens_input_total{provider="p",model="m",key_label="fresh",tier="direct"} 1',
    );
    expect(after).not.toContain('key_label="other"');
  });

  test("provider/model and key/tier caps combine; both dimensions can collapse", () => {
    const registry = new MetricsRegistry();
    const total = MAX_MODEL_LABELS + 30;
    for (let i = 0; i < total; i++) {
      registry.observeTurn({
        provider: `prov-${i}`,
        model: `model-${i}`,
        status: 200,
        keyLabel: `key-${i}`,
        tier: "tier-a",
        inputTokens: 1,
        failoverAttempts: 1,
      });
    }
    const text = registry.render();
    const requestLines = text.split("\n").filter((l) => l.startsWith("ccpp_requests_total{"));
    // 99 pairs admit both dimensions, 100 admit the model + key/tier overflow,
    // and the rest collapse in both dimensions into one series.
    expect(requestLines).toHaveLength(MAX_MODEL_LABELS);
    const bothOverflow = total - (MAX_MODEL_LABELS - 1);
    expect(requestLines).toContain(
      `ccpp_requests_total{provider="other",model="other",status="200",key_label="other",tier="other"} ${bothOverflow}`,
    );
    expect(requestLines).toContain(
      'ccpp_requests_total{provider="prov-150",model="model-150",status="200",key_label="other",tier="other"} 1',
    );
    expect(requestLines).toContain(
      'ccpp_requests_total{provider="prov-0",model="model-0",status="200",key_label="key-0",tier="tier-a"} 1',
    );
    const tokenLines = text.split("\n").filter((l) => l.startsWith("ccpp_tokens_input_total{"));
    expect(tokenLines).toHaveLength(MAX_MODEL_LABELS);
    expect(tokenLines).toContain(
      `ccpp_tokens_input_total{provider="other",model="other",key_label="other",tier="other"} ${bothOverflow}`,
    );
    // Failover labels stay provider/model-only and share the model-dimension cap.
    const failoverLines = text
      .split("\n")
      .filter((l) => l.startsWith("ccpp_failover_attempts_total{"));
    expect(failoverLines).toHaveLength(MAX_MODEL_LABELS);
    expect(failoverLines).toContain(
      `ccpp_failover_attempts_total{provider="other",model="other"} ${bothOverflow}`,
    );
  });

  test("sanitizes control characters and bounds label length; statuses normalize", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ provider: "p\n", model: "m".repeat(300), status: 200 });
    registry.observeRequest({ status: -1 });
    const text = registry.render();
    const line = text.split("\n").find((l) => l.startsWith("ccpp_requests_total{")) ?? "";
    expect(line).toContain('provider="p_"');
    const modelMatch = /model="([^"]*)"/.exec(line);
    expect(modelMatch?.[1]?.length).toBe(128);
    expect(text).toContain(
      'ccpp_requests_total{provider="unknown",model="unknown",status="0",key_label="unknown",tier="direct"} 1',
    );
  });

  test("captureTurn writes no metrics itself (single owner is the response observer)", async () => {
    resetMetricsRegistryForTests();
    const rec: Recorded = { turns: [] };
    const resp = new Response(readFixtureText("meta-messages.json"), {
      headers: { "content-type": "application/json" },
    });
    const out = captureTurn(stubStore(rec), ctx({ failoverAttempts: 1 }), resp);
    await out.json();
    await flush();
    // The response observer (request-metadata.ts) is the single metrics owner:
    // a standalone captureTurn call records neither requests nor tokens.
    const { metricsRegistry } = await import("../src/logging/metrics.ts");
    const text = metricsRegistry.render();
    expect(text).not.toContain("ccpp_tokens_thinking_total{");
    expect(text).not.toContain('status="200"} 1');
    resetMetricsRegistryForTests();
  });

  test("captured turn body carries cacheCreationTokens (schema-free usage field)", async () => {
    const rec: Recorded = { turns: [] };
    const body = JSON.stringify({
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 2, cache_creation_input_tokens: 7 },
    });
    const resp = new Response(body, { headers: { "content-type": "application/json" } });
    const out = captureTurn(stubStore(rec), ctx(), resp);
    await out.json();
    await flush();
    expect(rec.turns[0]?.usage.cacheCreationTokens).toBe(7);
  });
});
