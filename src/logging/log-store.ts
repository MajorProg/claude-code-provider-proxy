/**
 * Config-gated request/response logging — the request-path face of the turn log.
 *
 * This is the seam every caller uses (capture, the /api/logs routes, tests). It
 * is deliberately thin: the WRITE side is enqueue-only and the READ side is
 * served entirely from the SQLite index.
 *
 * Capture is MODULAR (`logging.capture`): the prompt library (system prompts +
 * tool schemas + injected envelopes) and per-turn chat capture are independent
 * switches, both master-gated by `logging.enabled`.
 *
 * Write path (recordTurn / recordSystemPrompt / recordPromptSurface): NO
 * compression, NO file write, NO SQLite on the caller's thread — those are the
 * exact costs the old per-turn `_summary.json` rewrite paid on every request.
 * Each call builds a small job and hands it to a {@link TurnWriter}, which owns
 * zstd compression, the per-turn body file and the batched `index.db` commit. A
 * WorkerWriter runs that work on
 * a dedicated thread (bun:sqlite is synchronous and would otherwise stall the
 * event loop); an InlineWriter runs it on the calling thread (tests / fallback).
 *
 * Read path (listSessions / listTurns / getTurn / listPromptVersions /
 * getPromptVersion / getPromptVersionMeta / statsForPromptVersion): served from
 * the index via this store's OWN read
 * connection, so reads never depend on, or block, the writer's thread. A turn's
 * body is a single zstd file, decompressed on read ({@link getTurnBody}) with
 * Bun's ASYNC zstd API — the inflation runs on the runtime's thread pool, with
 * a bounded number of concurrent inflations ({@link BodyInflator}), so a large
 * body never blocks the event loop the way the synchronous API did.
 *
 * Prompt versions: the FULL instruction surface (system + tool schemas + injected
 * instruction envelopes) is fingerprinted as one unit by `prompt-surface.ts`. A
 * turn links to the version it ran under via `turn.promptSurface`; when a caller
 * predates that wiring it falls back to the system-only version recorded through
 * {@link recordSystemPrompt}. The fallback is honest — a system-only fingerprint,
 * never a names-only surface dressed up as the complete one.
 *
 * All storage is best-effort and MUST NOT affect the proxy response path: a
 * logging failure is swallowed (logged to console) so inference is never broken.
 * When disabled, every method is a no-op.
 */
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { LoggingConfig } from "../config.ts";
import type { UpstreamError } from "../errors.ts";
import { IndexDb, type ListTurnsOptions } from "./index-db.ts";
import type {
  AnalyticsRow,
  ListRequestMetadataOptions,
  OptimizerAnalytics,
  PromptSurface,
  PromptVersionMeta,
  PromptVersionRecord,
  PromptVersionStats,
  RequestMetadataFilters,
  RequestMetadataList,
  RequestMetadataRecord,
  RequestMetadataSummary,
  SessionSummary,
  TurnMeta,
  TurnOptimizerRecord,
  TurnRecord,
  TurnTelemetryRecord,
  WriterConfig,
  WriterJob,
} from "./log-types.ts";
import { errorMessage, logger } from "./logger.ts";
import { ensureLogDir } from "./permissions.ts";
import { computePromptSurface } from "./prompt-surface.ts";
import { UpstreamErrorCapture, type UpstreamErrorMeta } from "./upstream-errors.ts";
import { createWriter, type TurnWriter, type WriterMode } from "./writer.ts";

/**
 * Re-export the turn record shape so this module stays a single import site for
 * the log subsystem (capture helpers and tests import `TurnRecord` from here).
 */
export type { RequestMetadataRecord, TurnRecord } from "./log-types.ts";

/** Index database filename, resolved under `logging.dir`. */
const INDEX_FILE = "index.db";

/**
 * Bound on the in-memory per-session seq map (LRU by recency). A long-lived
 * process with many distinct sessions must not grow it without bound; only a
 * session this large has rolled off ever re-starts its numbering.
 */
const MAX_SEQ_ENTRIES = 100_000;

/**
 * Bound on the system-only prompt-surface cache used by the `recordSystemPrompt`
 * fallback. It bridges the (awaited) `recordSystemPrompt` -> `recordTurn` pair of
 * one live capture, so it only ever needs the in-flight working set.
 */
const MAX_SYSTEM_SURFACES = 512;

/**
 * Bun's ASYNC zstd API. Present at runtime but absent from the pinned
 * `@types/bun`, so it is surfaced through a narrow typed view rather than a cast
 * at the call site. Only decompression is needed here — compression belongs to
 * the writer.
 */
