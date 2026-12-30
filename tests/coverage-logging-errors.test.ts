import { Database } from "bun:sqlite";
/**
 * Fault-injection coverage closure for the logging storage modules
 * (log-store.ts, index-db.ts, writer.ts). Every test drives the real class and
 * injects one failing dependency or filesystem condition to reach the
 * documented best-effort catch branches — logging must never break inference.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { LoggingConfig } from "../src/config.ts";
import { IndexDb, type TurnRow } from "../src/logging/index-db.ts";
import { LogStore } from "../src/logging/log-store.ts";
import type { PromptSurface, TurnRecord, WriterConfig } from "../src/logging/log-types.ts";
import { computePromptSurface } from "../src/logging/prompt-surface.ts";
import { InlineWriter, WriterCore } from "../src/logging/writer.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-log-errors-"));
});
afterEach(() => {
  // Restore permissions defensively in case a test failed mid-way.
  try {
    chmodSync(root, 0o755);
  } catch {
    /* ignore */
  }
  rmSync(root, { recursive: true, force: true });
});

function logConfig(over: Partial<LoggingConfig> = {}): LoggingConfig {
  return {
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
    ...over,
  };
}

function writerConfig(over: Partial<WriterConfig> = {}): WriterConfig {
  return {
    dir: root,
    sessionDir: "sessions",
    indexPath: join(root, "index.db"),
    retentionDays: 30,
    maxTurnBytes: 8 * 1024 * 1024,
    inFlightBudgetBytes: 256 * 1024 * 1024,
    indexFlushMs: 60_000,
    zstdLevel: 3,
    compress: false,
    ...over,
  };
}

function turn(sessionId: string, over: Partial<TurnRecord> = {}): TurnRecord {
  return {
    sessionId,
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
    requestedAt: "2026-09-12T10:00:00.000Z",
    respondedAt: "2026-09-12T10:00:01.000Z",
    ...over,
  };
}

function row(sessionId: string, seq: number, over: Partial<TurnRow> = {}): TurnRow {
  return {
    sessionId,
    seq,
    requestedAt: `2026-09-12T10:00:0${seq}.000Z`,
    respondedAt: `2026-09-12T10:00:0${seq}.500Z`,
    modelServed: "m",
    ...over,
  };
}

/* ============================ log-store.ts ============================ */

interface StoreInternals {
  writer: { write: (job: unknown) => void; flush: () => Promise<void>; close: () => Promise<void> };
  reader: Record<string, (...args: unknown[]) => unknown>;
  seq: Map<string, number>;
  systemSurfaces: Map<string, PromptSurface>;
}

function internals(store: LogStore): StoreInternals {
  return store as unknown as StoreInternals;
}

describe("log-store: best-effort failure swallowing", () => {
  test("recordTurn swallows an enqueue throw from the writer", async () => {
    const store = new LogStore(logConfig(), { writerMode: "inline" });
    internals(store).writer.write = () => {
      throw new Error("writer enqueue boom");
    };
    await expect(store.recordTurn(turn("s1"))).resolves.toBeUndefined();
    await store.close();
  });

  test("close swallows writer flush and reader close failures", async () => {
    const store = new LogStore(logConfig(), { writerMode: "inline" });
    internals(store).writer.flush = async () => {
      throw new Error("flush boom");
    };
    internals(store).reader.close = () => {
      throw new Error("reader close boom");
    };
    await expect(store.close()).resolves.toBeUndefined();
  });

  test("every read method degrades to its empty fallback on a throwing index", async () => {
    const store = new LogStore(logConfig(), { writerMode: "inline" });
    const boom = () => {
      throw new Error("reader boom");
    };
    internals(store).reader = {
      listSessions: boom,
      listTurns: boom,
      getTurn: boom,
      listPromptVersions: boom,
      getPromptVersionMeta: boom,
      getPromptVersion: boom,
      statsForPromptVersion: boom,
    };
    expect(await store.listSessions()).toEqual([]);
    expect(await store.listTurns("s1")).toEqual([]);
    expect(await store.getTurnBody("s1", 1)).toBeNull();
    expect(await store.getTurn("s1", 1)).toBeNull();
    expect(await store.listPromptVersions()).toEqual([]);
    expect(await store.getPromptVersionMeta("h")).toBeNull();
    expect(await store.getPromptVersion("h")).toBeNull();
    expect((await store.statsForPromptVersion("h")).hash).toBe("h");
    expect(await store.exportSessionTurns("all")).toEqual([]);
    await store.close();
  });

  test("a corrupt compressed body is logged and skipped on getTurnBody and export", async () => {
    const store = new LogStore(logConfig({ compression: { enabled: true, minAgeMinutes: 10 } }), {
      writerMode: "inline",
    });
    await store.recordTurn(turn("s1"));
    await store.flush();
    const meta = await store.getTurn("s1", 1);
    expect(meta?.bodyFile).toBeTruthy();
    writeFileSync(join(root, meta?.bodyFile ?? ""), new Uint8Array([1, 2, 3, 4, 5]));
    expect(await store.getTurnBody("s1", 1)).toBeNull();
    expect(await store.exportSessionTurns("all")).toEqual([]);
    await store.close();
  });

  test("seedSeq swallows a listing failure during construction", async () => {
    const original = IndexDb.prototype.listSessions;
    IndexDb.prototype.listSessions = () => {
      throw new Error("seed boom");
    };
    let store: LogStore | undefined;
    try {
      store = new LogStore(logConfig(), { writerMode: "inline" });
    } finally {
      IndexDb.prototype.listSessions = original;
    }
    expect(store?.isEnabled()).toBe(true);
    await store?.close();
  });

  test("seq map evicts the oldest session past the LRU bound", async () => {
    const store = new LogStore(logConfig(), { writerMode: "inline" });
    const seq = internals(store).seq;
    for (let i = 0; i < 100_000; i++) seq.set(`s-${i}`, 1);
    await store.recordTurn(turn("fresh-session"));
    expect(seq.size).toBe(100_000);
    expect(seq.has("s-0")).toBe(false);
    expect(seq.has("fresh-session")).toBe(true);
    await store.close();
  });

  test("system-surface cache evicts the oldest entry past its bound", async () => {
    const store = new LogStore(logConfig(), { writerMode: "inline" });
    const surfaces = internals(store).systemSurfaces;
    const stub = computePromptSurface({ system: "seed", tools: [], messages: [] });
    for (let i = 0; i < 512; i++) surfaces.set(`h-${i}`, stub);
    const hash = await store.recordSystemPrompt("fresh-system");
    expect(hash).toBeTruthy();
    expect(surfaces.has("h-0")).toBe(false);
    expect(surfaces.has(hash as string)).toBe(true);
    await store.close();
  });
});

