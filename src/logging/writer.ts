/**
 * Turn writer: the single owner of turn-body compression, the per-turn body
 * file and the SQLite index.
 *
 * The request path only ENQUEUES. `TurnWriter.write` never compresses, never
 * touches the filesystem and never calls sqlite, so a slow disk or a locked
 * database can never delay an inference response. Every blocking step (zstd
 * compression, the atomic body write, the batched index commit) is owned by a
 * `WriterCore`, which runs either:
 *   - inside a Bun Worker (`WorkerWriter`, production: bun:sqlite is synchronous
 *     and would otherwise block the event loop for the whole commit), or
 *   - inline on the calling thread (`InlineWriter`, tests and fallback).
 *
 * Both writers share one bounded-queue + shed policy and the same `WriterCore`;
 * neither is a stub. `WorkerWriter` hands each job across as a structured clone
 * of the `TurnRecord` and the worker opens the database itself, so no sqlite
 * call ever happens on the main thread — and neither does any serialization:
 * the request path only ENQUEUES the record object, and the worker performs the
 * JSON serialization, the UTF-8 encoding, the zstd compression and the atomic
 * file write on its own thread. (The main thread pays only the structured-clone
 * copy at post time and releases its reference immediately afterwards, so a
 * posted body is never retained on the request thread.)
 *
 * Metadata is never lost. A BODY may be dropped (queue-budget pressure, a worker
 * crash that took the cloned record with it, or a record larger than the
 * per-turn cap) and the row is marked `shed`, but the index row is always
 * staged, and `IndexDb` spools a failed commit for replay on the next open.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { IndexDb, type TurnRow } from "./index-db.ts";
import type {
  BodyState,
  ErrorClass,
  FailoverEvent,
  PromptPartRef,
  PromptSurface,
  PromptVersionWrite,
  RequestMetadataRecord,
  TurnJob,
  TurnOptimizerStats,
  TurnRecord,
  TurnTelemetry,
  WriterConfig,
  WriterJob,
} from "./log-types.ts";
import { errorMessage, logger } from "./logger.ts";
import { ensureLogDir, tightenLogTree, writeLogFile } from "./permissions.ts";
import { promptVersionOf } from "./prompt-surface.ts";

/* ------------------------------------------------------------------ *
 * Tunables
 * ------------------------------------------------------------------ */

/** Accepted-but-unprocessed jobs before the queue counts as saturated. */
const DEFAULT_MAX_QUEUE_DEPTH = 1024;

/** Turns staged before a batch is committed regardless of the timer. */
const DEFAULT_MAX_BATCH_TURNS = 256;

/** Jobs in flight to the worker before posting pauses (flow control). */
const DEFAULT_MAX_OUTSTANDING = 16;

/**
 * Bound on the in-memory per-hash seen-count map (LRU by recency). A long-lived
 * worker accumulating distinct prompt surfaces must not grow it without bound;
 * an evicted hash simply re-reads its absolute seen count on the next sighting.
 */
const MAX_SEEN_SURFACES = 512;

/** Retention sweep cadence (ms); unref'd, so it never holds the process open. */
const PRUNE_TICK_MS = 6 * 60 * 60 * 1000;

/** Milliseconds in a day, for the retention cutoff math. */
const MS_PER_DAY = 86_400_000;

/** Extension of a zstd-compressed, self-contained turn payload. */
const TURN_EXT_ZST = ".json.zst";

/** Extension of an UNcompressed turn payload (`compression.enabled: false`). */
const TURN_EXT_JSON = ".json";

/** Directory used when a session id cannot be sanitized to a safe segment. */
const UNKNOWN_SESSION = "unknown";

/**
 * Bun's synchronous zstd API. Present at runtime but absent from the pinned
 * `@types/bun`, so it is surfaced through a narrow typed view rather than a cast
 * at every call site. Level 3 is the measured sweet spot; level 19 is roughly
 * two orders of magnitude slower and is never wanted.
 */
interface ZstdApi {
  zstdCompressSync(input: Uint8Array, options?: { readonly level?: number }): Uint8Array;
}

const zstd = Bun as unknown as ZstdApi;

/* ------------------------------------------------------------------ *
 * Protocol + shared record shapes
 * ------------------------------------------------------------------ */

/**
 * The index-relevant projection of a `TurnRecord`, plus the fingerprint the turn
 * ran under. Deliberately carries NO body payload (messages / response content),
 * so it stays small and can be structured-cloned to the worker and retained on
 * the main thread for a post-crash re-send.
 */
export interface TurnJobMeta {
  readonly sessionId: string;
  readonly seq: number;
  readonly requestedAt: string;
  readonly respondedAt: string;
  readonly canonicalModel: string;
  readonly invocationModel: string;
  readonly modelServed: string | null;
  readonly backend: string;
  readonly translationPath: string;
  readonly promptVersion: string | null;
  readonly stopReason: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number | null;
  readonly latencyMs: number | null;
  readonly failover: boolean;
  readonly errorClass: ErrorClass | null;
  readonly toolCalls: readonly string[] | null;
  readonly subagentOf: number | null;
  readonly bodyState: BodyState;
  readonly promptSurface: PromptSurface | null;
  readonly failoverEvents: readonly FailoverEvent[];
  /** Extended telemetry (clone-safe scalars only), or null when not captured. */
  readonly telemetry?: TurnTelemetry | null;
  /** Token-optimizer summary of the serving attempt (clone-safe), or null when none. */
  readonly optimizer?: TurnOptimizerStats | null;
}

/** One job as it crosses into a writer core (in-thread or across the worker). */
export type WireJob = WireTurnJob | WirePromptJob | WireMetadataJob;

export interface WireTurnJob {
  readonly kind: "turn";
  /** Correlation id assigned by the main thread (flow control + ack). */
  readonly id: number;
  readonly meta: TurnJobMeta;
  /**
   * The structured-cloneable record, serialized + encoded + compressed by the
   * RECEIVING core (so none of that runs on the request thread), or null when
   * the body is shed.
   */
  readonly turn: TurnRecord | null;
}

/** A prompt-library sighting: no turn row, no body, nothing to compress. */
export interface WirePromptJob {
  readonly kind: "prompt";
  readonly id: number;
  readonly surface: PromptSurface;
}

/** An always-on request-metadata row: no body, nothing to compress. */
export interface WireMetadataJob {
  readonly kind: "metadata";
  readonly id: number;
  readonly record: RequestMetadataRecord;
}

/** Main thread -> writer worker. */
export type WriterRequest =
  | { readonly type: "init"; readonly config: WriterConfig }
  | {
      readonly type: "job";
      readonly id: number;
      readonly meta: TurnJobMeta;
      /** Structured-cloned to the worker, which serializes and encodes it. */
      readonly turn: TurnRecord | null;
    }
  | { readonly type: "prompt"; readonly id: number; readonly surface: PromptSurface }
  | { readonly type: "metadata"; readonly id: number; readonly record: RequestMetadataRecord }
  | { readonly type: "flush"; readonly id: number }
  | { readonly type: "prune"; readonly id: number }
  | { readonly type: "close"; readonly id: number };