interface ZstdApi {
  zstdDecompress(input: Uint8Array): Promise<Uint8Array>;
}

const zstd = Bun as unknown as ZstdApi;

/** Most turn bodies inflated at once; further reads wait their turn (FIFO). */
const MAX_CONCURRENT_INFLATES = 4;

/** Inflate one zstd frame off the event loop (Bun's thread pool). */
function inflateZstd(buf: Uint8Array): Promise<Uint8Array> {
  return zstd.zstdDecompress(buf);
}

/**
 * Bounded async zstd inflation for the READ side. Bun's async API does the work
 * on its thread pool, so `await` here yields the event loop (the synchronous
 * `zstdDecompressSync` blocked it for the whole decode — milliseconds per large
 * body, on the same loop that serves inference). The bound keeps a burst of
 * viewer/export requests from holding N decompressed buffers at once: at most
 * `limit` inflations run concurrently, the rest wait in FIFO order and take over
 * a slot as one frees.
 *
 * `close` waits for the running inflations so a torn-down store never has a
 * decode still in flight after it. There is no handle to unref or terminate —
 * the thread-pool job cannot be cancelled — which is why waiting is the cleanup.
 */
export class BodyInflator {
  readonly #limit: number;
  readonly #inflate: (buf: Uint8Array) => Promise<Uint8Array>;
  #active = 0;
  /** Inflations waiting for a slot; resolved with the slot handed over. */
  #waiting: Array<() => void> = [];
  /** `close()` callers waiting for the last inflation to finish. */
  #idle: Array<() => void> = [];

  constructor(
    limit: number = MAX_CONCURRENT_INFLATES,
    inflate: (buf: Uint8Array) => Promise<Uint8Array> = inflateZstd,
  ) {
    this.#limit = limit;
    this.#inflate = inflate;
  }

  /** Inflate one frame, waiting for a slot when the bound is reached. */
  async inflate(buf: Uint8Array): Promise<Uint8Array> {
    await this.#acquire();
    try {
      return await this.#inflate(buf);
    } finally {
      this.#release();
    }
  }

