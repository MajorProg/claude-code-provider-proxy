/**
 * Always-on request-metadata storage tests (R17, R10, R20).
 *
 * Covers:
 *   - the `request_metadata` schema (fresh db AND a pre-existing db, no
 *     column migration needed) with the exact spec §4.2 columns;
 *   - full round-trip of every field (incl. requested_effort/effective_effort),
 *     plus minimal required-only records (nullable columns stay NULL);
 *   - INSERT OR REPLACE upsert idempotence;
 *   - days window, key/tier filters, deterministic ordering, limit/offset and
 *     the full-window total;
 *   - aggregation by (caller_key_label, tier) incl. averages, errors and the
 *     distinct effort summary;
 *   - retention pruning via cutoff;
 *   - the writer job union: InlineWriter and WorkerWriter both commit metadata
 *     jobs in the same batched transaction as turns, never shed metadata under
 *     body-budget pressure, are bounded by the queue-depth cap with a warn,
 *     and flush on close;
 *   - retention sweep in WriterCore prunes metadata alongside bodies (0 keeps);
 *   - the LogStore facade: enqueue/read/summary, disabled no-op, teardown drop,
 *     enqueue/read failure swallowing;
 *   - spooling + replay of failed metadata writes.
 *
 * Hermetic: temp directories only, never the repo `./logs`.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggingConfig } from "../src/config.ts";
import { IndexDb, type TurnRow } from "../src/logging/index-db.ts";
import { LogStore } from "../src/logging/log-store.ts";
import type {
  RequestMetadataRecord,
  RequestMetadataRow,
  WriterConfig,
  WriterJob,
} from "../src/logging/log-types.ts";
import { InlineWriter, WorkerWriter } from "../src/logging/writer.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-logging-metadata-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writerConfig(over: Partial<WriterConfig> = {}): WriterConfig {
  return {
    dir: root,
    sessionDir: "sessions",
    indexPath: join(root, "index.db"),
    retentionDays: 30,
    maxTurnBytes: 8 * 1024 * 1024,
    inFlightBudgetBytes: 256 * 1024 * 1024,
    // Large enough that the batch only commits when we flush explicitly.
    indexFlushMs: 60_000,
    zstdLevel: 3,
    compress: false,
    ...over,
  };
}

function logConfig(over: Partial<LoggingConfig> = {}): LoggingConfig {
  return {
    enabled: true,
    dir: root,
    systemDir: "system",
    sessionDir: "sessions",
    captureTimeoutMs: 120_000,
    compression: { enabled: false, minAgeMinutes: 10 },
    capture: { systemPrompts: false, chatTurns: false, upstreamErrors: false },
    retentionDays: 30,
    maxTurnBytes: 8 * 1024 * 1024,
    inFlightBudgetBytes: 256 * 1024 * 1024,
    indexFlushMs: 60_000,
    zstdLevel: 3,
    ...over,
  };
}

function meta(over: Partial<RequestMetadataRecord> = {}): RequestMetadataRecord {
  return {
    requestId: "req-1",
    requestedAt: "2026-12-30T10:00:00.000Z",
    callerKeyLabel: "inference-key",
    modelRequested: "virtual.anthropic.global.opus-like",
    failoverAttempts: 0,
    ...over,
  };
}

/** Every field populated — proves the column mapping is exhaustive. */
const FULL: RequestMetadataRecord = {
  requestId: "req-full",
  requestedAt: "2026-12-30T10:00:00.000Z",
  respondedAt: "2026-12-30T10:00:02.500Z",
  sessionId: "sess-1",
  callerKeyLabel: "inference-key",
  servingKeyLabel: "zai/key-2",
  modelRequested: "virtual.anthropic.global.opus-like",
  modelServed: "zai.anthropic.global.model-x",
  provider: "zai",
  tier: "opus-like",
  status: 200,
  errorClass: null,
  requestedEffort: "high",
  effectiveEffort: "max",
  inputTokens: 1200,
  outputTokens: 345,
  cacheReadTokens: 100,
  cacheCreationTokens: 50,
  thinkingTokens: 77,
  estimatedInputTokens: 1400,
  exactInputTokens: 1399,
  ttfbMs: 420,
  latencyMs: 2500,
  failoverAttempts: 2,
  streamed: true,
  backend: "anthropic",
  translationPath: "passthrough",
};