/* ============================ index-db.ts ============================ */

describe("index-db: error and spool edge paths", () => {
  test("an invalid tool_calls JSON column reads back as null", () => {
    const indexPath = join(root, "invalid.db");
    const idx = new IndexDb(indexPath, { spoolPath: "" });
    idx.insertTurnRows([row("s1", 1)]);
    const raw = new Database(indexPath);
    try {
      raw.run("UPDATE turns SET tool_calls = ? WHERE session_id = ?", ["{broken", "s1"]);
    } finally {
      raw.close();
    }
    expect(idx.getTurn("s1", 1)?.toolCalls).toBeNull();
    idx.close();
  });

  test("spool replay applies a sessions entry and drops an unknown kind", () => {
    const spoolPath = join(root, "kinds-spool.jsonl");
    writeFileSync(
      spoolPath,
      `${JSON.stringify({ kind: "sessions", payload: ["s1"] })}\n` +
        `${JSON.stringify({ kind: "unknown_kind", payload: [] })}\n`,
    );
    const idx = new IndexDb(join(root, "kinds.db"), { spoolPath });
    expect(idx.listSessions()).toEqual([]);
    idx.close();
  });

  test("upsertPromptVersions and upsertSessions spool on a closed database", () => {
    const spoolPath = join(root, "closed-spool.jsonl");
    const idx = new IndexDb(join(root, "closed.db"), { spoolPath });
    idx.close();
    const part = (content: string) => ({
      hash: `h-${content}`,
      content,
      bytes: Buffer.byteLength(content, "utf8"),
    });
    idx.upsertPromptVersions([
      {
        hash: "H1",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastSeen: "2026-01-01T00:00:00.000Z",
        seenCount: 1,
        systemBytes: 3,
        toolsBytes: 2,
        system: part('"s"'),
        tools: part("[]"),
        injected: part("[]"),
      },
    ]);
    idx.upsertSessions(["s1"]);
    const kinds = readFileSync(spoolPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { kind: string }).kind);
    expect(kinds).toEqual(["prompt_versions", "sessions"]);
  });

  test("an unreadable spool path (a directory) defers replay without throwing", () => {
    const spoolPath = join(root, "spool-dir");
    mkdirSync(spoolPath);
    const idx = new IndexDb(join(root, "dir-spool.db"), { spoolPath });
    expect(idx.listTurns("s1")).toEqual([]);
    idx.close();
  });

  test("a turn row with failover events inserts the event rows", () => {
    const idx = new IndexDb(join(root, "failover.db"), { spoolPath: "" });
    const result = idx.insertTurnRows([
      row("s1", 1, {
        failoverEvents: [{ fromLabel: "primary", toLabel: "secondary", reason: "429" }],
      }),
    ]);
    expect(result.ids).toEqual([1]);
    idx.close();
  });

  test("an in-memory index logs write failures without a spool", () => {
    const idx = new IndexDb(":memory:");
    idx.close();
    expect(idx.insertTurnRows([row("s1", 1)]).ids).toEqual([]);
  });

  test("a spool whose parent path is a regular file fails append loudly but does not throw", () => {
    const blocker = join(root, "blocker-file");
    writeFileSync(blocker, "x");
    const spoolPath = join(blocker, "spool.jsonl");
    const idx = new IndexDb(join(root, "append-fail.db"), { spoolPath });
    idx.close();
    expect(() => idx.insertTurnRows([row("s1", 1)])).not.toThrow();
  });

  test("a spool-clear failure is swallowed after a successful replay", () => {
    const dir = join(root, "clear-fail");
    mkdirSync(dir);
    const spoolPath = join(dir, "spool.jsonl");
    writeFileSync(spoolPath, `${JSON.stringify({ kind: "turns", payload: [row("s1", 1)] })}\n`);
    chmodSync(dir, 0o555);
    let idx: IndexDb | undefined;
    try {
      idx = new IndexDb(join(root, "clear-fail.db"), { spoolPath });
      expect(idx.listTurns("s1").map((t) => t.seq)).toEqual([1]);
    } finally {
      chmodSync(dir, 0o755);
    }
    idx?.close();
  });

  test("a spool-rewrite failure leaves the original spool intact", () => {
    const dir = join(root, "rewrite-fail");
    mkdirSync(dir);
    const spoolPath = join(dir, "spool.jsonl");
    const payload = `${JSON.stringify({
      kind: "turns",
      payload: [{ sessionId: "orphan", seq: 1, requestedAt: "x", subagentOf: {} }],
    })}\n`;
    writeFileSync(spoolPath, payload);
    chmodSync(dir, 0o555);
    let idx: IndexDb | undefined;
    try {
      idx = new IndexDb(join(root, "rewrite-fail.db"), { spoolPath });
      expect(existsSync(spoolPath)).toBe(true);
      expect(readFileSync(spoolPath, "utf8")).toBe(payload);
    } finally {
      chmodSync(dir, 0o755);
    }
    idx?.close();
  });
});

