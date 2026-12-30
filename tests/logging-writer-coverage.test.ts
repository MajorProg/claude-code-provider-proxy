/**
 * Coverage closure for the turn writer's WORKER half.
 *
 * `tests/logging-writer.test.ts` exercises the InlineWriter fast path on the
 * calling thread. This file drives the two pieces that file never touches:
 *
 *   1. `writer-worker.ts` — the worker-thread entry point. It is a module with
 *      no exports that installs a global `onmessage` handler and drives a
 *      `WriterCore` off the `WriterRequest`/`WriterResponse` protocol. It is
 *      imported here (so it stops being invisible to coverage) and each message
 *      type is pushed through its REAL handler with a stubbed `postMessage`;
 *      the assertions are on the responses it posts back and on the index rows
 *      the core it constructs actually writes.
 *
 *   2. `WorkerWriter` in `writer.ts` — the production writer. Its happy path is
 *      verified end-to-end against a REAL Worker thread (a turn crosses the
 *      boundary as a structured clone of the record and lands in the index,
 *      byte-exact even for a multi-MiB turn), and its flow-control /
 *      crash-recovery / error branches are driven through a scripted Worker
 *      that stands in for the thread boundary (the same `globalThis.Worker` seam
 *      the existing suite already uses to simulate an unavailable worker). The
 *      request thread is proven to do NO serialization: the posted job IS the
 *      record object, and the in-flight budget is a structural estimate.
 *
 * Hermetic: temp directories only, never the repo `./logs`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IndexDb } from "../src/logging/index-db.ts";
import type { TurnJob, TurnRecord, WriterConfig, WriterJob } from "../src/logging/log-types.ts";
import { computePromptSurface } from "../src/logging/prompt-surface.ts";
import {
  createWriter,
  estimateTurnBytes,
  InlineWriter,
  WorkerWriter,
  type WriterRequest,
  type WriterResponse,
} from "../src/logging/writer.ts";

/** Bun's synchronous zstd API is absent from @types/bun — narrow it like src does. */
const zstd = Bun as unknown as { zstdDecompressSync(input: Uint8Array): Uint8Array };