const EXPECTED_FULL: RequestMetadataRow = {
  requestId: "req-full",
  requestedAt: "2026-12-30T10:00:00.000Z",
  respondedAt: "2026-12-30T10:00:02.500Z",
  sessionId: "sess-1",
  callerKeyLabel: "inference-key",
  servingKeyLabel: "zai/key-2",
  modelRequested: "virtual.anthropic.global.opus-like",
  modelServed: "zai.anthropic.global.model-x",
  provider: "zai",
  tier: "opus-like",
  status: 200,
  errorClass: null,
  requestedEffort: "high",
  effectiveEffort: "max",
  inputTokens: 1200,
  outputTokens: 345,
  cacheReadTokens: 100,
  cacheCreationTokens: 50,
  thinkingTokens: 77,
  estimatedInputTokens: 1400,
  exactInputTokens: 1399,
  ttfbMs: 420,
  latencyMs: 2500,
  failoverAttempts: 2,
  streamed: true,
  backend: "anthropic",
  translationPath: "passthrough",
};

const EXPECTED_MINIMAL: RequestMetadataRow = {
  requestId: "req-min",
  requestedAt: "2026-12-30T12:00:00.000Z",
  respondedAt: null,
  sessionId: null,
  callerKeyLabel: "key-a",
  servingKeyLabel: null,
  modelRequested: "direct-model",
  modelServed: null,
  provider: null,
  tier: null,
  status: null,
  errorClass: null,
  requestedEffort: null,
  effectiveEffort: null,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheCreationTokens: null,
  thinkingTokens: null,
  estimatedInputTokens: null,
  exactInputTokens: null,
  ttfbMs: null,
  latencyMs: null,
  failoverAttempts: 0,
  streamed: null,
  backend: null,
  translationPath: null,
};

function reader(): IndexDb {
  return new IndexDb(join(root, "index.db"), { spoolPath: "" });
}

function turnRow(sessionId: string, seq: number): TurnRow {
  return {
    sessionId,
    seq,
    requestedAt: "2026-12-30T10:00:00.000Z",
    respondedAt: "2026-12-30T10:00:01.000Z",
    modelServed: "m",
  };
}

function metadataJob(record: RequestMetadataRecord): WriterJob {
  return { kind: "metadata", record };
}