  /**
   * Resolve once no inflation is running or waiting (a drained inflator). The
   * store calls this after closing its reader, so no NEW body read can start;
   * a read that already passed the index lookup and starts inflating after this
   * resolved simply finishes on its own — there is no handle to leak.
   */
  async close(): Promise<void> {
    if (this.#active === 0) return;
    await new Promise<void>((resolve) => this.#idle.push(resolve));
  }

  async #acquire(): Promise<void> {
    if (this.#active < this.#limit) {
      this.#active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  #release(): void {
    const next = this.#waiting.shift();
    if (next !== undefined) {
      next(); // the slot is handed over directly; #active stays
      return;
    }
    this.#active -= 1;
    if (this.#active === 0) {
      const idle = this.#idle;
      this.#idle = [];
      for (const resolve of idle) resolve();
    }
  }
}

/**
 * Decode one stored body file. The stored EXTENSION is authoritative: a
 * `.json.zst` body is a zstd frame (inflated off the event loop), anything else
 * is plain JSON (written when `logging.compression.enabled` was off). Both forms
 * coexist, so flipping the switch never strands previously written bodies.
 */
async function decodeBody(
  file: string,
  buf: Uint8Array,
  inflator: BodyInflator,
): Promise<Uint8Array> {
  return file.endsWith(".zst") ? inflator.inflate(buf) : buf;
}

/**
 * Remove every prompt-library link from a turn record. Used when the
 * `systemPrompts` module is off: the writer derives a version hash from any
 * surviving `promptSurface`, so merely not persisting the surface is not
 * enough — the link itself must be gone or the turn would point at a version
 * the library never stored.
 */
function withoutPromptLink(turn: TurnRecord): TurnRecord {
  const { promptSurface, promptVersion, ...rest } = turn;
  void promptSurface;
  void promptVersion;
  return { ...rest, systemHash: null };
}

/** Options for {@link LogStore}. */
export interface LogStoreOptions {
  /**
   * Which writer implementation to run. `worker` (the default) keeps the
   * synchronous compression + SQLite work off the event loop in production;
   * `inline` runs it on the calling thread for deterministic tests / fallback.
   */
  readonly writerMode?: WriterMode;
}

/**
 * Persists logs to the index + compressed body files. Constructed once at
 * startup; a disabled instance is a cheap no-op used everywhere so callers need
 * no conditionals.
 */
export class LogStore {
  /** `logging.enabled`: a disabled store never opens the index or a writer. */
  private readonly enabled: boolean;
  /** `logging.capture.systemPrompts`: record the deduped prompt library. */
  private readonly captureSystem: boolean;
  /** `logging.capture.chatTurns`: record per-turn rows and body files. */
  private readonly captureTurns: boolean;
  /**
   * PC8 backstop (ms) on the streaming log-capture branch, from LoggingConfig.
   * The log branch is a follower (cancelled when the client branch ends); this
   * only caps a hung upstream whose client branch never ends.
   */
  readonly captureTimeoutMs: number;
  /** Per-turn body byte cap (exposed for the capture-layer body meter). */
  readonly maxTurnBytes: number;
  /** Global in-flight body byte budget (exposed for the capture-layer meter). */
  readonly inFlightBudgetBytes: number;

  /** Resolved writer configuration (the only storage knobs the writer needs). */
  private readonly writerConfig: WriterConfig;
  /** The enqueue target for turns; null when disabled. */
  private readonly writer: TurnWriter | null;
  /** This store's own read connection; null when disabled. */
  private readonly reader: IndexDb | null;
  /** Bounded off-event-loop zstd inflation for body reads; null when disabled. */
  private readonly inflator: BodyInflator | null;
  /** Opt-in raw upstream-error capture; null unless `capture.upstreamErrors`. */
  private readonly upstreamErrors: UpstreamErrorCapture | null;

  /** In-memory per-session sequence counters for stable turn ordering. */
  private readonly seq = new Map<string, number>();
  /** System-only prompt surfaces, keyed by hash (the recordSystemPrompt fallback). */
  private readonly systemSurfaces = new Map<string, PromptSurface>();

  /** Set once the store is torn down (hot-reload) so record* calls short-circuit. */
  private stopRequested = false;
  /** Set once close() has completed; makes teardown idempotent. */
  private closed = false;
  /** The in-flight teardown, shared so concurrent close() callers await ONE close. */
  private closePromise: Promise<void> | null = null;

  constructor(config: LoggingConfig, opts: LogStoreOptions = {}) {
    this.enabled = config.enabled;
    this.captureSystem = config.capture.systemPrompts;
    this.captureTurns = config.capture.chatTurns;
    this.captureTimeoutMs = config.captureTimeoutMs;
    this.maxTurnBytes = config.maxTurnBytes;
    this.inFlightBudgetBytes = config.inFlightBudgetBytes;
    this.writerConfig = {
      dir: config.dir,
      sessionDir: config.sessionDir,
      indexPath: join(config.dir, INDEX_FILE),
      retentionDays: config.retentionDays,
      maxTurnBytes: config.maxTurnBytes,
      inFlightBudgetBytes: config.inFlightBudgetBytes,
      indexFlushMs: config.indexFlushMs,
      zstdLevel: config.zstdLevel,
      compress: config.compression.enabled,
    };

    let reader: IndexDb | null = null;
    let writer: TurnWriter | null = null;
    if (config.enabled) {
      try {
        // Open the READ connection here so every read is independent of the
        // writer's thread. The reader opens with the DEFAULT spool path, which
        // replays any spooled batches SYNCHRONOUSLY and BEFORE seedSeq below:
        // sequence seeding must see the replayed rows, or a restarted store
        // would assign a new turn the same `seq` a spool-replayed turn already
        // committed (INSERT OR IGNORE would then silently drop the new turn).
        // The writer's own open afterwards finds the spool empty — replay is
        // idempotent, so the two connections never race on the same entries.
        reader = new IndexDb(this.writerConfig.indexPath);
        this.seedSeq(reader);
        writer = createWriter(this.writerConfig, opts.writerMode ?? "worker");
      } catch (err) {
        // Non-fatal, exactly like the old startup probe: a log dir that is not
        // writable (or an index that cannot open) DISABLES capture rather than
        // crashing the server.
        this.stopRequested = true;
        logger.warn(
          "log-store failed to initialize — turn/prompt capture is DISABLED. " +
            "Check `logging.dir` in your config (it must be writable in the current run mode; " +
            'use a relative path like "./logs" so it resolves under the project root locally ' +
            "and under /app in Docker).",
          { dir: config.dir, message: errorMessage(err) },
        );
      }
    }
    this.reader = reader;
    this.writer = writer;
    this.inflator = reader === null ? null : new BodyInflator();
    this.upstreamErrors =
      config.enabled && config.capture.upstreamErrors
        ? new UpstreamErrorCapture({ dir: join(config.dir, "upstream-errors") })
        : null;
  }

  /** Whether the store itself is active (config-enabled AND not stopped/closed). */
  isEnabled(): boolean {
    return this.enabled && !this.stopRequested && !this.closed;
  }

  /** Whether the deduped prompt library is being recorded. */
  capturesPrompts(): boolean {
    return this.captureSystem && this.isEnabled();
  }

  /** Whether per-turn records and body files are being recorded. */
  capturesTurns(): boolean {
    return this.captureTurns && this.isEnabled();
  }

  /** Whether ANY capture module is active (worth building a prompt surface). */
  captureActive(): boolean {
    return this.capturesPrompts() || this.capturesTurns();
  }

  /**
   * One-time startup probe: ensure the log directory is writable, with one
   * actionable warning rather than one error per request. Non-fatal — logging is
   * best-effort, so a failed probe disables the store rather than crashing.
   * (The index open in the constructor already covers the index path; this keeps
   * the historical directory probe and its message.)
   */
  async verifyWritable(): Promise<void> {
    if (!this.isEnabled()) return;
    try {
      ensureLogDir(this.writerConfig.dir);
      ensureLogDir(join(this.writerConfig.dir, this.writerConfig.sessionDir));
    } catch (err) {
      this.stopRequested = true;
      logger.warn(
        "log-store directory is not writable — turn/prompt capture is DISABLED. " +
          "Check `logging.dir` in your config (it must be writable in the current run mode; " +
          'use a relative path like "./logs" so it resolves under the project root locally ' +
          "and under /app in Docker).",
        { dir: this.writerConfig.dir, message: errorMessage(err) },
      );
    }
  }

  /**
   * Stop the store synchronously: after this, record* calls are no-ops. Called
   * on hot-reload before the runtime swaps in a replacement, mirroring
   * CatalogManager.stop(). Teardown (flush + close) proceeds in the background
   * via {@link close}; use `close` directly when the caller can await it.
   * Idempotent.
   */
  stop(): void {
    if (!this.enabled) return;
    this.stopRequested = true;
    void this.close();
  }

  /* ---------------- write side (enqueue-only) ---------------- */

  /**
   * Enqueue one captured turn. Pure request-path work: resolve the prompt
   * version, assign the session sequence, build the job and hand it to the
   * writer. NO compression, NO file write, NO SQLite happens here.
   */
  async recordTurn(turn: TurnRecord): Promise<void> {
    const writer = this.writer;
    if (!writer) return;
    if (!this.capturesTurns()) {
      // Teardown (stop/close, the hot-reload path): a capture finishing after it
      // is dropped CLEANLY — never thrown. The server drains in-flight captures
      // before swapping stores (Wave 2 lifecycle); this log makes such a drop
      // observable rather than silent. A store with chat-turn capture simply off
      // stays silent (that is configuration, not a teardown drop).
      if (this.captureTurns && this.enabled) {
        logger.debug("log-store dropped a turn after teardown", {
          session: turn.sessionId,
        });
      }
      return;
    }
    try {
      // The prompt library is a SEPARATE module: when it is off, the turn is
      // still recorded but carries no prompt-version link (and the writer is
      // never handed a surface to persist). The link fields ride INSIDE the
      // turn record, so they must be stripped — leaving `promptSurface` on the
      // record would still mint a version hash the library never stored.
      const base = this.captureSystem ? turn : withoutPromptLink(turn);
      const surface = this.captureSystem
        ? (base.promptSurface ??
          (base.systemHash !== null ? this.systemSurfaces.get(base.systemHash) : undefined) ??
          null)
        : null;
      const seq = this.bumpSeq(base.sessionId);
      const withVersion: TurnRecord =
        surface !== null && base.promptVersion === undefined
          ? { ...base, promptVersion: surface.hash }
          : base;
      const job: WriterJob = {
        kind: "turn",
        turn: withVersion,
        seq,
        promptSurface: surface,
        bodyState: turn.bodyState ?? "full",
        failoverEvents: [],
      };
      writer.write(job);
    } catch (err) {
      // Enqueue is in-memory; a throw here is a bug, not I/O — still never fatal.
      logger.error("log-store failed to enqueue turn", {
        session: turn.sessionId,
        message: errorMessage(err),
      });
    }
  }

  /**
   * Record the SYSTEM portion of the instruction surface, deduplicated by its
   * system-only fingerprint. Enqueue-only: it computes the surface and remembers
   * it (bounded) so the following {@link recordTurn} for the same capture can link
   * to it, and returns the hash. This is the legacy fallback path for callers that
   * do not compute the full (system + tool-schema + injected) surface themselves.
   *
   * Returns null when prompt capture is off or there is no system content.
   */
  async recordSystemPrompt(system: unknown): Promise<string | null> {
    if (!this.capturesPrompts()) return null;
    if (system === undefined || system === null) return null;
    const serialized = JSON.stringify(system);
    if (serialized === '""' || serialized === "[]") return null;
    // A system-only surface: tools and injected blocks are genuinely absent at
    // this call site, so the fingerprint records them as empty rather than
    // pretending a tool list was known.
    const surface = computePromptSurface({ system, tools: undefined, messages: undefined });
    this.rememberSystemSurface(surface);
    return surface.hash;
  }

  /**
   * Record one FULL prompt-surface sighting with no turn. This is the write that
   * keeps the prompt library alive when chat-turn capture is off: the surface is
   * deduplicated by hash, so repeated requests under one instruction surface
   * cost one stored copy and only advance its `seenCount`. Enqueue-only.
   */
  recordPromptSurface(surface: PromptSurface): void {
    if (!this.capturesPrompts()) return;
    this.writer?.writePrompt(surface);
  }

  /**
   * Enqueue one always-on request-metadata row (spec §4.2). Enqueue-only, like
   * {@link recordTurn}: no disk/SQLite work on the caller's thread. Persisted
   * whenever the store is enabled, independent of `logging.capture.*`. A
   * disabled store is a silent no-op; a store torn down mid-request drops the
   * row cleanly (debug-logged), never throws.
   */
  recordRequestMetadata(record: RequestMetadataRecord): void {
    const writer = this.writer;
    if (!writer) return;
    if (!this.isEnabled()) {
      if (this.enabled) {
        logger.debug("log-store dropped request metadata after teardown", {
          requestId: record.requestId,
        });
      }
      return;
    }
    try {
      writer.write({ kind: "metadata", record });
    } catch (err) {
      // Enqueue is in-memory; a throw here is a bug, not I/O — still never fatal.
      logger.error("log-store failed to enqueue request metadata", {
        requestId: record.requestId,
        message: errorMessage(err),
      });
    }
  }

  /** Whether request-metadata persistence is active (same gate as `isEnabled`). */
  metadataEnabled(): boolean {
    return this.isEnabled();
  }

  /**
   * Persist one raw upstream error body for future fixture recording
   * (opt-in via `logging.capture.upstreamErrors`). Enqueue-only and
   * best-effort: a disabled capture is a no-op, and a write failure is logged,
   * never thrown. The caller passes only labels/metadata — never headers or
   * credentials.
   */
  captureUpstreamError(err: UpstreamError, meta: UpstreamErrorMeta = {}): void {
    this.upstreamErrors?.record(err, meta);
  }

  /**
   * Drain the writer's queue and commit the pending index batch (tests and
   * orderly shutdown). Resolves once every accepted job is durable.
   */
  async flush(): Promise<void> {
    await this.writer?.flush();
    await this.upstreamErrors?.flush();
  }

  /**
   * Flush, then release the writer and the read connection. Idempotent AND
   * re-entrant: the first caller starts the teardown, every later caller (and
   * `stop()`, which fires this detached) awaits the SAME in-flight promise, so
   * a concurrent close can never double-flush or close a half-torn-down store.
   */
  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.stopRequested = true;
    this.closePromise = this.#closeInner();
    return this.closePromise;
  }

  /** The actual teardown, shared by every close() caller. */
  async #closeInner(): Promise<void> {
    try {
      await this.writer?.flush();
      await this.writer?.close();
    } catch (err) {
      logger.warn("log-store failed to close writer", { message: errorMessage(err) });
    }
    try {
      this.reader?.close();
    } catch (err) {
      logger.warn("log-store failed to close index", { message: errorMessage(err) });
    }
    // The reader is closed, so no new body read can start; wait for any
    // inflation still running on the thread pool before declaring the store closed.
    await this.inflator?.close();
    // Wait out any in-flight upstream-error capture writes (fire-and-forget).
    await this.upstreamErrors?.close();
    this.closed = true;
  }