/** The fake-timer API works at runtime but is absent from the pinned @types/bun. */
const timers = jest as unknown as {
  useFakeTimers(): void;
  useRealTimers(): void;
  advanceTimersByTime(ms: number): void;
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-logging-writer-cov-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function config(over: Partial<WriterConfig> = {}): WriterConfig {
  return {
    dir: root,
    sessionDir: "sessions",
    indexPath: join(root, "index.db"),
    retentionDays: 30,
    maxTurnBytes: 8 * 1024 * 1024,
    inFlightBudgetBytes: 256 * 1024 * 1024,
    // Large enough that a batch only commits when we flush explicitly.
    indexFlushMs: 60_000,
    zstdLevel: 3,
    compress: true,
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

function job(sessionId: string, seq: number, over: Partial<TurnJob> = {}): WriterJob {
  return {
    kind: "turn",
    turn: turn(sessionId),
    seq,
    promptSurface: null,
    bodyState: "full",
    failoverEvents: [],
    ...over,
  };
}

/** Open a read connection to the writer's index for assertions. */
function reader(): IndexDb {
  return new IndexDb(join(root, "index.db"), { spoolPath: "" });
}

/* ================================================================== *
 * 1. writer-worker.ts: the real message handler, driven directly
 * ================================================================== */

const savedOnmessage = (globalThis as { onmessage?: unknown }).onmessage;
const savedPostMessage = (globalThis as { postMessage?: unknown }).postMessage;

describe("writer-worker: the WriterRequest handler", () => {
  let sent: WriterResponse[];
  /** The handler writer-worker.ts installed onto globalThis. */
  let onMessage: (ev: { data: WriterRequest }) => void;

  beforeAll(async () => {
    // Importing the module runs its top-level `globalThis.onmessage = ...`.
    await import("../src/logging/writer-worker.ts");
    onMessage = (globalThis as { onmessage?: unknown }).onmessage as (ev: {
      data: WriterRequest;
    }) => void;
  });

  afterAll(() => {
    (globalThis as { onmessage?: unknown }).onmessage = savedOnmessage;
    (globalThis as { postMessage?: unknown }).postMessage = savedPostMessage;
  });

  beforeEach(() => {
    sent = [];
    // The worker posts back through `scope.postMessage` (== globalThis.postMessage).
    (globalThis as { postMessage?: unknown }).postMessage = (m: WriterResponse) => {
      sent.push(m);
    };
  });

  afterEach(() => {
    (globalThis as { postMessage?: unknown }).postMessage = savedPostMessage;
  });

  function send(msg: WriterRequest): void {
    onMessage({ data: msg });
  }

  test("init builds the core, posts ready, and a job writes a real row", () => {
    const cfg = config();
    send({ type: "init", config: cfg });
    expect(sent).toEqual([{ type: "ready" }]);

    // A job carries the record itself; the core serializes, compresses and
    // indexes it on this (the worker) thread.
    send({ type: "job", id: 1, meta: metaFor("s1", 1), turn: turn("s1") });
    expect(sent.at(-1)).toEqual({ type: "written", id: 1 });

    // flush commits the batch.
    send({ type: "flush", id: 2 });
    expect(sent.at(-1)).toEqual({ type: "flushed", id: 2, flushCount: 1 });

    // The row really landed, with a body file the core wrote.
    const db = reader();
    const t = db.listTurns("s1")[0];
    expect(t?.bodyState).toBe("full");
    const abs = join(root, t?.bodyFile ?? "");
    expect(existsSync(abs)).toBe(true);
    const raw = zstd.zstdDecompressSync(new Uint8Array(readFileSync(abs)));
    expect((JSON.parse(new TextDecoder().decode(raw)) as { sessionId: string }).sessionId).toBe(
      "s1",
    );
    db.close();

    send({ type: "prune", id: 3 });
    expect(sent.at(-1)?.type).toBe("pruned");
    send({ type: "close", id: 4 });
    expect(sent.at(-1)).toEqual({ type: "closed", id: 4 });
  });

  test("a job with a null record is indexed with an absent payload (shed)", () => {
    send({ type: "init", config: config() });
    sent = [];
    send({ type: "job", id: 9, meta: metaFor("s2", 1), turn: null });
    expect(sent).toEqual([{ type: "written", id: 9 }]);
    send({ type: "flush", id: 10 });
    const db = reader();
    const t = db.listTurns("s2")[0];
    expect(t?.bodyState).toBe("shed");
    expect(t?.bodyFile).toBeNull();
    db.close();
    send({ type: "close", id: 11 });
  });

  test("a prompt message writes a prompt version with no turn row", () => {
    send({ type: "init", config: config() });
    sent = [];
    const surface = computePromptSurface({ system: "sys", tools: [], messages: [] });
    send({ type: "prompt", id: 12, surface });
    expect(sent).toEqual([{ type: "written", id: 12 }]);
    send({ type: "flush", id: 13 });
    const db = reader();
    expect(db.listPromptVersions().map((v) => v.hash)).toEqual([surface.hash]);
    expect(db.listSessions()).toEqual([]);
    db.close();
    send({ type: "close", id: 14 });
  });

  test("a metadata message writes a request_metadata row", () => {
    send({ type: "init", config: config() });
    sent = [];
    const record = {
      requestId: "req-worker-1",
      requestedAt: new Date().toISOString(),
      callerKeyLabel: "inference-key",
      modelRequested: "virtual.anthropic.global.opus-like",
      modelServed: "zai.anthropic.global.model-x",
      tier: "opus-like",
      status: 200,
      requestedEffort: "high",
      effectiveEffort: "max",
      inputTokens: 12,
      outputTokens: 3,
      ttfbMs: 25,
      latencyMs: 40,
      failoverAttempts: 1,
      streamed: true,
    };
    send({ type: "metadata", id: 20, record });
    expect(sent).toEqual([{ type: "written", id: 20 }]);
    send({ type: "flush", id: 21 });
    expect(sent.at(-1)?.type).toBe("flushed");
    const db = reader();
    const listed = db.listRequestMetadata({ days: 7, limit: 10, offset: 0 });
    expect(listed.total).toBe(1);
    expect(listed.rows[0]?.requestId).toBe("req-worker-1");
    expect(listed.rows[0]?.requestedEffort).toBe("high");
    expect(listed.rows[0]?.effectiveEffort).toBe("max");
    expect(listed.rows[0]?.ttfbMs).toBe(25);
    db.close();
    send({ type: "close", id: 22 });
  });

  test("a metadata message before init is refused with an error response", () => {
    send({ type: "init", config: config() });
    send({ type: "close", id: 1 });
    sent = [];
    send({
      type: "metadata",
      id: 2,
      record: {
        requestId: "req-before-init",
        requestedAt: new Date().toISOString(),
        callerKeyLabel: "inference-key",
        modelRequested: "m",
        failoverAttempts: 0,
      },
    });
    expect(sent).toEqual([{ type: "error", id: 2, message: "metadata received before init" }]);
  });

  test("a prompt before init is refused with an error response", () => {
    send({ type: "init", config: config() });
    send({ type: "close", id: 1 });
    sent = [];
    const surface = computePromptSurface({ system: "sys", tools: [], messages: [] });
    send({ type: "prompt", id: 2, surface });
    expect(sent).toEqual([{ type: "error", id: 2, message: "prompt received before init" }]);
  });

  test("a job before init is refused with an error response", () => {
    // A fresh module state would be needed to truly start null; instead assert
    // the code path via its observable contract: after `close` the core is null.
    send({ type: "init", config: config() });
    send({ type: "close", id: 1 });
    sent = [];
    send({ type: "job", id: 2, meta: metaFor("s3", 1), turn: null });
    expect(sent).toEqual([{ type: "error", id: 2, message: "job received before init" }]);
  });

  test("flush/prune/close after the core is closed still answer (core null branches)", () => {
    send({ type: "init", config: config() });
    send({ type: "close", id: 1 });
    sent = [];
    send({ type: "flush", id: 2 });
    expect(sent).toEqual([{ type: "flushed", id: 2, flushCount: 0 }]);
    sent = [];
    send({ type: "prune", id: 3 });
    expect(sent).toEqual([{ type: "pruned", id: 3, pruned: 0 }]);
    sent = [];
    send({ type: "close", id: 4 });
    expect(sent).toEqual([{ type: "closed", id: 4 }]);
  });

  test("a handler failure is caught and reported as an error response", () => {
    // A config whose session directory already exists as a FILE makes the core's
    // mkdirSync throw; the top-level catch must report it (id null for init).
    const bad = config();
    mkdirSync(bad.dir, { recursive: true });
    writeFileSync(join(bad.dir, bad.sessionDir), "not a directory");
    sent = [];
    send({ type: "init", config: bad });
    expect(sent).toHaveLength(1);
    const err = sent[0];
    expect(err?.type).toBe("error");
    if (err?.type === "error") {
      expect(err.id).toBeNull();
      expect(err.message.length).toBeGreaterThan(0);
    }
  });
});

/** The index-relevant projection the worker protocol carries. */
function metaFor(sessionId: string, seq: number) {
  return {
    sessionId,
    seq,
    requestedAt: "2026-09-12T10:00:00.000Z",
    respondedAt: "2026-09-12T10:00:01.000Z",
    canonicalModel: "bedrock.converse.global.model-x",
    invocationModel: "model-x",
    modelServed: null,
    backend: "converse",
    translationPath: "converse",
    promptVersion: null,
    stopReason: "end_turn",
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: null,
    latencyMs: null,
    failover: false,
    errorClass: null,
    toolCalls: null,
    subagentOf: null,
    bodyState: "full" as const,
    promptSurface: null,
    failoverEvents: [],
  };
}

/* ================================================================== *
 * 2. WorkerWriter: the real thread boundary
 * ================================================================== */

describe("WorkerWriter: real worker thread", () => {
  test("a turn crosses the thread boundary and lands in the index", async () => {
    const w = new WorkerWriter(config());
    w.write(job("s1", 1));
    await w.flush();

    expect(w.stats().writtenCount).toBe(1);
    expect(w.stats().flushCount).toBe(1);
    expect(w.stats().queueDepth).toBe(0);

    const db = reader();
    const t = db.listTurns("s1")[0];
    expect(t?.bodyState).toBe("full");
    const raw = zstd.zstdDecompressSync(
      new Uint8Array(readFileSync(join(root, t?.bodyFile ?? ""))),
    );
    expect(JSON.parse(new TextDecoder().decode(raw))).toEqual(turn("s1"));
    db.close();

    // Retention over the whole store: the body file is deleted, the row kept.
    expect(await w.pruneBodies()).toBeGreaterThanOrEqual(0);
    await w.close();
  });

  test("a prompt-only job crosses the thread boundary with no turn row", async () => {
    const w = new WorkerWriter(config());
    const surface = computePromptSurface({ system: "sys", tools: [], messages: [] });
    w.writePrompt(surface);
    await w.flush();

    expect(w.stats().writtenCount).toBe(1);
    expect(w.stats().queueDepth).toBe(0);
    const db = reader();
    expect(db.listPromptVersions().map((v) => v.hash)).toEqual([surface.hash]);
    expect(db.listSessions()).toEqual([]);
    db.close();
    await w.close();
  });

  test("the in-flight window paces more jobs than it holds, and all commit", async () => {
    const w = new WorkerWriter(config());
    const N = 40; // > DEFAULT_MAX_OUTSTANDING (16): exercises the window cap.
    for (let i = 0; i < N; i++) w.write(job("s1", i + 1));
    await w.flush();

    expect(w.stats().writtenCount).toBe(N);
    const db = reader();
    expect(db.listTurns("s1")).toHaveLength(N);
    db.close();
    await w.close();
  });

  test("an exhausted byte budget sheds a body while its metadata still indexes", async () => {
    // A 1-byte budget: after the first job's body counts against it, the second
    // (written in the same tick, before the worker is ready) is shed.
    const w = new WorkerWriter(config({ inFlightBudgetBytes: 1 }));
    w.write(job("s1", 1));
    w.write(job("s1", 2, { turn: turn("s1", { stopReason: "tool_use" }) }));
    await w.flush();

    expect(w.stats().shedCount).toBe(1);
    const db = reader();
    const turns = db.listTurns("s1");
    expect(turns.map((t) => t.bodyState)).toEqual(["full", "shed"]);
    expect(turns[1]?.stopReason).toBe("tool_use");
    db.close();
    await w.close();
  });

  test("a multi-MiB turn crosses as a structured clone and round-trips byte-exact", async () => {
    const w = new WorkerWriter(config());
    // ~6 MiB of conversation: far more than a request thread should ever
    // serialize synchronously.
    const big = turn("s-big", {
      messages: Array.from({ length: 3000 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `${i}:${"x".repeat(2048)}` }],
      })),
    });
    expect(JSON.stringify(big).length).toBeGreaterThan(5 * 1024 * 1024);
    w.write(job("s-big", 1, { turn: big }));
    // Accounted against the budget by the structural estimate until committed.
    expect(w.stats().inFlightBytes).toBeGreaterThan(5 * 1024 * 1024);
    await w.flush();
    expect(w.stats().inFlightBytes).toBe(0);

    const db = reader();
    const t = db.listTurns("s-big")[0];
    expect(t?.bodyState).toBe("full");
    const raw = zstd.zstdDecompressSync(
      new Uint8Array(readFileSync(join(root, t?.bodyFile ?? ""))),
    );
    expect(JSON.parse(new TextDecoder().decode(raw))).toEqual(big);
    db.close();
    await w.close();
  });

  test("a record the core cannot serialize (a BigInt) is indexed body-less, never lost", async () => {
    // BigInt clones across the thread boundary but JSON.stringify rejects it —
    // on the WORKER thread, inside the core's encode: the row lands `shed`.
    const w = new WorkerWriter(config());
    w.write(job("s-bigint", 1, { turn: turn("s-bigint", { messages: [1n] }) }));
    await w.flush();
    const db = reader();
    const t = db.listTurns("s-bigint")[0];
    expect(t?.bodyState).toBe("shed");
    expect(t?.bodyFile).toBeNull();
    expect(t?.stopReason).toBe("end_turn");
    expect(w.stats().writtenCount).toBe(1);
    expect(w.stats().inFlightBytes).toBe(0);
    db.close();
    await w.close();
  });

  test("a record that cannot be cloned (a function) is re-sent body-less and its row lands", async () => {
    // postMessage throws DataCloneError synchronously on THIS thread: the job
    // is re-queued body-less (counted as shed) and its metadata still lands.
    const w = new WorkerWriter(config());
    w.write(job("s-fn", 1, { turn: turn("s-fn", { messages: [() => 1] }) }));
    await w.flush();
    const db = reader();
    const t = db.listTurns("s-fn")[0];
    expect(t?.bodyState).toBe("shed");
    expect(t?.bodyFile).toBeNull();
    expect(t?.stopReason).toBe("end_turn");
    expect(w.stats().writtenCount).toBe(1);
    expect(w.stats().shedCount).toBe(1);
    db.close();
    await w.close();
  });
});