/** A minimal turn job (the body is shed at cap or written; not the focus here). */
function turnJob(turnId: string): WriterJob {
  return {
    kind: "turn",
    turn: {
      sessionId: turnId,
      canonicalModel: "bedrock.converse.global.model-x",
      invocationModel: "model-x",
      backend: "converse",
      translationPath: "converse",
      streamed: false,
      systemHash: null,
      messages: [{ role: "user", content: "hello" }],
      responseContent: [{ type: "text", text: "hi" }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      requestedAt: "2026-12-30T10:00:00.000Z",
      respondedAt: "2026-12-30T10:00:01.000Z",
    },
    seq: 1,
    promptSurface: null,
    bodyState: "full",
    failoverEvents: [],
  };
}

/* ================================================================== *
 * 1. IndexDb: schema, round-trip, upsert, filters, summary, prune
 * ================================================================== */

describe("IndexDb: request_metadata schema", () => {
  test("fresh db creates the exact spec §4.2 table and columns", () => {
    const indexPath = join(root, "fresh.db");
    const idx = new IndexDb(indexPath, { spoolPath: "" });
    idx.close();

    const raw = new Database(indexPath);
    try {
      const found = raw
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'request_metadata'")
        .get() as { name: string } | null;
      expect(found?.name).toBe("request_metadata");
      const cols = raw.query("PRAGMA table_info(request_metadata)").all() as {
        name: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }[];
      expect(cols.map((c) => c.name)).toEqual([
        "request_id",
        "requested_at",
        "responded_at",
        "session_id",
        "caller_key_label",
        "serving_key_label",
        "model_requested",
        "model_served",
        "provider",
        "tier",
        "status",
        "error_class",
        "requested_effort",
        "effective_effort",
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cache_creation_tokens",
        "thinking_tokens",
        "estimated_input_tokens",
        "exact_input_tokens",
        "ttfb_ms",
        "latency_ms",
        "failover_attempts",
        "streamed",
        "backend",
        "translation_path",
      ]);
      const byName = new Map(cols.map((c) => [c.name, c]));
      expect(byName.get("request_id")?.pk).toBe(1);
      expect(byName.get("requested_at")?.notnull).toBe(1);
      expect(byName.get("caller_key_label")?.notnull).toBe(1);
      expect(byName.get("model_requested")?.notnull).toBe(1);
      expect(byName.get("failover_attempts")?.notnull).toBe(1);
      expect(byName.get("failover_attempts")?.dflt_value).toBe("0");
    } finally {
      raw.close();
    }
  });

  test("a pre-existing db (no request_metadata table) gains it on open, no migration", () => {
    const indexPath = join(root, "legacy.db");
    // Simulate a database created before this table existed: only the legacy
    // `turns` table (with the columns the schema's indexes touch).
    const legacy = new Database(indexPath);
    legacy.run(`CREATE TABLE turns (
      turn_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      requested_at TEXT NOT NULL,
      prompt_version TEXT,
      model_served TEXT
    )`);
    legacy.run(
      "INSERT INTO turns (session_id, seq, requested_at) VALUES ('old', 1, '2026-01-01T00:00:00.000Z')",
    );
    legacy.close();

    const idx = new IndexDb(indexPath, { spoolPath: "" });
    idx.insertRequestMetadata(meta({ requestId: "after-upgrade" }));
    const listed = idx.listRequestMetadata({
      days: 90,
      limit: 10,
      offset: 0,
    });
    expect(listed.total).toBe(1);
    expect(listed.rows[0]?.requestId).toBe("after-upgrade");
    idx.close();
  });
});

describe("IndexDb: request_metadata round-trip + upsert", () => {
  test("inserts and reads back every field (incl. requested/effective effort)", () => {
    const idx = new IndexDb(":memory:");
    idx.insertRequestMetadata(FULL);
    const listed = idx.listRequestMetadata({
      days: 90,
      limit: 10,
      offset: 0,
    });
    expect(listed.total).toBe(1);
    expect(listed.rows).toEqual([EXPECTED_FULL]);

    // Error class round-trips through the ErrorClass union.
    idx.insertRequestMetadata(
      meta({
        requestId: "req-err",
        status: 429,
        errorClass: "rate_limit",
        streamed: false,
      }),
    );
    const errRows = idx.listRequestMetadata({
      days: 90,
      limit: 10,
      offset: 0,
      keyLabel: "inference-key",
    }).rows;
    expect(errRows.find((r) => r.requestId === "req-err")?.errorClass).toBe("rate_limit");
    expect(errRows.find((r) => r.requestId === "req-err")?.streamed).toBe(false);
    idx.close();
  });

  test("a required-only record stores NULL for every nullable column", () => {
    const idx = new IndexDb(":memory:");
    idx.insertRequestMetadata({
      requestId: "req-min",
      requestedAt: "2026-12-30T12:00:00.000Z",
      callerKeyLabel: "key-a",
      modelRequested: "direct-model",
      failoverAttempts: 0,
    });
    const listed = idx.listRequestMetadata({ days: 7, limit: 10, offset: 0 });
    expect(listed.rows).toEqual([EXPECTED_MINIMAL]);
    idx.close();
  });

  test("INSERT OR REPLACE upsert is idempotent: the same request_id replaces the row", () => {
    const idx = new IndexDb(":memory:");
    idx.insertRequestMetadata(
      meta({ requestId: "same", status: 200, inputTokens: 10, modelServed: "a" }),
    );
    idx.insertRequestMetadata(
      meta({
        requestId: "same",
        status: 500,
        errorClass: "network",
        inputTokens: 999,
        modelServed: "b",
        failoverAttempts: 3,
      }),
    );
    const listed = idx.listRequestMetadata({ days: 7, limit: 10, offset: 0 });
    expect(listed.total).toBe(1);
    const row = listed.rows[0];
    expect(row?.status).toBe(500);
    expect(row?.errorClass).toBe("network");
    expect(row?.inputTokens).toBe(999);
    expect(row?.modelServed).toBe("b");
    expect(row?.failoverAttempts).toBe(3);
    idx.close();
  });
});

describe("IndexDb: request_metadata list filters, window, order, pagination", () => {
  const NOW = new Date("2026-12-30T12:00:00.000Z");

  function seed(idx: IndexDb): void {
    idx.insertRequestMetadata(
      meta({
        requestId: "r1",
        requestedAt: "2026-12-30T09:00:00.000Z",
        callerKeyLabel: "key-a",
        tier: "t1",
      }),
    );
    idx.insertRequestMetadata(
      meta({
        requestId: "r2",
        requestedAt: "2026-12-30T11:00:00.000Z",
        callerKeyLabel: "key-a",
        tier: "t1",
      }),
    );
    idx.insertRequestMetadata(
      meta({
        requestId: "r3",
        requestedAt: "2026-12-30T10:00:00.000Z",
        callerKeyLabel: "key-b",
        tier: "t2",
      }),
    );
    idx.insertRequestMetadata(
      meta({
        requestId: "r4",
        requestedAt: "2026-12-28T10:00:00.000Z",
        callerKeyLabel: "key-a",
        modelRequested: "direct-model",
      }),
    );
    idx.insertRequestMetadata(
      meta({
        requestId: "r-old",
        requestedAt: "2026-12-23T23:59:59.999Z",
        callerKeyLabel: "key-a",
        tier: "t1",
      }),
    );
  }

  test("days window excludes rows before the UTC-day-aligned cutoff; newest first", () => {
    const idx = new IndexDb(":memory:");
    seed(idx);
    const listed = idx.listRequestMetadata({ days: 7, limit: 10, offset: 0 }, NOW);
    expect(listed.total).toBe(4);
    expect(listed.rows.map((r) => r.requestId)).toEqual(["r2", "r3", "r1", "r4"]);
    idx.close();
  });

  test("requested_at ties break deterministically by request_id ascending", () => {
    const idx = new IndexDb(":memory:");
    const same = "2026-12-30T10:00:00.000Z";
    idx.insertRequestMetadata(meta({ requestId: "b", requestedAt: same }));
    idx.insertRequestMetadata(meta({ requestId: "a", requestedAt: same }));
    const listed = idx.listRequestMetadata({ days: 7, limit: 10, offset: 0 }, NOW);
    expect(listed.rows.map((r) => r.requestId)).toEqual(["a", "b"]);
    idx.close();
  });

  test("keyLabel and tier filters are exact and combinable; total follows the filters", () => {
    const idx = new IndexDb(":memory:");
    seed(idx);
    const byKey = idx.listRequestMetadata(
      { days: 7, limit: 10, offset: 0, keyLabel: "key-a" },
      NOW,
    );
    expect(byKey.total).toBe(3);
    expect(byKey.rows.map((r) => r.requestId)).toEqual(["r2", "r1", "r4"]);

    const byTier = idx.listRequestMetadata({ days: 7, limit: 10, offset: 0, tier: "t1" }, NOW);
    expect(byTier.total).toBe(2);
    expect(byTier.rows.map((r) => r.requestId)).toEqual(["r2", "r1"]);

    const both = idx.listRequestMetadata(
      { days: 7, limit: 10, offset: 0, keyLabel: "key-a", tier: "t1" },
      NOW,
    );
    expect(both.total).toBe(2);

    const none = idx.listRequestMetadata(
      { days: 7, limit: 10, offset: 0, keyLabel: "missing" },
      NOW,
    );
    expect(none).toEqual({ rows: [], total: 0 });
    idx.close();
  });

  test("limit/offset paginate rows while total stays the full window count", () => {
    const idx = new IndexDb(":memory:");
    seed(idx);
    const page1 = idx.listRequestMetadata({ days: 7, limit: 2, offset: 0 }, NOW);
    expect(page1.total).toBe(4);
    expect(page1.rows.map((r) => r.requestId)).toEqual(["r2", "r3"]);

    const page2 = idx.listRequestMetadata({ days: 7, limit: 2, offset: 2 }, NOW);
    expect(page2.total).toBe(4);
    expect(page2.rows.map((r) => r.requestId)).toEqual(["r1", "r4"]);

    const none = idx.listRequestMetadata({ days: 7, limit: 0, offset: 0 }, NOW);
    expect(none.total).toBe(4);
    expect(none.rows).toEqual([]);

    const past = idx.listRequestMetadata({ days: 7, limit: 10, offset: 99 }, NOW);
    expect(past.total).toBe(4);
    expect(past.rows).toEqual([]);

    // Non-finite limit/offset fall back to the defaults (500 / 0).
    const defaults = idx.listRequestMetadata(
      { days: 7, limit: Number.NaN, offset: Number.NaN },
      NOW,
    );
    expect(defaults.total).toBe(4);
    expect(defaults.rows).toHaveLength(4);
    idx.close();
  });

  test("days clamps to the analytics window (1..90; non-finite -> 7)", () => {
    const idx = new IndexDb(":memory:");
    seed(idx);
    // days=0 clamps to 1: only today's UTC bucket (Dec 30) remains.
    const one = idx.listRequestMetadata({ days: 0, limit: 10, offset: 0 }, NOW);
    expect(one.rows.map((r) => r.requestId)).toEqual(["r2", "r3", "r1"]);
    // Non-finite days falls back to 7 (r4 inside, r-old outside).
    const fallback = idx.listRequestMetadata({ days: Number.NaN, limit: 10, offset: 0 }, NOW);
    expect(fallback.total).toBe(4);
    idx.close();
  });
});

describe("IndexDb: summarizeRequestMetadata", () => {
  const NOW = new Date("2026-12-30T12:00:00.000Z");

  function seed(idx: IndexDb): void {
    // (key-a, t1): two measured rows plus one all-null row.
    idx.insertRequestMetadata(
      meta({
        requestId: "s1",
        callerKeyLabel: "key-a",
        tier: "t1",
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 5,
        cacheCreationTokens: 7,
        thinkingTokens: 3,
        estimatedInputTokens: 120,
        ttfbMs: 100,
        status: 200,
        requestedEffort: "high",
        effectiveEffort: "max",
      }),
    );
    idx.insertRequestMetadata(
      meta({
        requestId: "s2",
        callerKeyLabel: "key-a",
        tier: "t1",
        inputTokens: 201,
        outputTokens: 20,
        cacheReadTokens: 15,
        cacheCreationTokens: 8,
        thinkingTokens: 4,
        estimatedInputTokens: 140,
        ttfbMs: 200,
        status: 429,
        errorClass: "rate_limit",
        requestedEffort: "low",
        effectiveEffort: "low",
      }),
    );
    idx.insertRequestMetadata(
      meta({
        requestId: "s3",
        callerKeyLabel: "key-a",
        tier: "t1",
        status: null,
        requestedEffort: "high",
        effectiveEffort: "max",
      }),
    );
    // (key-a, direct): every metric NULL, no efforts.
    idx.insertRequestMetadata(
      meta({
        requestId: "s4",
        callerKeyLabel: "key-a",
        modelRequested: "direct-model",
      }),
    );
    // (key-b, t2): one error row with no tokens/ttfb.
    idx.insertRequestMetadata(
      meta({
        requestId: "s5",
        callerKeyLabel: "key-b",
        tier: "t2",
        status: 500,
        errorClass: "network",
      }),
    );
    // Outside the 7-day window.
    idx.insertRequestMetadata(
      meta({
        requestId: "old",
        callerKeyLabel: "key-old",
        requestedAt: "2026-12-01T00:00:00.000Z",
        inputTokens: 99_999,
      }),
    );
  }

  test("aggregates per (caller_key_label, tier) incl. averages, errors and effort summary", () => {
    const idx = new IndexDb(":memory:");
    seed(idx);
    const rows = idx.summarizeRequestMetadata(7, {}, NOW);
    // Deterministic order: keyLabel ASC, tier ASC (SQLite NULL first).
    expect(rows.map((r) => [r.keyLabel, r.tier])).toEqual([
      ["key-a", null],
      ["key-a", "t1"],
      ["key-b", "t2"],
    ]);

    const direct = rows[0];
    expect(direct).toEqual({
      keyLabel: "key-a",
      tier: null,
      requests: 1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      thinkingTokens: 0,
      avgEstimatedInputTokens: 0,
      avgInputTokens: 0,
      avgTtfbMs: 0,
      errors: 0,
      requestedEffort: null,
      effectiveEffort: null,
    });

    const t1 = rows[1];
    expect(t1?.keyLabel).toBe("key-a");
    expect(t1?.tier).toBe("t1");
    expect(t1?.requests).toBe(3);
    expect(t1?.inputTokens).toBe(301);
    expect(t1?.outputTokens).toBe(30);
    expect(t1?.cacheReadTokens).toBe(20);
    expect(t1?.cacheCreationTokens).toBe(15);
    expect(t1?.thinkingTokens).toBe(7);
    // AVG ignores NULL rows (s3) and rounds: (120+140)/2 = 130; 301/2 = 150.5 -> 151.
    expect(t1?.avgEstimatedInputTokens).toBe(130);
    expect(t1?.avgInputTokens).toBe(151);
    expect(t1?.avgTtfbMs).toBe(150);
    // Errors mirror analytics: non-NULL error_class only.
    expect(t1?.errors).toBe(1);
    // Distinct effort values, lexicographically sorted, comma-joined.
    expect(t1?.requestedEffort).toBe("high,low");
    expect(t1?.effectiveEffort).toBe("low,max");

    const t2 = rows[2];
    expect(t2?.requests).toBe(1);
    expect(t2?.errors).toBe(1);
    expect(t2?.avgInputTokens).toBe(0);
    expect(t2?.requestedEffort).toBeNull();
    idx.close();
  });

  test("filters constrain the summary exactly like the list", () => {
    const idx = new IndexDb(":memory:");
    seed(idx);
    const byKey = idx.summarizeRequestMetadata(7, { keyLabel: "key-a" }, NOW);
    expect(byKey.map((r) => [r.keyLabel, r.tier])).toEqual([
      ["key-a", null],
      ["key-a", "t1"],
    ]);
    const byTier = idx.summarizeRequestMetadata(7, { tier: "t1" }, NOW);
    expect(byTier).toHaveLength(1);
    expect(byTier[0]?.requests).toBe(3);
    const both = idx.summarizeRequestMetadata(7, { keyLabel: "key-b", tier: "t2" }, NOW);
    expect(both).toHaveLength(1);
    const none = idx.summarizeRequestMetadata(7, { keyLabel: "missing" }, NOW);
    expect(none).toEqual([]);
    idx.close();
  });
});

describe("IndexDb: pruneRequestMetadata", () => {
  test("deletes rows strictly older than the cutoff and returns the count", () => {
    const idx = new IndexDb(":memory:");
    idx.insertRequestMetadata(
      meta({ requestId: "ancient", requestedAt: "2026-12-01T00:00:00.000Z" }),
    );
    idx.insertRequestMetadata(
      meta({ requestId: "boundary", requestedAt: "2026-12-24T00:00:00.000Z" }),
    );
    idx.insertRequestMetadata(
      meta({ requestId: "recent", requestedAt: "2026-12-30T00:00:00.000Z" }),
    );
    expect(idx.pruneRequestMetadata("2026-12-24T00:00:00.000Z")).toBe(1);
    expect(idx.pruneRequestMetadata("2026-12-24T00:00:00.000Z")).toBe(0);
    const listed = idx.listRequestMetadata({ days: 90, limit: 10, offset: 0 });
    expect(listed.rows.map((r) => r.requestId)).toEqual(["recent", "boundary"]);
    idx.close();
  });
});

describe("IndexDb: request_metadata spooling", () => {
  test("failed direct insert and batch flush spool metadata and replay on reopen", () => {
    const indexPath = join(root, "spool.db");
    const spoolPath = join(root, "spool.jsonl");

    // A closed index makes the writes throw -> both paths must spool, not throw.
    const broken = new IndexDb(indexPath, { spoolPath });
    broken.close();
    expect(() => broken.insertRequestMetadata(meta({ requestId: "spool-direct" }))).not.toThrow();
    broken.commitFlush([turnRow("s1", 1)], [], [meta({ requestId: "spool-batch" })]);

    expect(existsSync(spoolPath)).toBe(true);
    const kinds = readFileSync(spoolPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { kind: string }).kind);
    expect(kinds).toEqual(["request_metadata", "turns", "request_metadata"]);

    // Reopen: open() replays the spool, landing both metadata rows and the turn.
    const replayed = new IndexDb(indexPath, { spoolPath });
    const listed = replayed.listRequestMetadata({ days: 90, limit: 10, offset: 0 });
    expect(listed.rows.map((r) => r.requestId).sort()).toEqual(["spool-batch", "spool-direct"]);
    expect(replayed.listTurns("s1").map((t) => t.seq)).toEqual([1]);
    expect(existsSync(spoolPath)).toBe(false);
    replayed.close();
  });
});