/** Writer worker -> main thread. */
export type WriterResponse =
  | { readonly type: "ready" }
  | { readonly type: "written"; readonly id: number }
  | {
      readonly type: "committed";
      readonly flushCount: number;
      readonly turns: number;
      readonly ids: readonly number[];
    }
  | { readonly type: "flushed"; readonly id: number; readonly flushCount: number }
  | { readonly type: "pruned"; readonly id: number; readonly pruned: number }
  | { readonly type: "closed"; readonly id: number }
  | { readonly type: "error"; readonly id: number | null; readonly message: string };

/** Operational counters exposed by every writer. */
export interface WriterStats {
  /** Jobs accepted but not yet processed (queued plus in flight). */
  readonly queueDepth: number;
  /** Bodies (and prompt-only sightings) dropped rather than written. */
  readonly shedCount: number;
  /** Index batches committed by the core. */
  readonly flushCount: number;
  /**
   * Committed work units: turn rows (body written, or shed when over the
   * per-turn cap), prompt-library sightings and request-metadata rows.
   */
  readonly writtenCount: number;
  /**
   * ESTIMATED body bytes currently in flight (accepted, not yet committed). An
   * exact figure would require serializing the record on the request thread —
   * the very cost this writer keeps off it — so the budget is accounted with a
   * cheap structural estimate (see {@link estimateTurnBytes}). The exact
   * `maxTurnBytes` decision is made by the core on the ENCODED bytes.
   */
  readonly inFlightBytes: number;
}

/**
 * The writer contract. `write` is enqueue-only and must not block; `flush`
 * drains the queue and commits the pending batch; `close` flushes then releases
 * resources (terminates the worker / closes the database).
 */
export interface TurnWriter {
  write(job: WriterJob): void;
  /**
   * Record one prompt-library sighting with no turn. Used when system-prompt
   * capture is on and chat-turn capture is off; enqueue-only like {@link write}.
   */
  writePrompt(surface: PromptSurface): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  /** Prune bodies past `retentionDays`; resolves to the files deleted. */
  pruneBodies(): Promise<number>;
  stats(): WriterStats;
}

/** Which writer implementation the caller wants. */
export type WriterMode = "worker" | "inline";

/* ------------------------------------------------------------------ *
 * Path + serialization helpers
 * ------------------------------------------------------------------ */

/**
 * Sanitize a session id for use as a directory segment. The id comes from a
 * client header, so it must never enable path traversal: `..` is rejected (the
 * dot is preserved by the allow-list, so it is checked explicitly) and the
 * length is bounded.
 *
 * Two DIFFERENT ids that sanitize to the SAME segment (e.g. `a/b` and `a_b`) —
 * or that share a 128-char prefix — would otherwise share a directory and
 * interleave their turns. A short hash of the ORIGINAL id is appended whenever
 * sanitization changed it or truncated it, so distinct ids stay distinct.
 */
function safeSessionId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") return UNKNOWN_SESSION;
  if (cleaned !== id || cleaned.length > 128) {
    return `${cleaned.slice(0, 128)}-${sessionIdHash(id)}`;
  }
  return cleaned.slice(0, 128);
}