  /* ---------------- read side (served from the index) ---------------- */

  /** List sessions with aggregate stats, newest activity first. */
  async listSessions(): Promise<SessionSummary[]> {
    const reader = this.reader;
    if (!reader || !this.enabled) return [];
    try {
      return reader.listSessions();
    } catch (err) {
      logger.warn("log-store failed to list sessions", { message: errorMessage(err) });
      return [];
    }
  }

  /** List a session's turns (lightweight metadata), ordered by `seq`. */
  async listTurns(sessionId: string, opts: ListTurnsOptions = {}): Promise<TurnMeta[]> {
    const reader = this.reader;
    if (!reader || !this.enabled) return [];
    try {
      return reader.listTurns(sessionId, opts);
    } catch (err) {
      logger.warn("log-store failed to list turns", {
        session: sessionId,
        message: errorMessage(err),
      });
      return [];
    }
  }

  /**
   * List a session's turns with `requested_at >= sinceIso`, filtered in SQL (so
   * a range export never scans the session's full history). Same failure/no-op
   * semantics as {@link listTurns}.
   */
  async listTurnsSince(
    sessionId: string,
    sinceIso: string,
    opts: ListTurnsOptions = {},
  ): Promise<TurnMeta[]> {
    const reader = this.reader;
    if (!reader || !this.enabled) return [];
    try {
      return reader.listTurnsSince(sessionId, sinceIso, opts);
    } catch (err) {
      logger.warn("log-store failed to list turns since cutoff", {
        session: sessionId,
        message: errorMessage(err),
      });
      return [];
    }
  }