/* ================================================================== *
 * 2. InlineWriter: metadata jobs in the mixed batch
 * ================================================================== */

describe("InlineWriter: metadata jobs", () => {
  test("metadata and turn jobs commit together in one batch transaction", async () => {
    const w = new InlineWriter(writerConfig());
    w.write(metadataJob(meta({ requestId: "m1" })));
    w.write(turnJob("s1"));
    await w.flush();

    const db = reader();
    expect(db.listRequestMetadata({ days: 7, limit: 10, offset: 0 }).rows).toHaveLength(1);
    expect(db.listTurns("s1")).toHaveLength(1);
    expect(w.stats().writtenCount).toBe(2);
    expect(w.stats().flushCount).toBe(1);
    db.close();
    await w.close();
  });

  test("duplicate request_ids across jobs replace (INSERT OR REPLACE)", async () => {
    const w = new InlineWriter(writerConfig());
    w.write(metadataJob(meta({ requestId: "dup", status: 200, inputTokens: 1 })));
    w.write(metadataJob(meta({ requestId: "dup", status: 502, inputTokens: 2 })));
    await w.flush();

    const db = reader();
    const listed = db.listRequestMetadata({ days: 7, limit: 10, offset: 0 });
    expect(listed.total).toBe(1);
    expect(listed.rows[0]?.status).toBe(502);
    expect(listed.rows[0]?.inputTokens).toBe(2);
    db.close();
    await w.close();
  });

  test("metadata never sheds under body-budget pressure (zero body bytes)", async () => {
    // A 1-byte body budget: the turn job's body exhausts it, but metadata is
    // metadata-only and must still be accepted intact.
    const w = new InlineWriter(writerConfig({ inFlightBudgetBytes: 1 }));
    w.write(turnJob("s1"));
    w.write(metadataJob(meta({ requestId: "budgeted" })));
    await w.flush();

    expect(w.stats().shedCount).toBe(0);
    const db = reader();
    expect(db.listRequestMetadata({ days: 7, limit: 10, offset: 0 }).rows[0]?.requestId).toBe(
      "budgeted",
    );
    db.close();
    await w.close();
  });

  test("close() flushes queued metadata rows (graceful shutdown)", async () => {
    const w = new InlineWriter(writerConfig());
    w.write(metadataJob(meta({ requestId: "on-close" })));
    await w.close();

    const db = reader();
    expect(db.listRequestMetadata({ days: 7, limit: 10, offset: 0 }).rows[0]?.requestId).toBe(
      "on-close",
    );
    db.close();
  });

  test("the queue depth cap drops excess metadata jobs with a warn (bounded queue)", async () => {
    const w = new InlineWriter(writerConfig());
    const N = 1024; // DEFAULT_MAX_QUEUE_DEPTH
    for (let i = 0; i < N; i += 1) {
      w.write(metadataJob(meta({ requestId: `m-${i}` })));
    }
    const before = w.stats().shedCount;
    w.write(metadataJob(meta({ requestId: "m-overflow" })));
    expect(w.stats().shedCount).toBe(before + 1);
    await w.flush();

    const db = reader();
    const listed = db.listRequestMetadata({ days: 7, limit: 5000, offset: 0 });
    expect(listed.total).toBe(N);
    expect(listed.rows.some((r) => r.requestId === "m-overflow")).toBe(false);
    db.close();
    await w.close();
  });

  test("write metadata after close is dropped without queueing", async () => {
    const w = new InlineWriter(writerConfig());
    await w.close();
    w.write(metadataJob(meta({ requestId: "after-close" })));
    expect(w.stats().queueDepth).toBe(0);
  });
});