/** Short (12-hex) digest of a raw session id — the collision-guard suffix. */
function sessionIdHash(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

/** Absolute session directory for a session id, contained under the log root. */
function sessionDirOf(config: WriterConfig, sessionId: string): string {
  const base = resolve(config.dir, config.sessionDir);
  const dir = resolve(base, safeSessionId(sessionId));
  if (dir !== base && !dir.startsWith(base + sep)) return join(base, UNKNOWN_SESSION);
  return dir;
}

/** Filename-safe timestamp: whitelist [a-zA-Z0-9_-], anything else becomes "-". */
function safeFileStamp(requestedAt: string): string {
  const cleaned = requestedAt.replace(/[^a-zA-Z0-9_-]/g, "-");
  return cleaned.length > 0 ? cleaned : "unknown";
}

/**
 * Deterministic turn-file name: zero-padded seq, a session-derived component
 * (the file stays self-identifying outside its session directory) and a
 * filename-safe timestamp. Both the timestamp and the session component are
 * sanitized so neither can introduce a path separator.
 */
function bodyFileName(
  seq: number,
  requestedAt: string,
  sessionId: string,
  compressed: boolean,
): string {
  const seqStr = String(seq).padStart(5, "0");
  const ext = compressed ? TURN_EXT_ZST : TURN_EXT_JSON;
  return `${seqStr}-${sessionIdHash(sessionId)}-${safeFileStamp(requestedAt)}${ext}`;
}

/** Write bytes atomically: temp file (0600), then rename over the target. */
function writeFileAtomic(file: string, data: Uint8Array): void {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeLogFile(tmp, data);
  renameSync(tmp, file);
}

/**
 * Serialize a turn record to the UTF-8 bytes that become its body file. Runs
 * inside a `WriterCore` — i.e. on the worker thread in production, never on the
 * request thread (the record crosses the thread boundary as a structured clone).
 * Returns null when the record cannot be serialized (a cycle, a BigInt, …):
 * the row is then indexed with its body ABSENT (marked `shed`) rather than lost.
 */
function encodeTurnOrNull(turn: TurnRecord, meta: TurnJobMeta): Uint8Array | null {
  try {
    return new TextEncoder().encode(JSON.stringify(turn));
  } catch (err) {
    logger.error("turn writer failed to encode turn body", {
      session: meta.sessionId,
      seq: meta.seq,
      error: errorMessage(err),
    });
    return null;
  }
}

/**
 * Cheap main-thread ESTIMATE of a record's encoded JSON size, used ONLY for the
 * in-flight byte budget (a memory-pressure heuristic — never for the exact
 * `maxTurnBytes` decision, which the core makes on the encoded bytes). It walks
 * the structure without allocating: strings count their UTF-16 length, every
 * other primitive a fixed cost, plus a coarse allowance for keys, quotes and
 * separators. That undercounts non-ASCII text (UTF-8 expands it) and escapes,
 * which is fine for a budget: it stays O(nodes) and far below the cost of a real
 * serialization, which is the whole point of keeping encoding off this thread.
 */
export function estimateTurnBytes(turn: TurnRecord): number {
  return estimateJsonBytes(turn);
}

/** Structural size estimate of one JSON-ish value (see {@link estimateTurnBytes}). */
function estimateJsonBytes(value: unknown): number {
  if (value === null) return 4;
  switch (typeof value) {
    case "string":
      return value.length + 2;
    case "number":
    case "boolean":
    case "bigint":
      return 8;
    case "object": {
      if (Array.isArray(value)) {
        let total = 2 + value.length;
        for (const item of value) total += estimateJsonBytes(item);
        return total;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      let total = 2 + keys.length;
      for (const key of keys) total += key.length + 4 + estimateJsonBytes(record[key]);
      return total;
    }
    default:
      return 0;
  }
}

/** Estimated budget cost of a wire job's body (0 for prompt / body-less jobs). */
function estimateWireBytes(wire: WireJob): number {
  return wire.kind === "turn" && wire.turn !== null ? estimateTurnBytes(wire.turn) : 0;
}

/** The body-less form of a turn job: the row keeps its metadata, marked `shed`. */
function shedWire(wire: WireTurnJob): WireTurnJob {
  return { kind: "turn", id: wire.id, meta: { ...wire.meta, bodyState: "shed" }, turn: null };
}

/**
 * Byte cost of a prompt sighting for the in-flight budget. A PromptSurface
 * carries its canonical JSON strings (~244 KB of tool schemas for a large tool
 * set), so a burst of prompt-only sightings must count against the same budget
 * as turn bodies — otherwise writePrompt would grow memory without bound.
 */
function promptSurfaceBytes(surface: PromptSurface): number {
  return (
    Buffer.byteLength(surface.systemJson, "utf8") +
    Buffer.byteLength(surface.toolsJson, "utf8") +
    Buffer.byteLength(surface.injectedJson, "utf8")
  );
}

/**
 * Content-address ONE canonical prompt part: its sha256, the string itself and
 * its UTF-8 size. Computed here (on the writer thread, off the request path)
 * from the already-materialized canonical strings. Deliberately NOT memoized by
 * the combined version hash: two versions with the same combined hash must still
 * reflect their own content (the index test that upserts one hash with different
 * content relies on last-write-wins). Three sha256's of a few hundred KB are
 * sub-millisecond, and a flush touches only 1-3 versions.
 */
function partRef(content: string): PromptPartRef {
  return {
    hash: createHash("sha256").update(content).digest("hex"),
    content,
    bytes: Buffer.byteLength(content, "utf8"),
  };
}

/** Project a turn into the small, clone-safe index metadata. */
function buildMeta(job: TurnJob, bodyState: BodyState): TurnJobMeta {
  const t = job.turn;
  return {
    sessionId: t.sessionId,
    seq: job.seq,
    requestedAt: t.requestedAt,
    respondedAt: t.respondedAt,
    canonicalModel: t.canonicalModel,
    invocationModel: t.invocationModel,
    modelServed: t.modelServed ?? null,
    backend: t.backend,
    translationPath: t.translationPath,
    promptVersion: job.promptSurface?.hash ?? promptVersionOf(t),
    stopReason: t.stopReason,
    inputTokens: t.usage.inputTokens,
    outputTokens: t.usage.outputTokens,
    cacheReadTokens: t.cacheReadTokens ?? null,
    latencyMs: t.latencyMs ?? null,
    failover: t.failover ?? false,
    errorClass: t.errorClass ?? null,
    toolCalls: t.toolCalls ?? null,
    subagentOf: t.subagentOf ?? null,
    bodyState,
    promptSurface: job.promptSurface,
    failoverEvents: job.failoverEvents,
    telemetry: t.telemetry ?? null,
    optimizer: t.optimizer ?? null,
  };
}

/**
 * Build a wire job. When `shed` is set (queue pressure, or a post-crash re-send)
 * or the caller already marked the body shed, the body is dropped entirely and
 * the row is marked `shed`; the metadata is always produced. Nothing is
 * serialized here — the record object itself travels to the core.
 */
function buildWireJob(id: number, job: TurnJob, shed: boolean): WireJob {
  const dropBody = shed || job.bodyState === "shed";
  const bodyState: BodyState = dropBody ? "shed" : job.bodyState;
  return {
    kind: "turn",
    id,
    meta: buildMeta(job, bodyState),
    turn: dropBody ? null : job.turn,
  };
}

/* ------------------------------------------------------------------ *
 * WriterCore: compression + body file + batched index (no queue)
 * ------------------------------------------------------------------ */

/** Hooks the worker installs to forward commits back over the protocol. */
export interface WriterCoreOptions {
  /**
   * Invoked after each committed batch with the running flush count and the wire
   * ids of the jobs committed, so the caller can retire them.
   */
  readonly onCommit?: (flushCount: number, turns: number, ids: readonly number[]) => void;
}

/**
 * The blocking half of the writer: compress a job's body, write it atomically,
 * stage the index rows and commit them in batches. It has no queue of its own;
 * the caller (a Worker or `InlineWriter`) decides when `apply` is called and owns
 * the flush cadence via the timer started here.
 *
 * The database is opened HERE, so whichever thread constructs the core is the
 * only thread that touches bun:sqlite.
 */
export class WriterCore {
  readonly #config: WriterConfig;
  readonly #db: IndexDb;
  readonly #onCommit: WriterCoreOptions["onCommit"];
  #turns: TurnRow[] = [];
  #batchIds: number[] = [];
  /** Prompt-only jobs staged for this batch (no turn row accompanies them). */
  #promptJobs = 0;
  /** Request-metadata rows staged for this batch (metadata-only, no body). */
  #metadata: RequestMetadataRecord[] = [];
  #prompts = new Map<string, PromptVersionWrite>();
  #seen = new Map<string, { createdAt: string; seenCount: number }>();
  #flushCount = 0;
  #closed = false;
  #flushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: WriterConfig, opts: WriterCoreOptions = {}) {
    this.#config = config;
    this.#onCommit = opts.onCommit;
    // Pre-create the roots (0700) so the first body write cannot fail on a
    // missing dir; then tighten any pre-existing loose entries in the logging
    // tree (startup sweep — R21).
    ensureLogDir(config.dir);
    ensureLogDir(join(config.dir, config.sessionDir));
    this.#db = new IndexDb(config.indexPath);
    tightenLogTree(config.dir);
    const flushMs = Math.max(1, Math.floor(config.indexFlushMs));
    this.#flushTimer = setInterval(() => this.flushBatch(), flushMs);
    this.#flushTimer.unref();
  }

  /** Number of index batches committed. */
  get flushCount(): number {
    return this.#flushCount;
  }

  /**
   * Process one job. Returns true when this job tipped the staged batch over the
   * size cap and committed it. A failed body encode or write never blocks the
   * row: the row is staged anyway and marked shed. This is where the record is
   * serialized and encoded — on whichever thread owns the core (the worker in
   * production), never on the request thread.
   */
  apply(job: WireJob): boolean {
    const now = new Date().toISOString();
    if (job.kind === "prompt") {
      // Modular capture: the prompt library is recorded even when chat-turn
      // capture is off. There is no turn row and no body — just the version
      // sighting, committed with whatever else this batch carries.
      this.#recordPrompt(job.surface, now);
      this.#batchIds.push(job.id);
      this.#promptJobs += 1;
      return false;
    }
    if (job.kind === "metadata") {
      // Metadata has no body: staged as-is and committed in the same
      // transaction as any turn rows in this batch. Never shed at this layer.
      this.#metadata.push(job.record);
      this.#batchIds.push(job.id);
      if (this.#metadata.length >= DEFAULT_MAX_BATCH_TURNS) {
        this.flushBatch();
        return true;
      }
      return false;
    }
    const { meta } = job;
    let bodyFile: string | null = null;
    let bodyBytes: number | null = null;
    let bodyState: BodyState = "shed";

    if (job.turn !== null && meta.bodyState !== "shed") {
      const stored = encodeTurnOrNull(job.turn, meta);
      if (stored === null) {
        // Unserializable (a cycle, a BigInt, …): never a corrupt or missing
        // row — the metadata lands with the body ABSENT, marked `shed`.
        bodyState = "shed";
      } else if (stored.byteLength > this.#config.maxTurnBytes) {
        // A byte-clip of a UTF-8 JSON blob is NOT valid JSON: the stored file
        // would fail to parse and read back as an empty body. Instead of storing
        // a corrupt payload, drop the body honestly — the metadata row survives
        // and the body is ABSENT (marked `shed`), never corrupt.
        bodyState = "shed";
      } else {
        bodyState = meta.bodyState;
        const written = this.#writeBody(meta, stored);
        if (written) {
          bodyFile = written.file;
          bodyBytes = written.bytes;
        } else {
          bodyState = "shed";
        }
      }
    }

    this.#turns.push({
      sessionId: meta.sessionId,
      seq: meta.seq,
      requestedAt: meta.requestedAt,
      respondedAt: meta.respondedAt,
      modelRequested: meta.canonicalModel,
      modelServed: meta.modelServed ?? meta.invocationModel,
      backend: meta.backend,
      path: meta.translationPath,
      promptVersion: meta.promptVersion,
      stopReason: meta.stopReason,
      inputTokens: meta.inputTokens,
      outputTokens: meta.outputTokens,
      cacheReadTokens: meta.cacheReadTokens,
      latencyMs: meta.latencyMs,
      failover: meta.failover,
      errorClass: meta.errorClass,
      bodyFile,
      bodyBytes,
      bodyState,
      toolCalls: meta.toolCalls,
      subagentOf: meta.subagentOf,
      failoverEvents: meta.failoverEvents,
      telemetry: meta.telemetry ?? null,
      optimizer: meta.optimizer ?? null,
    });
    this.#batchIds.push(job.id);
    if (meta.promptSurface) this.#recordPrompt(meta.promptSurface, now);

    if (this.#turns.length >= DEFAULT_MAX_BATCH_TURNS) {
      this.flushBatch();
      return true;
    }
    return false;
  }

  /**
   * Commit the staged rows as ONE transaction: the turn rows, their incremental
   * `sessions` rollup (which now travels with the inserts) and the prompt
   * versions. `IndexDb.commitFlush` owns the transaction and spools the batch on
   * failure, so a flush is a single commit covering the whole batch rather than
   * one commit per kind.
   */
  flushBatch(): void {
    if (this.#turns.length === 0 && this.#prompts.size === 0 && this.#metadata.length === 0) {
      return;
    }
    const turns = this.#turns;
    const ids = this.#batchIds;
    const prompts = [...this.#prompts.values()];
    const metadata = this.#metadata;
    const committed = turns.length + this.#promptJobs + metadata.length;
    this.#turns = [];
    this.#batchIds = [];
    this.#promptJobs = 0;
    this.#prompts = new Map();
    this.#metadata = [];
    try {
      this.#db.commitFlush(turns, prompts, metadata);
      this.#flushCount += 1;
      // The ids are reported only after the rows are durable (inserted, or
      // spooled for replay by IndexDb), so a caller may safely retire them.
      this.#onCommit?.(this.#flushCount, committed, ids);
    } catch (err) {
      logger.error("turn writer batch commit failed", { error: errorMessage(err) });
    }
  }

  /**
   * Prune TURN BODIES older than `retentionDays`: mark them `pruned` in the
   * index and delete the files. Prompt versions and index rows are kept
   * FOREVER — the prompt library is never aged out, by design. Returns the
   * number of files deleted; a no-op when retention is disabled.
   */
  prune(): number {
    const days = this.#config.retentionDays;
    let pruned = 0;
    if (days > 0) {
      try {
        // 1. Fresh sweep: mark full/truncated bodies past retention as pruned and
        //    delete their files.
        for (const rel of this.#db.pruneBodiesOlderThan(days).files) {
          pruned += this.#deleteBodyFile(rel);
        }
        // 2. Orphan sweep: a previous sweep may have marked rows pruned and then
        //    crashed before deleting their files. Those rows are no longer selected
        //    by pruneBodiesOlderThan, so delete their files here too.
        pruned += this.#deleteOrphanedBodies();
        // 3. Metadata rows share the same retention window (rolling cutoff,
        //    matching pruneBodiesOlderThan).
        const cutoff = new Date(Date.now() - days * MS_PER_DAY).toISOString();
        const prunedMeta = this.#db.pruneRequestMetadata(cutoff);
        if (prunedMeta > 0) {
          logger.info("turn writer pruned request metadata rows", { pruned: prunedMeta });
        }
      } catch (err) {
        logger.warn("turn writer retention sweep failed", { error: errorMessage(err) });
      }
    }
    // Tighten the logging tree on every sweep (after retention so a read-only
    // directory still fails deletion honestly), independent of retention (a
    // retentionDays=0 deployment still gets the permission sweep).
    tightenLogTree(this.#config.dir);
    return pruned;
  }

  /** Flush the pending batch, stop the timer and close the database. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#flushTimer !== null) {
      clearInterval(this.#flushTimer);
      this.#flushTimer = null;
    }
    this.flushBatch();
    this.#db.close();
  }

  /* ------------------------------- private ------------------------------ */

  /** Compress and atomically write one body; null on failure (never throws). */
  #writeBody(
    meta: TurnJobMeta,
    data: Uint8Array,
  ): { readonly file: string; readonly bytes: number } | null {
    try {
      const compressed = this.#config.compress;
      const stored = compressed
        ? zstd.zstdCompressSync(data, { level: this.#config.zstdLevel })
        : data;
      const dir = sessionDirOf(this.#config, meta.sessionId);
      ensureLogDir(dir);
      const file = join(dir, bodyFileName(meta.seq, meta.requestedAt, meta.sessionId, compressed));
      writeFileAtomic(file, stored);
      return { file: relative(resolve(this.#config.dir), file), bytes: stored.byteLength };
    } catch (err) {
      logger.error("turn writer failed to write body file", {
        session: meta.sessionId,
        seq: meta.seq,
        error: errorMessage(err),
      });
      return null;
    }
  }

  /**
   * Stage a prompt version, tracking its absolute seen count across the run.
   * The `#seen` map is bounded (LRU): on eviction the next sighting re-reads
   * `createdAt` / `seenCount` from the DB via the METADATA-ONLY accessor, so an
   * eviction costs a read, never correctness — and never materializes the
   * version's ~244 KB of tool schemas.
   */
  #recordPrompt(surface: PromptSurface, now: string): void {
    let seen = this.#seen.get(surface.hash);
    if (!seen) {
      const existing = this.#db.getPromptVersionMeta(surface.hash);
      const createdAt = existing && existing.createdAt.length > 0 ? existing.createdAt : now;
      seen = { createdAt, seenCount: existing?.seenCount ?? 0 };
    }
    seen.seenCount += 1;
    // Re-insert as most-recent, then evict the oldest past the cap.
    this.#seen.delete(surface.hash);
    this.#seen.set(surface.hash, seen);
    if (this.#seen.size > MAX_SEEN_SURFACES) {
      const oldest = this.#seen.keys().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
    this.#batchPrompt(surface, now, seen.createdAt, seen.seenCount);
  }

  /** Stage (last write wins per hash in a batch) one prompt-version record. */
  #batchPrompt(
    surface: PromptSurface,
    lastSeen: string,
    createdAt: string,
    seenCount: number,
  ): void {
    this.#prompts.set(surface.hash, {
      hash: surface.hash,
      createdAt,
      lastSeen,
      seenCount,
      systemBytes: surface.systemBytes,
      toolsBytes: surface.toolsBytes,
      system: partRef(surface.systemJson),
      tools: partRef(surface.toolsJson),
      injected: partRef(surface.injectedJson),
    });
  }

  /** Resolve a stored `body_file` to an absolute path, contained under the root. */
  #bodyAbsolutePath(rel: string): string | null {
    const base = resolve(this.#config.dir);
    const abs = resolve(base, rel);
    if (abs !== base && !abs.startsWith(base + sep)) return null;
    return abs;
  }

  /** Delete one body file; counts a REAL deletion, never a missing-file no-op. */
  #deleteBodyFile(rel: string): number {
    const abs = this.#bodyAbsolutePath(rel);
    if (abs === null) return 0;
    if (!existsSync(abs)) return 0;
    try {
      rmSync(abs, { force: true });
      return 1;
    } catch (err) {
      logger.warn("turn writer failed to delete pruned body", {
        file: rel,
        error: errorMessage(err),
      });
      return 0;
    }
  }

  /** Delete files left behind by a sweep that marked rows pruned then crashed. */
  #deleteOrphanedBodies(): number {
    let deleted = 0;
    try {
      for (const session of this.#db.listSessions()) {
        for (const turn of this.#db.listTurns(session.id)) {
          if (turn.bodyState === "pruned" && turn.bodyFile !== null) {
            deleted += this.#deleteBodyFile(turn.bodyFile);
          }
        }
      }
    } catch (err) {
      logger.warn("turn writer orphan sweep failed", { error: errorMessage(err) });
    }
    return deleted;
  }
}

/* ------------------------------------------------------------------ *
 * InlineWriter: same core, processed on the calling thread
 * ------------------------------------------------------------------ */

/** Writer lifecycle: open accepts jobs, closing/closed do not. */
type WriterState = "open" | "closing" | "closed";

/**
 * In-process writer. Jobs are chained onto one promise so they are processed in
 * order, and `flush` awaits the chain before committing. Used by tests and as
 * the fallback when a Worker is not wanted; it performs the real compression,
 * file write and index work (it is not a stub) but does block the calling thread
 * for the duration of each job, which is exactly why `WorkerWriter` exists.
 */
export class InlineWriter implements TurnWriter {
  readonly #config: WriterConfig;
  readonly #core: WriterCore;
  #chain: Promise<void> = Promise.resolve();
  #state: WriterState = "open";
  #depth = 0;
  #inFlightBytes = 0;
  #shedCount = 0;
  #writtenCount = 0;
  #nextId = 1;
  #pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: WriterConfig) {
    this.#config = config;
    // Count committed rows, matching WorkerWriter's `writtenCount` semantics.
    this.#core = new WriterCore(config, {
      onCommit: (_flushCount, turns) => {
        this.#writtenCount += turns;
      },
    });
    this.#pruneTimer = setInterval(() => void this.pruneBodies(), PRUNE_TICK_MS);
    this.#pruneTimer.unref();
  }

  write(job: WriterJob): void {
    if (this.#state !== "open") {
      if (job.kind === "metadata") {
        logger.warn("turn writer is not open; dropping metadata", {
          requestId: job.record.requestId,
        });
      } else {
        logger.warn("turn writer is not open; dropping turn", { session: job.turn.sessionId });
      }
      return;
    }
    if (job.kind === "metadata") {
      // Metadata-only: zero body bytes, so the in-flight byte budget never
      // sheds it. Only the bounded queue depth can drop it (with a warn).
      if (this.#depth >= DEFAULT_MAX_QUEUE_DEPTH) {
        this.#shedCount += 1;
        logger.warn("turn writer queue saturated; dropping metadata", {
          requestId: job.record.requestId,
        });
        return;
      }
      const wire: WireJob = { kind: "metadata", id: this.#nextId++, record: job.record };
      this.#depth += 1;
      this.#chain = this.#chain.then(() => this.#consume(wire, 0));
      return;
    }
    const shed =
      this.#inFlightBytes >= this.#config.inFlightBudgetBytes ||
      this.#depth >= DEFAULT_MAX_QUEUE_DEPTH;
    const wire = buildWireJob(this.#nextId++, job, shed);
    const bytes = estimateWireBytes(wire);
    if (shed) this.#shedCount += 1;
    else this.#inFlightBytes += bytes;
    this.#depth += 1;
    this.#chain = this.#chain.then(() => this.#consume(wire, bytes));
  }

  writePrompt(surface: PromptSurface): void {
    if (this.#state !== "open") {
      logger.warn("turn writer is not open; dropping prompt sighting");
      return;
    }
    const bytes = promptSurfaceBytes(surface);
    const shed =
      this.#inFlightBytes >= this.#config.inFlightBudgetBytes ||
      this.#depth >= DEFAULT_MAX_QUEUE_DEPTH;
    if (shed) {
      // A prompt sighting has no body to keep and no row of its own: under
      // pressure it is dropped whole (it is re-sighted on the next request that
      // runs under that surface). Same shed policy as write(), so a burst of
      // ~244 KB tool schemas cannot grow the queue without bound.
      this.#shedCount += 1;
      logger.warn("turn writer shedding prompt sighting", { hash: surface.hash });
      return;
    }
    const wire: WireJob = { kind: "prompt", id: this.#nextId++, surface };
    this.#inFlightBytes += bytes;
    this.#depth += 1;
    this.#chain = this.#chain.then(() => this.#consume(wire, bytes));
  }

  async flush(): Promise<void> {
    if (this.#state === "closed") return;
    await this.#chain;
    this.#core.flushBatch();
  }

  async close(): Promise<void> {
    if (this.#state !== "open") return;
    this.#state = "closing";
    await this.#chain;
    this.#core.close();
    this.#state = "closed";
    if (this.#pruneTimer !== null) {
      clearInterval(this.#pruneTimer);
      this.#pruneTimer = null;
    }
  }

  async pruneBodies(): Promise<number> {
    if (this.#state !== "open") return 0;
    await this.#chain;
    return this.#core.prune();
  }

  stats(): WriterStats {
    return {
      queueDepth: this.#depth,
      shedCount: this.#shedCount,
      flushCount: this.#core.flushCount,
      writtenCount: this.#writtenCount,
      inFlightBytes: this.#inFlightBytes,
    };
  }

  /** Apply one job; never throws, always releases its queue slot. */
  #consume(wire: WireJob, bytes: number): void {
    try {
      this.#core.apply(wire);
    } catch (err) {
      logger.error("turn writer failed to apply job", {
        kind: wire.kind,
        ...(wire.kind === "turn" ? { seq: wire.meta.seq } : {}),
        error: errorMessage(err),
      });
    } finally {
      this.#inFlightBytes -= bytes;
      this.#depth -= 1;
    }
  }
}

/* ------------------------------------------------------------------ *
 * WorkerWriter: same core, run on a dedicated thread
 * ------------------------------------------------------------------ */

/** An accepted job plus the estimated body bytes it contributes to the budget. */
interface Envelope {
  /** The job as it will be (re-)sent; replaced by its body-less form once posted. */
  wire: WireJob;
  bytes: number;
  /**
   * True once its record has been cloned out to the worker. The envelope no
   * longer holds the record (it lives in the worker now), so a crash cannot
   * re-send it and the job is already in its body-less form.
   */
  bodySent: boolean;
}

/**
 * Production writer. The main thread only posts each job as a structured clone
 * of the record; serialization, encoding, compression, the file write and every
 * sqlite call happen in `writer-worker.ts`.
 *
 * Two independent trackers guard correctness:
 *   - `#inflight` is the flow-control window (`DEFAULT_MAX_OUTSTANDING` jobs) and
 *     is retired by the per-job `written` ack;
 *   - `#uncommitted` holds every accepted job until the worker reports its row
 *     COMMITTED. A batch commit lags the ack, so this is what a crash re-sends.
 * A crash therefore loses only bodies, never metadata: an uncommitted job whose
 * record was cloned out is re-queued BODY-LESS and marked shed, while a job
 * still queued keeps its body.
 */
export class WorkerWriter implements TurnWriter {
  readonly #config: WriterConfig;
  #worker: Worker | null = null;
  #ready = false;
  #state: WriterState = "open";
  /** Accepted, not yet posted (record still held on this thread). */
  #queued: Envelope[] = [];
  /** Posted, awaiting the worker's `written` ack (record cloned out). */
  #inflight = new Map<number, Envelope>();
  /** Accepted, not yet committed to the index (superset of queued + inflight). */
  #uncommitted = new Map<number, Envelope>();
  #inFlightBytes = 0;
  #shedCount = 0;
  #writtenCount = 0;
  #flushCount = 0;
  #crashes = 0;
  #generation = 0;
  #nextId = 1;
  #requestSeq = 1;
  #waiters = new Map<number, (msg: WriterResponse) => void>();
  /** Control requests awaiting a reply; re-sent to a replacement worker. */
  #pendingRequests = new Map<number, WriterRequest>();
  #drainWaiters: Array<() => void> = [];
  #pruneTimer: ReturnType<typeof setInterval> | null = null;
  #respawnTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Set only when the Worker could not be constructed at all and no job was yet
   * in flight: writes then happen in-process instead of queueing forever. Briefly
   * blocking the event loop is a far better trade than losing every turn's
   * metadata, which is exactly what a permanently unspawned queue would do.
   */
  #fallback: InlineWriter | null = null;

  constructor(config: WriterConfig) {
    this.#config = config;
    this.#spawn();
    this.#pruneTimer = setInterval(() => void this.pruneBodies(), PRUNE_TICK_MS);
    this.#pruneTimer.unref();
  }

  write(job: WriterJob): void {
    if (this.#fallback !== null) {
      this.#fallback.write(job);
      return;
    }
    if (this.#state !== "open") {
      if (job.kind === "metadata") {
        logger.warn("turn writer is not open; dropping metadata", {
          requestId: job.record.requestId,
        });
      } else {
        logger.warn("turn writer is not open; dropping turn", { session: job.turn.sessionId });
      }
      return;
    }
    if (job.kind === "metadata") {
      // Metadata-only: zero body bytes, so the body budget never sheds it.
      // Only the bounded queue depth can drop it (with a warn).
      if (this.#uncommitted.size >= DEFAULT_MAX_QUEUE_DEPTH) {
        this.#shedCount += 1;
        logger.warn("turn writer queue saturated; dropping metadata", {
          requestId: job.record.requestId,
        });
        return;
      }
      const wire: WireJob = { kind: "metadata", id: this.#nextId++, record: job.record };
      const env: Envelope = { wire, bytes: 0, bodySent: false };
      this.#queued.push(env);
      this.#uncommitted.set(wire.id, env);
      this.#pump();
      return;
    }
    const shed =
      this.#inFlightBytes >= this.#config.inFlightBudgetBytes ||
      this.#uncommitted.size >= DEFAULT_MAX_QUEUE_DEPTH;
    const wire = buildWireJob(this.#nextId++, job, shed);
    const bytes = estimateWireBytes(wire);
    if (shed) this.#shedCount += 1;
    else this.#inFlightBytes += bytes;
    const env: Envelope = { wire, bytes, bodySent: false };
    this.#queued.push(env);
    this.#uncommitted.set(wire.id, env);
    this.#pump();
  }

  writePrompt(surface: PromptSurface): void {
    if (this.#fallback !== null) {
      this.#fallback.writePrompt(surface);
      return;
    }
    if (this.#state !== "open") {
      logger.warn("turn writer is not open; dropping prompt sighting");
      return;
    }
    const bytes = promptSurfaceBytes(surface);
    const shed =
      this.#inFlightBytes >= this.#config.inFlightBudgetBytes ||
      this.#uncommitted.size >= DEFAULT_MAX_QUEUE_DEPTH;
    if (shed) {
      // No body, no row of its own: under pressure the sighting is dropped whole
      // (re-sighted on the next request under that surface). Same policy as
      // write(), so a burst of prompt-only sightings cannot grow the queue
      // without bound.
      this.#shedCount += 1;
      logger.warn("turn writer shedding prompt sighting", { hash: surface.hash });
      return;
    }
    const wire: WireJob = { kind: "prompt", id: this.#nextId++, surface };
    const env: Envelope = { wire, bytes, bodySent: false };
    this.#inFlightBytes += bytes;
    this.#queued.push(env);
    this.#uncommitted.set(wire.id, env);
    this.#pump();
  }

  async flush(): Promise<void> {
    if (this.#fallback !== null) return this.#fallback.flush();
    if (this.#state === "closed") return;
    // Apply everything, force a commit, and repeat in case a crash re-queued a
    // job after the commit. One pass is the norm.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await this.#drainApplied();
      if (this.#uncommitted.size === 0) return;
      if (!this.#ready || this.#worker === null) return;
      await this.#request("flush");
    }
  }

  async close(): Promise<void> {
    const fallback = this.#fallback;
    if (fallback !== null) {
      this.#state = "closed";
      if (this.#pruneTimer !== null) {
        clearInterval(this.#pruneTimer);
        this.#pruneTimer = null;
      }
      await fallback.close();
      return;
    }
    if (this.#state !== "open") return;
    this.#state = "closing";
    try {
      await this.flush();
      // Request the close round-trip even when the worker is not ready: #request
      // answers the not-ready case with an error response, so teardown still
      // completes cleanly after a crash, and the branch is exercised by tests.
      await this.#request("close");
    } finally {
      this.#state = "closed";
      if (this.#pruneTimer !== null) {
        clearInterval(this.#pruneTimer);
        this.#pruneTimer = null;
      }
      if (this.#respawnTimer !== null) {
        clearTimeout(this.#respawnTimer);
        this.#respawnTimer = null;
      }
      this.#disposeWorker();
      this.#ready = false;
      this.#releaseWaiters();
    }
  }

  async pruneBodies(): Promise<number> {
    if (this.#fallback !== null) return this.#fallback.pruneBodies();
    if (this.#state !== "open" || !this.#ready || this.#worker === null) return 0;
    const resp = await this.#request("prune");
    return resp.type === "pruned" ? resp.pruned : 0;
  }

  stats(): WriterStats {
    if (this.#fallback !== null) return this.#fallback.stats();
    return {
      queueDepth: this.#uncommitted.size,
      shedCount: this.#shedCount,
      flushCount: this.#flushCount,
      writtenCount: this.#writtenCount,
      inFlightBytes: this.#inFlightBytes,
    };
  }

  /* ------------------------------- private ------------------------------ */

  /** Start (or restart) the worker and hand it the writer config. */
  #spawn(): void {
    const generation = ++this.#generation;
    try {
      const worker = new Worker(new URL("./writer-worker.ts", import.meta.url).href);
      // Handlers are generation-guarded so a terminated worker's late `error` /
      // `close` events cannot be mistaken for a crash of its successor.
      const current = (): boolean => generation === this.#generation;
      worker.onmessage = (ev: MessageEvent) => {
        if (current()) this.#onMessage(ev.data as WriterResponse);
      };
      worker.onerror = (ev: ErrorEvent) => {
        if (current()) this.#onCrash(errorMessage(ev.error ?? ev));
      };
      worker.addEventListener("messageerror", () => {
        if (current()) this.#onCrash("worker messageerror");
      });
      // A worker that exits without an error event (abrupt thread death) would
      // otherwise leave `flush` waiting forever; treat a close as a crash too.
      worker.addEventListener("close", () => {
        if (current() && this.#state !== "closed") this.#onCrash("worker exited");
      });
      this.#worker = worker;
      worker.postMessage({ type: "init", config: this.#config } satisfies WriterRequest);
    } catch (err) {
      // Boot-time failure (nothing queued yet): degrade to in-process writes so
      // metadata is still recorded. A mid-flight respawn failure keeps the loud
      // path instead, because queued jobs cannot be moved across cleanly.
      if (this.#uncommitted.size === 0 && this.#fallback === null) {
        logger.error("turn writer could not start worker; writing in-process instead", {
          error: errorMessage(err),
        });
        this.#fallback = new InlineWriter(this.#config);
        return;
      }
      logger.error("turn writer could not start worker; jobs will queue", {
        error: errorMessage(err),
      });
    }
  }

  /** Detach handlers (invalidating them) and terminate the current worker. */
  #disposeWorker(): void {
    this.#generation += 1;
    const worker = this.#worker;
    this.#worker = null;
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
  }

  #onMessage(msg: WriterResponse): void {
    switch (msg.type) {
      case "ready":
        this.#ready = true;
        this.#crashes = 0;
        this.#repostPending();
        this.#pump();
        break;
      case "written":
        // The window slot is free; retirement from the budget waits on commit.
        this.#inflight.delete(msg.id);
        this.#pump();
        this.#checkDrained();
        break;
      case "committed":
        this.#flushCount = msg.flushCount;
        this.#retireCommitted(msg.ids);
        break;
      case "flushed":
        this.#flushCount = msg.flushCount;
        this.#resolveWaiter(msg.id, msg);
        break;
      case "pruned":
      case "closed":
        this.#resolveWaiter(msg.id, msg);
        break;
      case "error":
        logger.error("turn writer worker reported an error", {
          request: msg.id ?? -1,
          error: msg.message,
        });
        if (msg.id === null) {
          // An id:null error is an INIT failure (the worker never became ready).
          // Without recovery the writer would wedge on a zombie worker forever:
          // treat it as a crash so the worker is respawned with backoff.
          this.#onCrash(msg.message);
          break;
        }
        if (this.#pendingRequests.has(msg.id)) {
          // A control request (flush/prune/close) failed: resolve its waiter.
          this.#resolveWaiter(msg.id, msg);
          break;
        }
        // A job the worker failed to apply: retire it from the in-flight window
        // and re-queue it (body-less if its body was transferred) so a run of
        // job errors cannot wedge the pump at DEFAULT_MAX_OUTSTANDING.
        this.#onJobError(msg.id);
        break;
    }
  }

  /** Post queued jobs while there is room in the in-flight window. */
  #pump(): void {
    const worker = this.#worker;
    if (!worker || !this.#ready || this.#state === "closed") return;
    while (this.#queued.length > 0 && this.#inflight.size < DEFAULT_MAX_OUTSTANDING) {
      const env = this.#queued.shift();
      if (!env) break;
      const wire = env.wire;
      this.#inflight.set(wire.id, env);
      if (wire.kind === "prompt") {
        // No body, nothing to encode: the surface is structured-cloned as-is.
        worker.postMessage({
          type: "prompt",
          id: wire.id,
          surface: wire.surface,
        } satisfies WriterRequest);
        continue;
      }
      if (wire.kind === "metadata") {
        // No body, nothing to encode: the record is structured-cloned as-is.
        worker.postMessage({
          type: "metadata",
          id: wire.id,
          record: wire.record,
        } satisfies WriterRequest);
        continue;
      }
      // The record is structured-cloned to the worker, which serializes,
      // encodes, compresses and writes it off this thread. `postMessage` can
      // only throw synchronously here for a value that cannot be cloned (a
      // function, …); that job is re-queued BODY-LESS, exactly like a job the
      // worker failed to apply, so its metadata still lands.
      try {
        worker.postMessage({
          type: "job",
          id: wire.id,
          meta: wire.meta,
          turn: wire.turn,
        } satisfies WriterRequest);
      } catch (err) {
        logger.error("turn writer could not post job to the worker", {
          seq: wire.meta.seq,
          error: errorMessage(err),
        });
        this.#inflight.delete(wire.id);
        if (wire.turn === null) {
          // Even a body-less job cannot be posted: the thread boundary itself
          // is broken. Keep the job at the head of the queue for the crash /
          // ready path instead of spinning on it here.
          this.#queued.unshift(env);
          return;
        }
        this.#requeueBodyLess(env, wire);
        continue;
      }
      if (wire.turn !== null) {
        // Handed over: drop this thread's reference so a posted body is never
        // retained on the request thread. A crash now re-queues it body-less.
        env.wire = shedWire(wire);
        env.bodySent = true;
      }
    }
    this.#checkDrained();
  }

  /** Wait until nothing is queued or in flight. */
  #drainApplied(): Promise<void> {
    if (this.#queued.length === 0 && this.#inflight.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#drainWaiters.push(resolve));
  }

  #checkDrained(): void {
    if (this.#queued.length > 0 || this.#inflight.size > 0) return;
    if (this.#drainWaiters.length === 0) return;
    const waiters = this.#drainWaiters;
    this.#drainWaiters = [];
    for (const w of waiters) w();
  }

  /** Retire jobs the worker reported committed, releasing their budget bytes. */
  #retireCommitted(ids: readonly number[]): void {
    for (const id of ids) {
      const env = this.#uncommitted.get(id);
      if (!env) continue;
      this.#uncommitted.delete(id);
      this.#writtenCount += 1;
      this.#inFlightBytes = Math.max(0, this.#inFlightBytes - env.bytes);
    }
  }

  /** Send a control request and resolve with the worker's reply. */
  #request(kind: "flush" | "prune" | "close"): Promise<WriterResponse> {
    const worker = this.#worker;
    if (!worker || !this.#ready) {
      return Promise.resolve({ type: "error", id: null, message: "worker not ready" });
    }
    const id = this.#requestSeq++;
    const request: WriterRequest =
      kind === "flush"
        ? { type: "flush", id }
        : kind === "prune"
          ? { type: "prune", id }
          : { type: "close", id };
    this.#pendingRequests.set(id, request);
    return new Promise<WriterResponse>((resolve) => {
      this.#waiters.set(id, resolve);
      worker.postMessage(request);
    });
  }

  /** Re-send every control request the dead worker never answered. */
  #repostPending(): void {
    const worker = this.#worker;
    if (!worker) return;
    for (const request of this.#pendingRequests.values()) worker.postMessage(request);
  }

  #resolveWaiter(id: number, msg: WriterResponse): void {
    this.#pendingRequests.delete(id);
    const waiter = this.#waiters.get(id);
    if (!waiter) return;
    this.#waiters.delete(id);
    waiter(msg);
  }

  /** Fail every outstanding waiter so a dying writer never hangs a caller. */
  #releaseWaiters(): void {
    for (const [id, waiter] of this.#waiters) {
      waiter({ type: "error", id, message: "turn writer closed" });
    }
    this.#waiters.clear();
    this.#pendingRequests.clear();
    this.#checkDrained();
  }

  /**
   * Recover a single job the worker reported as failed to apply. Its slot in the
   * in-flight window must be released and the job re-queued, or sixteen such
   * errors would permanently stall the pump. A cloned-out turn body is lost, so
   * it is re-sent body-less and marked shed; a prompt sighting carries no body
   * and is re-sent intact. Metadata is never lost.
   */
  #onJobError(id: number): void {
    const env = this.#inflight.get(id) ?? this.#uncommitted.get(id);
    if (!env) return;
    this.#inflight.delete(id);
    const wire = env.wire;
    if (wire.kind === "turn") {
      this.#requeueBodyLess(env, wire);
    } else {
      this.#queued.push(env);
      this.#uncommitted.set(id, env);
    }
    this.#pump();
    this.#checkDrained();
  }

  /**
   * Put a turn job back at the end of the queue in its body-less form: its body
   * counts as shed, its budget estimate is released and the same envelope
   * stays tracked in `#uncommitted`, so the metadata row still lands.
   */
  #requeueBodyLess(env: Envelope, wire: WireTurnJob): void {
    this.#shedCount += 1;
    this.#inFlightBytes = Math.max(0, this.#inFlightBytes - env.bytes);
    env.wire = shedWire(wire);
    env.bytes = 0;
    env.bodySent = false;
    this.#queued.push(env);
    this.#uncommitted.set(wire.id, env);
  }

  /**
   * Recover from a worker crash with bounded backoff. Only COMMITTED rows are
   * durable, so every uncommitted job is re-queued: one whose record was
   * cloned out is already body-less (it was shed at hand-over) and counted as
   * shed here, one still queued keeps its body.
   */
  #onCrash(reason: string): void {
    if (this.#state === "closed") return;
    this.#crashes += 1;
    this.#ready = false;
    const survivors = [...this.#uncommitted.values()].sort((a, b) => a.wire.id - b.wire.id);
    logger.error("turn writer worker crashed; respawning", {
      reason,
      crashes: this.#crashes,
      requeued: survivors.length,
    });
    const rebuilt: Envelope[] = [];
    for (const env of survivors) {
      const wire = env.wire;
      // A prompt sighting carries no body, so a crash can always re-send it
      // intact. Only a turn record that was cloned out is lost — its envelope
      // was already reduced to the body-less form at hand-over.
      const bodyLost = wire.kind === "turn" && env.bodySent;
      if (bodyLost) this.#shedCount += 1;
      env.bodySent = false;
      if (bodyLost) env.bytes = 0;
      rebuilt.push(env);
    }
    this.#inflight.clear();
    this.#queued = rebuilt;
    this.#uncommitted = new Map(rebuilt.map((env) => [env.wire.id, env]));
    this.#inFlightBytes = rebuilt.reduce((sum, env) => sum + env.bytes, 0);
    this.#disposeWorker();
    const delay = Math.min(50 * 2 ** Math.min(this.#crashes - 1, 7), 5_000);
    this.#respawnTimer = setTimeout(() => {
      this.#respawnTimer = null;
      if (this.#state !== "closed") this.#spawn();
    }, delay);
    this.#respawnTimer.unref();
  }
}

/* ------------------------------------------------------------------ *
 * Factory
 * ------------------------------------------------------------------ */

/** Construct the requested writer implementation. */
export function createWriter(config: WriterConfig, mode: WriterMode): TurnWriter {
  return mode === "inline" ? new InlineWriter(config) : new WorkerWriter(config);
}