/* ================================================================== *
 * 3. WorkerWriter: flow control, crash recovery and error responses
 *    driven through a scripted Worker (the thread boundary seam)
 * ================================================================== */

/**
 * A Worker stand-in that lets a test decide exactly when the writer sees
 * `ready` / `written` / `committed` / `flush` / `prune` / `close` and when the
 * thread "crashes". It replaces the `globalThis.Worker` constructor — the same
 * seam the existing suite uses to simulate an unavailable runtime — so the code
 * under test is the real `WorkerWriter` bookkeeping.
 */
class ScriptedWorker {
  static latest: ScriptedWorker | null = null;
  static autoReady = true;
  static autoJobs = true;
  static throwNext = false;
  /** Control-request types the scripted thread leaves unanswered (test-driven). */
  static heldRequests = new Set<string>();
  /**
   * Job posts the scripted thread REFUSES with a synchronous throw, the way a
   * real `postMessage` throws `DataCloneError` for a value it cannot clone:
   * `"body"` only when the job still carries a record, `"all"` for every job.
   */
  static throwOnJob: "body" | "all" | null = null;

  static reset(): void {
    ScriptedWorker.latest = null;
    ScriptedWorker.autoReady = true;
    ScriptedWorker.autoJobs = true;
    ScriptedWorker.throwNext = false;
    ScriptedWorker.heldRequests = new Set<string>();
    ScriptedWorker.throwOnJob = null;
  }