/* ================================================================== *
 * 3. WriterCore retention sweep
 * ================================================================== */

describe("WriterCore: metadata retention sweep", () => {
  test("pruneBodies prunes old metadata rows with retentionDays and keeps recent ones", async () => {
    const w = new InlineWriter(writerConfig({ retentionDays: 1 }));
    w.write(metadataJob(meta({ requestId: "old", requestedAt: "2020-01-01T00:00:00.000Z" })));
    w.write(metadataJob(meta({ requestId: "fresh", requestedAt: new Date().toISOString() })));
    await w.flush();
    await w.pruneBodies();

    const db = reader();
    const listed = db.listRequestMetadata({ days: 90, limit: 10, offset: 0 });
    expect(listed.rows.map((r) => r.requestId)).toEqual(["fresh"]);
    db.close();
    await w.close();
  });

  test("retentionDays 0 keeps metadata forever", async () => {
    const w = new InlineWriter(writerConfig({ retentionDays: 0 }));
    // 40 days old: inside the 90-day read window, eligible for a retentionDays=1
    // sweep, but retentionDays=0 must keep it.
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    w.write(metadataJob(meta({ requestId: "old", requestedAt: old })));
    await w.flush();
    await w.pruneBodies();

    const db = reader();
    expect(db.listRequestMetadata({ days: 90, limit: 10, offset: 0 }).total).toBe(1);
    db.close();
    await w.close();
  });
});