  /**
   * Read and decompress one turn's body (its self-contained turn record), keyed
   * by `(sessionId, seq)`. Returns null when the row is absent, its body was
   * shed/pruned, or the file cannot be read.
   */
  async getTurnBody(sessionId: string, seq: number): Promise<unknown | null> {
    const reader = this.reader;
    if (!reader || !this.enabled) return null;
    let meta: TurnMeta | null;
    try {
      meta = reader.getTurn(sessionId, seq);
    } catch (err) {
      logger.warn("log-store failed to read turn index row", {
        session: sessionId,
        seq,
        message: errorMessage(err),
      });
      return null;
    }
    if (!meta?.bodyFile) return null;
    if (meta.bodyState === "shed" || meta.bodyState === "pruned") return null;
    const abs = this.bodyAbsolutePath(meta.bodyFile);
    if (abs === null) return null;
    const inflator = this.inflator;
    if (inflator === null) return null;
    try {
      const buf = await readFile(abs);
      const raw = await decodeBody(meta.bodyFile, new Uint8Array(buf), inflator);
      return JSON.parse(new TextDecoder().decode(raw)) as unknown;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        logger.warn("log-store failed to read turn body", {
          session: sessionId,
          seq,
          file: meta.bodyFile,
          message: errorMessage(err),
        });
      }
      return null;
    }
  }

  /**
   * Read one turn's index metadata by `(sessionId, seq)`, or null when absent.
   * Cheaper than {@link getTurnBody} when only the metadata row is needed.
   */
  async getTurn(sessionId: string, seq: number): Promise<TurnMeta | null> {
    const reader = this.reader;
    if (!reader || !this.enabled) return null;
    try {
      return reader.getTurn(sessionId, seq);
    } catch (err) {
      logger.warn("log-store failed to read turn", {
        session: sessionId,
        seq,
        message: errorMessage(err),
      });
      return null;
    }
  }

  /** Extended telemetry for one turn by `turn_id`, or null when absent/disabled. */
  async getTurnTelemetry(turnId: number): Promise<TurnTelemetryRecord | null> {
    const reader = this.reader;
    if (!reader || !this.enabled) return null;
    try {
      return reader.getTurnTelemetry(turnId);
    } catch (err) {
      logger.warn("log-store failed to read turn telemetry", {
        turnId,
        message: errorMessage(err),
      });
      return null;
    }
  }

  /**
   * Day × tier × provider analytics over the last `days` days (served by the
   * reader connection; never blocks the writer). Empty when disabled.
   */
  async analytics(days: number, now: Date = new Date()): Promise<AnalyticsRow[]> {
    const reader = this.reader;
    if (!reader || !this.enabled) return [];
    try {
      return reader.analytics(days, now);
    } catch (err) {
      logger.warn("log-store failed to compute analytics", { message: errorMessage(err) });
      return [];
    }
  }

  /**
   * Page of always-on request-metadata rows in the `days` window (newest
   * first), with the full filtered total. Empty when disabled or on read error.
   */
  async listRequestMetadata(
    opts: ListRequestMetadataOptions,
    now: Date = new Date(),
  ): Promise<RequestMetadataList> {
    const reader = this.reader;
    if (!reader || !this.enabled) return { rows: [], total: 0 };
    try {
      return reader.listRequestMetadata(opts, now);
    } catch (err) {
      logger.warn("log-store failed to list request metadata", {
        message: errorMessage(err),
      });
      return { rows: [], total: 0 };
    }
  }

  /**
   * Summary of request-metadata rows grouped by (caller_key_label, tier) over
   * the `days` window. Empty when disabled or on read error.
   */
  async summarizeRequestMetadata(
    days: number,
    filters: RequestMetadataFilters = {},
    now: Date = new Date(),
  ): Promise<RequestMetadataSummary[]> {
    const reader = this.reader;
    if (!reader || !this.enabled) return [];
    try {
      return reader.summarizeRequestMetadata(days, filters, now);
    } catch (err) {
      logger.warn("log-store failed to summarize request metadata", {
        message: errorMessage(err),
      });
      return [];
    }
  }

  /** Token-optimizer summary for one turn by `turn_id`, or null when absent/disabled. */
  async getTurnOptimizer(turnId: number): Promise<TurnOptimizerRecord | null> {
    const reader = this.reader;
    if (!reader || !this.enabled) return null;
    try {
      return reader.getTurnOptimizer(turnId);
    } catch (err) {
      logger.warn("log-store failed to read turn optimizer summary", {
        turnId,
        message: errorMessage(err),
      });
      return null;
    }
  }

  /**
   * Per-arm token-optimizer A/B readout over the same window as
   * {@link analytics} (served by the reader connection). `{ arms: [] }` when
   * disabled or when no turn in the window carries an optimizer row.
   */
  async optimizerAnalytics(days: number, now: Date = new Date()): Promise<OptimizerAnalytics> {
    const reader = this.reader;
    if (!reader || !this.enabled) return { arms: [] };
    try {
      return reader.optimizerAnalytics(days, now);
    } catch (err) {
      logger.warn("log-store failed to compute optimizer analytics", {
        message: errorMessage(err),
      });
      return { arms: [] };
    }
  }

  /**
   * List stored prompt versions (METADATA ONLY), most recently seen first. The
   * content of each version is served by {@link getPromptVersion}, so listing N
   * versions does not deserialize N × ~244 KB of tool schemas.
   */
  async listPromptVersions(): Promise<PromptVersionMeta[]> {
    const reader = this.reader;
    if (!reader || !this.enabled) return [];
    try {
      return reader.listPromptVersions();
    } catch (err) {
      logger.warn("log-store failed to list prompt versions", { message: errorMessage(err) });
      return [];
    }
  }

  /** Read one prompt version's metadata (no content) by hash. */
  async getPromptVersionMeta(hash: string): Promise<PromptVersionMeta | null> {
    const reader = this.reader;
    if (!reader || !this.enabled) return null;
    try {
      return reader.getPromptVersionMeta(hash);
    } catch (err) {
      logger.warn("log-store failed to read prompt version metadata", {
        hash,
        message: errorMessage(err),
      });
      return null;
    }
  }

  /** Read one prompt version's full content by hash. */
  async getPromptVersion(hash: string): Promise<PromptVersionRecord | null> {
    const reader = this.reader;
    if (!reader || !this.enabled) return null;
    try {
      return reader.getPromptVersion(hash);
    } catch (err) {
      logger.warn("log-store failed to read prompt version", {
        hash,
        message: errorMessage(err),
      });
      return null;
    }
  }

  /**
   * Aggregates for one prompt version, including the ordered tool-call shape for
   * orchestration analysis. A hash with no turns (or a disabled store) yields a
   * zeroed record rather than null.
   */
  async statsForPromptVersion(hash: string): Promise<PromptVersionStats> {
    const reader = this.reader;
    if (!reader || !this.enabled) return emptyStats(hash);
    try {
      return reader.statsForPromptVersion(hash);
    } catch (err) {
      logger.warn("log-store failed to compute prompt-version stats", {
        hash,
        message: errorMessage(err),
      });
      return emptyStats(hash);
    }
  }

  /* ---------------- export (for the ZIP download routes) ---------------- */

  /**
   * Export session turn bodies as {name, content} for the ZIP download route,
   * optionally filtered by the turn's `requestedAt` ("all" | "today" | "1h").
   * Bodies are read from their zstd files and decompressed; a shed or pruned
   * body (no file on disk) is skipped rather than failing the export. A partial
   * export is returned if a later entry cannot be read.
   */
  async exportSessionTurns(
    range: "all" | "today" | "1h",
  ): Promise<{ name: string; content: string }[]> {
    const reader = this.reader;
    if (!reader || !this.enabled) return [];
    const cutoff = rangeCutoff(range);
    const inflator = this.inflator;
    if (inflator === null) return [];
    const out: { name: string; content: string }[] = [];
    try {
      for (const session of reader.listSessions()) {
        for (const turn of reader.listTurns(session.id)) {
          if (cutoff !== null && Date.parse(turn.requestedAt) < cutoff) continue;
          if (!turn.bodyFile) continue;
          if (turn.bodyState === "shed" || turn.bodyState === "pruned") continue;
          const abs = this.bodyAbsolutePath(turn.bodyFile);
          if (abs === null) continue;
          try {
            const buf = await readFile(abs);
            const raw = await decodeBody(turn.bodyFile, new Uint8Array(buf), inflator);
            out.push({
              name: turn.bodyFile.replace(/\.zst$/, ""),
              content: new TextDecoder().decode(raw),
            });
          } catch (err) {
            logger.warn("log-store failed to export turn body", {
              file: turn.bodyFile,
              message: errorMessage(err),
            });
          }
        }
      }
    } catch (err) {
      logger.warn("log-store failed to export session turns", { message: errorMessage(err) });
    }
    return out;
  }

  /* ---------------- private helpers ---------------- */

  /**
   * Seed per-session sequence counters from the index so a restarted (or
   * hot-reloaded) store does not re-issue `seq` values already committed — with
   * `UNIQUE(session_id, seq)` + INSERT OR IGNORE, a re-issued seq would be
   * silently dropped. The `sessions` rollup's `turns` count equals the highest
   * seq for a session (seq is assigned contiguously from 1), so one listing
   * query seeds every session at once.
   */
  private seedSeq(reader: IndexDb): void {
    try {
      for (const s of reader.listSessions()) {
        if (s.turnCount > 0) this.seq.set(s.id, s.turnCount);
      }
    } catch (err) {
      logger.warn("log-store failed to seed session sequences from the index", {
        message: errorMessage(err),
      });
    }
  }

  /**
   * Next sequence number for a session, with an LRU bound on the seq map.
   * Re-inserting on each access keeps the most-recently-used sessions; when the
   * map exceeds the cap, the oldest (first-inserted) entry is evicted. A missing
   * entry starts at 1 (seeded sessions above start from their committed max).
   */
  private bumpSeq(sid: string): number {
    const n = (this.seq.get(sid) ?? 0) + 1;
    this.seq.delete(sid); // reinsert to move to the end (most-recent)
    this.seq.set(sid, n);
    if (this.seq.size > MAX_SEQ_ENTRIES) {
      const oldest = this.seq.keys().next().value;
      if (oldest !== undefined) this.seq.delete(oldest);
    }
    return n;
  }

  /** Remember a system-only surface for the recordTurn fallback (bounded). */
  private rememberSystemSurface(surface: PromptSurface): void {
    this.systemSurfaces.delete(surface.hash);
    this.systemSurfaces.set(surface.hash, surface);
    if (this.systemSurfaces.size > MAX_SYSTEM_SURFACES) {
      const oldest = this.systemSurfaces.keys().next().value;
      if (oldest !== undefined) this.systemSurfaces.delete(oldest);
    }
  }

  /**
   * Resolve a stored `body_file` (relative to `logging.dir`) to an absolute path,
   * asserting containment so a hand-edited index cannot read outside the log dir.
   */
  private bodyAbsolutePath(rel: string): string | null {
    const base = resolve(this.writerConfig.dir);
    const abs = resolve(base, rel);
    if (abs !== base && !abs.startsWith(base + sep)) return null;
    return abs;
  }
}

/** Compute a cutoff epoch-ms for a range filter, or null for "all". */
function rangeCutoff(range: "all" | "today" | "1h"): number | null {
  if (range === "all") return null;
  if (range === "1h") return Date.now() - 60 * 60 * 1000;
  // "today": local midnight.
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** A zeroed {@link PromptVersionStats} for a hash with no rows (or disabled). */
function emptyStats(hash: string): PromptVersionStats {
  return {
    hash,
    turns: 0,
    sessions: 0,
    modelsServed: [],
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    latency: { minMs: 0, maxMs: 0, avgMs: 0 },
    stopReasons: {},
    failures: {},
    toolCallShape: [],
  };
}