/* ============================== writer.ts ============================== */

describe("writer: failure-swallowing paths", () => {
  test("flushBatch swallows a commitFlush throw", async () => {
    const original = IndexDb.prototype.commitFlush;
    IndexDb.prototype.commitFlush = () => {
      throw new Error("commit boom");
    };
    const w = new InlineWriter(writerConfig());
    try {
      w.write({
        kind: "turn",
        turn: turn("s1"),
        seq: 1,
        promptSurface: null,
        bodyState: "full",
        failoverEvents: [],
      });
      await expect(w.flush()).resolves.toBeUndefined();
      expect(w.stats().flushCount).toBe(0);
    } finally {
      IndexDb.prototype.commitFlush = original;
      await w.close();
    }
  });

  test("prune swallows a body-removal failure", async () => {
    const w = new InlineWriter(writerConfig({ retentionDays: 1 }));
    const old = turn("s1", { requestedAt: "2020-01-01T00:00:00.000Z" });
    (w as unknown as { write: (j: unknown) => void }).write({
      kind: "turn",
      turn: old,
      seq: 1,
      promptSurface: null,
      bodyState: "full",
      failoverEvents: [],
    });
    await w.flush();
    const reader = new IndexDb(writerConfig().indexPath, { spoolPath: "" });
    const bodyFile = reader.listTurns("s1")[0]?.bodyFile ?? "";
    const bodyDir = dirname(join(root, bodyFile));
    chmodSync(bodyDir, 0o555);
    try {
      expect(await w.pruneBodies()).toBe(0);
    } finally {
      chmodSync(bodyDir, 0o755);
    }
    reader.close();
    await w.close();
  });

  test("WriterCore.prune swallows a closed-index throw", () => {
    const core = new WriterCore(writerConfig({ retentionDays: 1 }));
    core.close();
    expect(core.prune()).toBe(0);
  });

  test("InlineWriter consumes a throwing core.apply without breaking the queue", async () => {
    const original = IndexDb.prototype.getPromptVersionMeta;
    IndexDb.prototype.getPromptVersionMeta = () => {
      throw new Error("apply boom");
    };
    const w = new InlineWriter(writerConfig());
    try {
      const surface = computePromptSurface({ system: "x", tools: [], messages: [] });
      w.writePrompt(surface);
      await expect(w.flush()).resolves.toBeUndefined();
    } finally {
      IndexDb.prototype.getPromptVersionMeta = original;
      await w.close();
    }
  });
});