/* ================================================================== *
 * 4. WorkerWriter: structured-clone metadata path
 * ================================================================== */

describe("WorkerWriter: metadata jobs across the thread boundary", () => {
  test("a full metadata record crosses as a structured clone and round-trips", async () => {
    const w = new WorkerWriter(writerConfig());
    w.write(metadataJob(FULL));
    await w.flush();

    expect(w.stats().writtenCount).toBe(1);
    expect(w.stats().flushCount).toBe(1);
    expect(w.stats().queueDepth).toBe(0);

    const db = reader();
    const listed = db.listRequestMetadata({ days: 7, limit: 10, offset: 0 });
    expect(listed.rows).toEqual([EXPECTED_FULL]);
    db.close();
    await w.close();
  });

  test("mixed turn + metadata jobs commit and count together", async () => {
    const w = new WorkerWriter(writerConfig());
    w.write(turnJob("s1"));
    w.write(metadataJob(meta({ requestId: "w-meta" })));
    await w.flush();

    expect(w.stats().writtenCount).toBe(2);
    const db = reader();
    expect(db.listTurns("s1")).toHaveLength(1);
    expect(db.listRequestMetadata({ days: 7, limit: 10, offset: 0 }).rows[0]?.requestId).toBe(
      "w-meta",
    );
    db.close();
    await w.close();
  });

  test("metadata is not shed when the body byte budget is exhausted", async () => {
    const w = new WorkerWriter(writerConfig({ inFlightBudgetBytes: 1 }));
    w.write(turnJob("s1"));
    w.write(metadataJob(meta({ requestId: "w-budgeted" })));
    await w.flush();

    expect(w.stats().shedCount).toBe(0);
    const db = reader();
    expect(db.listRequestMetadata({ days: 7, limit: 10, offset: 0 }).rows[0]?.requestId).toBe(
      "w-budgeted",
    );
    db.close();
    await w.close();
  });

  test("the queue depth cap drops excess metadata jobs with a warn", async () => {
    const w = new WorkerWriter(writerConfig());
    const N = 1024;
    for (let i = 0; i < N; i += 1) {
      w.write(metadataJob(meta({ requestId: `w-${i}` })));
    }
    w.write(metadataJob(meta({ requestId: "w-overflow" })));
    expect(w.stats().shedCount).toBe(1);
    await w.flush();

    const db = reader();
    const listed = db.listRequestMetadata({ days: 7, limit: 5000, offset: 0 });
    expect(listed.total).toBe(N);
    expect(listed.rows.some((r) => r.requestId === "w-overflow")).toBe(false);
    db.close();
    await w.close();
  });

  test("write metadata after close is dropped without queueing", async () => {
    const w = new WorkerWriter(writerConfig());
    await w.close();
    w.write(metadataJob(meta({ requestId: "w-after-close" })));
    expect(w.stats().queueDepth).toBe(0);
    expect(w.stats().shedCount).toBe(0);
  });
});