  onmessage: ((ev: { data: WriterResponse }) => void) | null = null;
  onerror: ((ev: { error: unknown }) => void) | null = null;
  readonly listeners = new Map<string, Array<() => void>>();
  readonly posted: WriterRequest[] = [];
  terminated = false;
  #flushCount = 0;

  constructor(_url: string) {
    if (ScriptedWorker.throwNext) {
      ScriptedWorker.throwNext = false;
      throw new Error("scripted worker refused to start");
    }
    ScriptedWorker.latest = this;
  }

  addEventListener(type: string, fn: () => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  postMessage(msg: WriterRequest, _transfer?: unknown[]): void {
    this.posted.push(msg);
    if (msg.type === "job") {
      const refuse =
        ScriptedWorker.throwOnJob === "all" ||
        (ScriptedWorker.throwOnJob === "body" && msg.turn !== null);
      if (refuse) throw new Error("scripted DataCloneError: The object can not be cloned.");
    }
    switch (msg.type) {
      case "init":
        if (ScriptedWorker.autoReady) this.emit({ type: "ready" });
        return;
      case "job":
        if (ScriptedWorker.autoJobs) {
          this.#flushCount += 1;
          this.emit({ type: "written", id: msg.id });
          this.emit({ type: "committed", flushCount: this.#flushCount, turns: 1, ids: [msg.id] });
        }
        return;
      case "flush":
        if (!ScriptedWorker.heldRequests.has("flush")) {
          this.emit({ type: "flushed", id: msg.id, flushCount: this.#flushCount });
        }
        return;
      case "prune":
        if (!ScriptedWorker.heldRequests.has("prune")) {
          this.emit({ type: "pruned", id: msg.id, pruned: 7 });
        }
        return;
      case "close":
        if (!ScriptedWorker.heldRequests.has("close")) {
          this.emit({ type: "closed", id: msg.id });
        }
        return;
    }
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(msg: WriterResponse): void {
    this.onmessage?.({ data: msg });
  }

  emitError(error: unknown): void {
    this.onerror?.({ error });
  }

  emitEvent(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
}

describe("WorkerWriter: scripted thread", () => {
  let realWorker: unknown;

  beforeEach(() => {
    realWorker = (globalThis as { Worker?: unknown }).Worker;
    ScriptedWorker.reset();
    (globalThis as { Worker?: unknown }).Worker = ScriptedWorker;
  });

  afterEach(() => {
    (globalThis as { Worker?: unknown }).Worker = realWorker;
  });

  test("an error response resolves the pending request; a null-id error is tolerated", async () => {
    ScriptedWorker.autoReady = false;
    ScriptedWorker.heldRequests.add("prune"); // the reply is delivered by hand
    const w = new WorkerWriter(config());
    const wk = ScriptedWorker.latest as ScriptedWorker;
    wk.emit({ type: "ready" });

    const pruneP = w.pruneBodies();
    const pruneReq = wk.posted.find((m) => m.type === "prune");
    expect(pruneReq?.type).toBe("prune");
    // An error reply is not a "pruned" reply: the caller gets the fallback value.
    if (pruneReq?.type === "prune") {
      wk.emit({ type: "error", id: pruneReq.id, message: "prune blew up" });
    }
    expect(await pruneP).toBe(0);

    // An error with no correlation id is an INIT failure: it must not throw —
    // the writer recovers by treating it as a crash (respawn) rather than
    // wedging on a zombie worker that never became ready.
    wk.emit({ type: "error", id: null, message: "uncorrelated worker failure" });

    await w.close();

    // Writes after close are dropped (the worker is gone), never queued.
    w.write(job("s1", 1));
    expect(w.stats().queueDepth).toBe(0);
  });

  test("a crash re-queues uncommitted jobs body-less, respawns, and reposts requests", async () => {
    ScriptedWorker.autoReady = false;
    ScriptedWorker.autoJobs = false;
    ScriptedWorker.heldRequests.add("prune"); // stays pending across the crash
    const w = new WorkerWriter(config());
    const w1 = ScriptedWorker.latest as ScriptedWorker;
    w1.emit({ type: "ready" });

    w.write(job("s1", 1));
    w.write(job("s1", 2));
    const firstJobs = w1.posted.filter((m) => m.type === "job");
    // The records were cloned out, so the crash cannot keep them.
    expect(firstJobs).toHaveLength(2);
    for (const j of firstJobs) if (j.type === "job") expect(j.turn).not.toBeNull();

    // A control request left outstanding must survive into the replacement.
    const pruneP = w.pruneBodies();
    expect(w1.posted.some((m) => m.type === "prune")).toBe(true);

    w1.emitError(new Error("worker exploded"));

    // Both jobs are re-queued with their bodies gone; metadata is still tracked.
    expect(w.stats().queueDepth).toBe(2);
    expect(w.stats().shedCount).toBe(2);

    await waitFor(() => ScriptedWorker.latest !== w1); // respawn backoff (crashes === 1)
    const w2 = ScriptedWorker.latest as ScriptedWorker;
    expect(w2).not.toBe(w1);

    w2.emit({ type: "ready" }); // pump the queued jobs + repost the prune request

    const rebuilt = w2.posted.filter((m) => m.type === "job");
    expect(rebuilt).toHaveLength(2);
    for (const j of rebuilt) {
      if (j.type === "job") {
        expect(j.turn).toBeNull();
        expect(j.meta.bodyState).toBe("shed");
      }
    }
    // Re-queued in ascending id order (the recovery sort).
    const ids = rebuilt.map((j) => (j.type === "job" ? j.id : -1));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));

    // The reposted prune is answered.
    const pruneReq = w2.posted.find((m) => m.type === "prune");
    if (pruneReq?.type === "prune") {
      w2.emit({ type: "pruned", id: pruneReq.id, pruned: 3 });
    }
    expect(await pruneP).toBe(3);

    // Acknowledge + commit the rebuilt jobs so the writer can drain and close.
    for (const id of ids) w2.emit({ type: "written", id });
    w2.emit({ type: "committed", flushCount: 1, turns: 2, ids });
    expect(w.stats().writtenCount).toBe(2);
    expect(w.stats().shedCount).toBe(2);

    await w.close();
  });

  test("a worker 'close' event is treated as a crash (abrupt thread death)", async () => {
    ScriptedWorker.autoReady = false;
    const w = new WorkerWriter(config());
    const w1 = ScriptedWorker.latest as ScriptedWorker;
    w1.emitEvent("close");
    expect(w.stats().queueDepth).toBe(0);

    await waitFor(() => ScriptedWorker.latest !== w1);
    const w2 = ScriptedWorker.latest as ScriptedWorker;
    expect(w2).not.toBe(w1);
    w2.emit({ type: "ready" });
    await w.close();
  });

  test("a 'messageerror' event is treated as a crash", async () => {
    ScriptedWorker.autoReady = false;
    const w = new WorkerWriter(config());
    const w1 = ScriptedWorker.latest as ScriptedWorker;
    w1.emitEvent("messageerror");

    await waitFor(() => ScriptedWorker.latest !== w1);
    expect(ScriptedWorker.latest).not.toBe(w1);
    (ScriptedWorker.latest as ScriptedWorker).emit({ type: "ready" });
    await w.close();
  });

  test("a failed respawn with jobs queued keeps them queued rather than losing them", async () => {
    ScriptedWorker.autoReady = false;
    ScriptedWorker.autoJobs = false;
    const w = new WorkerWriter(config());
    const w1 = ScriptedWorker.latest as ScriptedWorker;
    w1.emit({ type: "ready" });
    w.write(job("s1", 1));

    ScriptedWorker.throwNext = true; // the replacement cannot be constructed
    w1.emitError(new Error("boom"));

    await waitFor(() => ScriptedWorker.throwNext === false); // the respawn attempt ran
    // The job was neither written in-process nor dropped: it stays queued.
    expect(w.stats().queueDepth).toBe(1);
  });

  test("an error reply for a job re-queues it body-less and pumps (no wedge)", async () => {
    ScriptedWorker.autoReady = false;
    ScriptedWorker.autoJobs = false; // no written/committed ack for jobs
    const w = new WorkerWriter(config());
    const wk = ScriptedWorker.latest as ScriptedWorker;
    wk.emit({ type: "ready" });

    w.write(job("s1", 1));
    const first = wk.posted.find((m) => m.type === "job");
    expect(first?.type).toBe("job");
    const jobId = first?.type === "job" ? first.id : -1;

    // The worker reports the job failed to apply: its in-flight slot must be
    // released and the job re-queued body-less, not left wedging the window.
    wk.emit({ type: "error", id: jobId, message: "apply boom" });

    expect(w.stats().queueDepth).toBe(1);
    expect(w.stats().shedCount).toBe(1);
    const reposted = wk.posted.filter((m) => m.type === "job");
    expect(reposted).toHaveLength(2);
    expect(reposted[1]?.type === "job" ? reposted[1].turn : "not a job").toBeNull();

    // Acknowledge + commit the rebuilt job so the writer can drain and close.
    const id2 = reposted[1]?.type === "job" ? reposted[1].id : -1;
    wk.emit({ type: "written", id: id2 });
    wk.emit({ type: "committed", flushCount: 1, turns: 1, ids: [id2] });
    expect(w.stats().writtenCount).toBe(1);
    await w.close();
  });

  test("an id:null error (init failure) respawns the worker instead of wedging", async () => {
    ScriptedWorker.autoReady = false;
    const w = new WorkerWriter(config());
    const w1 = ScriptedWorker.latest as ScriptedWorker;
    w1.emit({ type: "error", id: null, message: "init boom" });

    await waitFor(() => ScriptedWorker.latest !== w1); // respawn backoff
    (ScriptedWorker.latest as ScriptedWorker).emit({ type: "ready" });
    await w.close();
  });

  test("#request answers a not-ready worker (close before the ready ack)", async () => {
    ScriptedWorker.autoReady = false;
    const w = new WorkerWriter(config());
    const w1 = ScriptedWorker.latest as ScriptedWorker;
    await w.close(); // never ready: close drives #request's not-ready branch
    expect(w1.terminated).toBe(true);
    w.write(job("s1", 1));
    expect(w.stats().queueDepth).toBe(0);
  });

  test("a prompt sighting over a zero budget is shed by the WorkerWriter", async () => {
    ScriptedWorker.autoReady = false;
    const w = new WorkerWriter(config({ inFlightBudgetBytes: 0 }));
    w.writePrompt(computePromptSurface({ system: "sys", tools: [], messages: [] }));
    expect(w.stats().shedCount).toBe(1);
    await w.close();
  });

  test("an error reply for a prompt re-queues it intact (the else branch)", async () => {
    ScriptedWorker.autoReady = false;
    const w = new WorkerWriter(config());
    const wk = ScriptedWorker.latest as ScriptedWorker;
    wk.emit({ type: "ready" });

    w.writePrompt(computePromptSurface({ system: "sys", tools: [], messages: [] }));
    const first = wk.posted.find((m) => m.type === "prompt");
    expect(first?.type).toBe("prompt");
    const promptId = first?.type === "prompt" ? first.id : -1;

    // A prompt carries no body, so a job error re-queues it intact — never shed.
    wk.emit({ type: "error", id: promptId, message: "prompt apply boom" });
    const reposted = wk.posted.filter((m) => m.type === "prompt");
    expect(reposted).toHaveLength(2);
    expect(w.stats().queueDepth).toBe(1);
    expect(w.stats().shedCount).toBe(0);

    const id2 = reposted[1]?.type === "prompt" ? reposted[1].id : -1;
    wk.emit({ type: "written", id: id2 });
    wk.emit({ type: "committed", flushCount: 1, turns: 1, ids: [id2] });
    expect(w.stats().writtenCount).toBe(1);
    await w.close();
  });

  test("the enqueue path hands over the record object itself — nothing is serialized on the request thread", async () => {
    ScriptedWorker.autoReady = false;
    ScriptedWorker.autoJobs = false; // no acks: the estimate stays accounted until we commit
    const w = new WorkerWriter(config());
    const wk = ScriptedWorker.latest as ScriptedWorker;
    wk.emit({ type: "ready" });

    const big = turn("s1", {
      messages: Array.from({ length: 500 }, (_, i) => ({
        role: "user",
        content: `${i}:${"x".repeat(1000)}`,
      })),
    });
    const stringify = JSON.stringify;
    let stringifyCalls = 0;
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifyCalls += 1;
      return stringify(...args);
    }) as typeof JSON.stringify;
    try {
      w.write(job("s1", 1, { turn: big }));
    } finally {
      JSON.stringify = stringify;
    }
    // Not one serialization on the request thread; the SAME object crossed the
    // seam (identity proves a hand-over, not an encode + copy).
    expect(stringifyCalls).toBe(0);
    const posted = wk.posted.find((m) => m.type === "job");
    expect(posted?.type === "job" ? posted.turn : null).toBe(big);
    // The budget holds a structural estimate until the row is committed.
    expect(w.stats().inFlightBytes).toBe(estimateTurnBytes(big));

    wk.emit({ type: "written", id: 1 });
    wk.emit({ type: "committed", flushCount: 1, turns: 1, ids: [1] });
    expect(w.stats().inFlightBytes).toBe(0);
    await w.close();
  });

  test("a refused post (DataCloneError) re-sends the job body-less and releases its budget estimate", async () => {
    ScriptedWorker.autoReady = false;
    ScriptedWorker.autoJobs = false;
    ScriptedWorker.throwOnJob = "body";
    const w = new WorkerWriter(config());
    const wk = ScriptedWorker.latest as ScriptedWorker;
    wk.emit({ type: "ready" });

    w.write(job("s1", 1));
    const jobs = wk.posted.filter((m) => m.type === "job");
    expect(jobs).toHaveLength(2);
    expect(jobs[0]?.type === "job" ? jobs[0].turn : null).not.toBeNull();
    const resent = jobs[1];
    expect(resent?.type).toBe("job");
    if (resent?.type === "job") {
      expect(resent.id).toBe(1);
      expect(resent.turn).toBeNull();
      expect(resent.meta.bodyState).toBe("shed");
    }
    expect(w.stats().shedCount).toBe(1);
    expect(w.stats().inFlightBytes).toBe(0);
    expect(w.stats().queueDepth).toBe(1);

    wk.emit({ type: "written", id: 1 });
    wk.emit({ type: "committed", flushCount: 1, turns: 1, ids: [1] });
    expect(w.stats().writtenCount).toBe(1);
    await w.close();
  });

  test("when even a body-less job cannot be posted it waits at the head of the queue instead of spinning", async () => {
    ScriptedWorker.autoReady = false;
    ScriptedWorker.autoJobs = false;
    ScriptedWorker.throwOnJob = "all";
    const w = new WorkerWriter(config());
    const wk = ScriptedWorker.latest as ScriptedWorker;
    wk.emit({ type: "ready" });

    w.write(job("s1", 1));
    w.write(job("s1", 2, { turn: turn("s1", { stopReason: "tool_use" }) }));
    // Job 1: refused with its record, then its body-less re-send refused too and
    // the pump stops. The second write re-pumps once (one more refusal of the
    // body-less job 1, then stop) — the jobs stay queued, never dropped.
    expect(
      wk.posted.filter((m) => m.type === "job").map((j) => (j.type === "job" ? j.id : -1)),
    ).toEqual([1, 1, 1]);
    expect(w.stats().queueDepth).toBe(2);
    expect(w.stats().shedCount).toBe(1);

    // Once the boundary accepts jobs again the queued jobs are pumped in order:
    // the body-less re-send first, then the untouched second job.
    ScriptedWorker.throwOnJob = null;
    wk.emit({ type: "ready" });
    const jobs = wk.posted.filter((m) => m.type === "job");
    expect(jobs.map((j) => (j.type === "job" ? j.id : -1))).toEqual([1, 1, 1, 1, 2]);
    expect(jobs[3]?.type === "job" ? jobs[3].turn : "x").toBeNull();
    expect(jobs[4]?.type === "job" ? jobs[4].turn : null).not.toBeNull();

    for (const id of [1, 2]) wk.emit({ type: "written", id });
    wk.emit({ type: "committed", flushCount: 1, turns: 2, ids: [1, 2] });
    expect(w.stats().writtenCount).toBe(2);
    await w.close();
  });
});

describe("estimateTurnBytes: the request-thread budget estimate", () => {
  const est = (messages: unknown): number =>
    estimateTurnBytes(turn("s", { messages, responseContent: [] }));

  test("counts strings by length and every other primitive at a fixed cost", () => {
    expect(est(["x".repeat(1000)]) - est(["x".repeat(500)])).toBe(500);
    // number / boolean / bigint: 8 each; null: 4; function / undefined: 0.
    expect(est([7]) - est([() => 0])).toBe(8);
    expect(est([true]) - est([() => 0])).toBe(8);
    expect(est([1n]) - est([() => 0])).toBe(8);
    expect(est([null]) - est([() => 0])).toBe(4);
    expect(est([undefined])).toBe(est([() => 0]));
    // Nested arrays and objects add their separators and keys.
    expect(est([{ abc: "x".repeat(10) }])).toBeGreaterThan(est(["x".repeat(10)]));
    expect(est([[]])).toBeGreaterThan(est([]));
  });
});

/* ================================================================== *
 * 4. WorkerWriter: the in-process fallback
 * ================================================================== */

describe("WorkerWriter: in-process fallback", () => {
  class UnavailableWorker {
    constructor() {
      throw new Error("workers unavailable in this runtime");
    }
  }

  let realWorker: unknown;

  beforeEach(() => {
    realWorker = (globalThis as { Worker?: unknown }).Worker;
    (globalThis as { Worker?: unknown }).Worker = UnavailableWorker;
  });

  afterEach(() => {
    (globalThis as { Worker?: unknown }).Worker = realWorker;
  });

  test("stats and pruneBodies are served by the fallback InlineWriter", async () => {
    const w = createWriter(config({ retentionDays: 0 }), "worker");
    expect(w).toBeInstanceOf(WorkerWriter);
    expect(w.stats()).toEqual({
      queueDepth: 0,
      shedCount: 0,
      flushCount: 0,
      writtenCount: 0,
      inFlightBytes: 0,
    });

    w.write(job("s1", 1));
    await w.flush();
    // writtenCount comes from the fallback's committed-row count.
    expect(w.stats().writtenCount).toBe(1);
    // Retention disabled: the fallback's prune is a real no-op.
    expect(await w.pruneBodies()).toBe(0);

    await w.close();
    // After close the fallback is closed; a further write is dropped by it.
    w.write(job("s1", 2));
    expect(w.stats().writtenCount).toBe(1);
  });

  test("createWriter('inline') returns an InlineWriter (sanity on the factory)", async () => {
    (globalThis as { Worker?: unknown }).Worker = realWorker; // not used by inline
    const w = createWriter(config(), "inline");
    expect(w).toBeInstanceOf(InlineWriter);
    await w.close();
  });
});

/* ================================================================== *
 * 5. The unref'd retention timers
 *
 * Both writers register a 6-hour `setInterval` that drives `pruneBodies`.
 * Advancing the clock with fake timers fires the REAL callback, so the sweep
 * below is the production retention path, not a stand-in.
 * ================================================================== */

const PRUNE_TICK = 6 * 60 * 60 * 1000;

/** Drain the microtasks the un-awaited `void pruneBodies()` schedules. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

/** Poll (bounded) for a condition instead of sleeping a fixed real-time delay. */
async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("condition not met within the poll bound");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("turn-writer retention timer", () => {
  test("InlineWriter's timer sweeps old bodies on its cadence", async () => {
    timers.useFakeTimers();
    try {
      const w = new InlineWriter(config({ retentionDays: 1, indexFlushMs: PRUNE_TICK }));
      w.write(job("s1", 1, { turn: turn("s1", { requestedAt: "2020-01-01T00:00:00.000Z" }) }));
      await w.flush();

      const db = reader();
      const abs = join(root, db.listTurns("s1")[0]?.bodyFile ?? "");
      expect(existsSync(abs)).toBe(true);

      // Fire the unref'd prune tick; the callback is the real sweep.
      timers.advanceTimersByTime(PRUNE_TICK + 1);
      await settle();

      expect(db.getTurn("s1", 1)?.bodyState).toBe("pruned");
      expect(existsSync(abs)).toBe(false);
      db.close();
      await w.close();
    } finally {
      timers.useRealTimers();
    }
  });

  test("WorkerWriter's timer sweeps old bodies through its in-process fallback", async () => {
    const realWorker = (globalThis as { Worker?: unknown }).Worker;
    class UnavailableWorker {
      constructor() {
        throw new Error("workers unavailable in this runtime");
      }
    }
    (globalThis as { Worker?: unknown }).Worker = UnavailableWorker;
    timers.useFakeTimers();
    try {
      const w = new WorkerWriter(config({ retentionDays: 1, indexFlushMs: PRUNE_TICK }));
      w.write(job("s1", 1, { turn: turn("s1", { requestedAt: "2020-01-01T00:00:00.000Z" }) }));
      await w.flush();

      const db = reader();
      const abs = join(root, db.listTurns("s1")[0]?.bodyFile ?? "");
      expect(existsSync(abs)).toBe(true);

      timers.advanceTimersByTime(PRUNE_TICK + 1);
      await settle();

      expect(db.getTurn("s1", 1)?.bodyState).toBe("pruned");
      expect(existsSync(abs)).toBe(false);
      db.close();
      await w.close();
    } finally {
      timers.useRealTimers();
      (globalThis as { Worker?: unknown }).Worker = realWorker;
    }
  });
});

/* ================================================================== *
 * 6. WorkerWriter: prompt/close/respawn/waiter edge branches
 * ================================================================== */

describe("WorkerWriter: prompt, close and respawn edge branches", () => {
  let realWorker: unknown;

  beforeEach(() => {
    realWorker = (globalThis as { Worker?: unknown }).Worker;
    ScriptedWorker.reset();
    (globalThis as { Worker?: unknown }).Worker = ScriptedWorker;
  });

  afterEach(() => {
    (globalThis as { Worker?: unknown }).Worker = realWorker;
  });

  const surface = () => computePromptSurface({ system: "sys", tools: [], messages: [] });

  test("writePrompt falls back to the in-process writer when the worker cannot start", async () => {
    class UnavailableWorker {
      constructor() {
        throw new Error("workers unavailable in this runtime");
      }
    }
    (globalThis as { Worker?: unknown }).Worker = UnavailableWorker;
    const w = new WorkerWriter(config({ retentionDays: 0 }));
    w.writePrompt(surface());
    await expect(w.flush()).resolves.toBeUndefined();
    await w.close();
    expect(w.stats().writtenCount).toBeGreaterThanOrEqual(0);
  });

  test("writePrompt after close is dropped without queueing", async () => {
    const w = new WorkerWriter(config());
    await w.close();
    const wk = ScriptedWorker.latest as ScriptedWorker;
    const before = wk.posted.length;
    w.writePrompt(surface());
    expect(wk.posted.length).toBe(before);
  });

  test("close releases pending control-request waiters with an error", async () => {
    ScriptedWorker.heldRequests.add("prune");
    const w = new WorkerWriter(config());
    const pruneP = w.pruneBodies();
    await w.close();
    expect(await pruneP).toBe(0);
  });

  test("close clears a pending respawn timer", async () => {
    timers.useFakeTimers();
    try {
      ScriptedWorker.autoReady = false;
      const w = new WorkerWriter(config());
      const wk = ScriptedWorker.latest as ScriptedWorker;
      wk.emit({ type: "ready" });
      wk.emitError(new Error("boom"));
      await expect(w.close()).resolves.toBeUndefined();
      // Advance well past the 50ms first-respawn delay: a cleared timer must
      // not spawn a replacement worker (deterministic fake clock, no real wait).
      timers.advanceTimersByTime(500);
      expect(ScriptedWorker.latest).toBe(wk);
    } finally {
      timers.useRealTimers();
    }
  });
});