/* ================================================================== *
 * 5. LogStore facade
 * ================================================================== */

interface StoreInternals {
  writer: { write: (job: unknown) => void };
  reader: Record<string, (...args: unknown[]) => unknown>;
}

function internals(store: LogStore): StoreInternals {
  return store as unknown as StoreInternals;
}

describe("LogStore: request metadata facade", () => {
  const NOW = new Date("2026-12-30T12:00:00.000Z");

  test("recordRequestMetadata enqueues; list/summarize read after flush", async () => {
    const s = new LogStore(logConfig(), { writerMode: "inline" });
    expect(s.metadataEnabled()).toBe(true);
    s.recordRequestMetadata(
      meta({
        requestId: "store-1",
        callerKeyLabel: "key-a",
        tier: "t1",
        requestedEffort: "high",
        effectiveEffort: "max",
        inputTokens: 42,
        ttfbMs: 10,
      }),
    );
    // Enqueue-only: not committed until flush.
    expect(await s.listRequestMetadata({ days: 7, limit: 10, offset: 0 }, NOW)).toEqual({
      rows: [],
      total: 0,
    });
    await s.flush();

    const listed = await s.listRequestMetadata({ days: 7, limit: 10, offset: 0 }, NOW);
    expect(listed.total).toBe(1);
    expect(listed.rows[0]?.requestId).toBe("store-1");
    expect(listed.rows[0]?.requestedEffort).toBe("high");
    expect(listed.rows[0]?.effectiveEffort).toBe("max");

    const summary = await s.summarizeRequestMetadata(7, {}, NOW);
    expect(summary).toHaveLength(1);
    expect(summary[0]?.requests).toBe(1);
    expect(summary[0]?.inputTokens).toBe(42);
    const filtered = await s.summarizeRequestMetadata(7, { tier: "t1", keyLabel: "key-a" }, NOW);
    expect(filtered).toHaveLength(1);
    await s.close();
  });

  test("a disabled store is a safe no-op for every metadata method", async () => {
    const s = new LogStore(logConfig({ enabled: false }), { writerMode: "inline" });
    expect(s.metadataEnabled()).toBe(false);
    s.recordRequestMetadata(meta({ requestId: "ignored" }));
    expect(await s.listRequestMetadata({ days: 7, limit: 10, offset: 0 })).toEqual({
      rows: [],
      total: 0,
    });
    expect(await s.summarizeRequestMetadata(7, {})).toEqual([]);
    expect(existsSync(join(root, "index.db"))).toBe(false);
    await s.close();
  });

  test("worker-mode store commits metadata through the worker thread", async () => {
    const s = new LogStore(logConfig(), { writerMode: "worker" });
    s.recordRequestMetadata(meta({ requestId: "worker-store" }));
    await s.flush();
    const listed = await s.listRequestMetadata({ days: 7, limit: 10, offset: 0 }, NOW);
    expect(listed.rows[0]?.requestId).toBe("worker-store");
    await s.close();
  });

  test("recordRequestMetadata is a no-op after teardown (drop logged at debug)", async () => {
    const s = new LogStore(logConfig(), { writerMode: "inline" });
    await s.close();
    expect(() => s.recordRequestMetadata(meta({ requestId: "after-teardown" }))).not.toThrow();
    const s2 = new LogStore(logConfig(), { writerMode: "inline" });
    s2.stop();
    expect(() => s2.recordRequestMetadata(meta({ requestId: "after-stop" }))).not.toThrow();
    await s2.close();
  });

  test("recordRequestMetadata swallows a writer enqueue throw", async () => {
    const s = new LogStore(logConfig(), { writerMode: "inline" });
    internals(s).writer.write = () => {
      throw new Error("enqueue boom");
    };
    expect(() => s.recordRequestMetadata(meta({ requestId: "boom" }))).not.toThrow();
    await s.close();
  });

  test("list/summarize degrade to empty fallbacks on a throwing reader", async () => {
    const s = new LogStore(logConfig(), { writerMode: "inline" });
    const boom = () => {
      throw new Error("reader boom");
    };
    internals(s).reader = {
      listRequestMetadata: boom,
      summarizeRequestMetadata: boom,
    };
    expect(await s.listRequestMetadata({ days: 7, limit: 10, offset: 0 })).toEqual({
      rows: [],
      total: 0,
    });
    expect(await s.summarizeRequestMetadata(7, {})).toEqual([]);
    await s.close();
  });
});
