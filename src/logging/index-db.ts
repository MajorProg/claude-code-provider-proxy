/**
 * SQLite turn index (bun:sqlite) for the turn-logging subsystem.
 *
 * This is the writer-side index store: it replaces the old per-session
 * `_summary.json` rewrite (O(N) bytes per turn, O(N²) per session) with a real
 * SQLite database at `<logging.dir>/index.db`. Metadata is tiny (a ~350-byte row
 * per turn) and batched into ONE transaction per call, so the hot path is a
 * single commit rather than a whole-file rewrite.
 *
 * Design constraints baked in here (do NOT re-litigate in a later patch):
 *   - `journal_mode = DELETE`, NOT WAL: the DB lives on a Docker bind mount where
 *     WAL's shared-memory coordination is both unsafe and slow.
 *   - bun:sqlite is SYNCHRONOUS and blocks the event loop for 100% of wall time,
 *     so the request path must never touch this class. The caller owns threading
 *     (a Worker in production, inline in tests); this class deliberately does NOT
 *     spawn a Worker and keeps the synchronous bun:sqlite API contained inside
 *     its own methods.
 *   - Big payloads never live here; only the small metadata rows do, and a turn's
 *     body is a separate zstd file referenced by `turns.body_file`.
 *
 * Durable-metadata guarantee: if a batch write throws, the rows are spooled to
 * `<logging.dir>/index-spool.jsonl` (one JSON line per failed batch) and the call
 * returns WITHOUT throwing — the client response must never be affected by an
 * index-write failure. `replaySpool()` runs automatically on the next open and
 * re-applies any surviving entries, so metadata is never silently lost.
 *
 * No side effects or file access happen at import time; everything happens in
 * the constructor (which opens the database) or in explicit method calls.
 */

import type { Statement } from "bun:sqlite";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AnalyticsRow,
  BODY_STATES,
  type BodyState,
  ERROR_CLASSES,
  type ErrorClass,
  type FailoverEvent,
  type ListRequestMetadataOptions,
  type OptimizerAnalytics,
  type OptimizerArmStats,
  type PromptPartRef,
  type PromptVersionMeta,
  type PromptVersionRecord,
  type PromptVersionStats,
  type PromptVersionWrite,
  type RequestMetadataFilters,
  type RequestMetadataList,
  type RequestMetadataRecord,
  type RequestMetadataRow,
  type RequestMetadataSummary,
  type SessionSummary,
  type ToolCallShape,
  TURN_OPTIMIZER_ARMS,
  type TurnMeta,
  type TurnOptimizerArm,
  type TurnOptimizerRecord,
  type TurnOptimizerStats,
  type TurnTelemetry,
  type TurnTelemetryRecord,
} from "./log-types.ts";
import { errorMessage, logger } from "./logger.ts";
import {
  appendLogFile,
  ensureLogDir,
  tightenExistingLogFile,
  writeLogFile,
} from "./permissions.ts";

/** Default spool file name, resolved next to the index database. */
const DEFAULT_SPOOL_NAME = "index-spool.jsonl";

/** SQLite `busy_timeout` default (ms) — bounded wait for a concurrent writer. */
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

/** SQLite page size default (bytes); must be a power of two in [512, 65536]. */
const DEFAULT_PAGE_SIZE = 4_096;

/** Milliseconds in a day, for retention cutoff math. */
const MS_PER_DAY = 86_400_000;

/**
 * Shared analytics window: `days` clamped to 1..90 (non-finite → 7) and an
 * ISO cutoff aligned to the UTC day boundary so it covers exactly `days`
 * calendar buckets including today's UTC day — a rolling `now - days` cutoff
 * would disagree with the `substr(requested_at, 1, 10)` day buckets. An
 * invalid `now` falls back to the real clock.
 */
function analyticsWindowStart(days: number, now: Date): string {
  const bounded = Number.isFinite(days) ? Math.min(90, Math.max(1, Math.floor(days))) : 7;
  const nowMs = now.getTime();
  const ref = Number.isFinite(nowMs) ? now : new Date();
  const utcDayStart = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
  return new Date(utcDayStart - (bounded - 1) * MS_PER_DAY).toISOString();
}

/* ------------------------------------------------------------------ *
 * Schema (fresh start — no migration of the pre-SQLite `_summary.json`
 * files; `body_state = 'pruned'` is the retention marker).
 * ------------------------------------------------------------------ */

const SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS turns (
     turn_id INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     requested_at TEXT NOT NULL,
     responded_at TEXT,
     model_requested TEXT,
     model_served TEXT,
     backend TEXT,
     path TEXT,
     prompt_version TEXT,
     stop_reason TEXT,
     input_tokens INTEGER,
     output_tokens INTEGER,
     cache_read_tokens INTEGER,
     latency_ms INTEGER,
     failover INTEGER,
     error_class TEXT,
     body_file TEXT,
     body_bytes INTEGER,
     body_state TEXT,
     tool_calls TEXT,
     subagent_of INTEGER,
     UNIQUE(session_id, seq)
   )`,
  // Content addressing for a prompt surface's three parts. `prompt_versions`
  // keeps its shape (metadata + the legacy inline JSON columns, which new writes
  // NULL out); the part STRINGS live here keyed by their own sha256, and the
  // version -> parts mapping lives in `prompt_version_content`. A new TABLE can
  // be added to an existing index.db (a new COLUMN cannot — there is no
  // migration), which is why the content lives in tables rather than columns.
  //
  // HONEST LIMITS: content addressing is EXACT-MATCH, so two versions whose tool
  // sets differ by a single schema field do NOT share a tools part — the win is
  // one tools_json per genuinely distinct tool set, not a perfect collapse. And
  // this only stops ADDING duplicates; it does not reclaim the bytes already
  // stored inline in an existing index.db (a backfill + VACUUM is deferred).
  `CREATE TABLE IF NOT EXISTS prompt_parts (
     part_hash TEXT PRIMARY KEY,
     content TEXT NOT NULL,
     bytes INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS prompt_version_content (
     hash TEXT PRIMARY KEY,
     system_part TEXT NOT NULL,
     tools_part TEXT NOT NULL,
     injected_part TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS prompt_versions (
     hash TEXT PRIMARY KEY,
     created_at TEXT,
     last_seen TEXT,
     seen_count INTEGER,
     system_json TEXT,
     tools_json TEXT,
     injected_json TEXT,
     system_bytes INTEGER,
     tools_bytes INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     session_id TEXT PRIMARY KEY,
     first_seen TEXT,
     last_seen TEXT,
     turns INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS failover_events (
     event_id INTEGER PRIMARY KEY AUTOINCREMENT,
     turn_id INTEGER,
     from_label TEXT,
     to_label TEXT,
     reason TEXT
   )`,
  // Extended per-turn telemetry (thinking tokens, inbound effort/thinking,
  // tool_use count). A NEW table — not new columns on `turns` — because there
  // is no column migration for existing index.db files: `CREATE TABLE IF NOT
  // EXISTS` adds it on open to old databases too, and legacy turns simply have
  // no row (analytics LEFT JOINs and COALESCEs to 0). Written in the SAME
  // transaction as the turn row, keyed by its `turn_id`.
  `CREATE TABLE IF NOT EXISTS turn_telemetry (
     turn_id INTEGER PRIMARY KEY REFERENCES turns(turn_id),
     thinking_tokens INTEGER,
     effort TEXT,
     thinking_type TEXT,
     tool_use_count INTEGER
   )`,
  // Per-turn token-optimizer telemetry: the A/B arm, whether the threshold
  // fired, the outbound byte sizes and the block counts of the SERVING
  // attempt. A NEW table like turn_telemetry — no column migration for
  // existing index.db files: `CREATE TABLE IF NOT EXISTS` adds it on open to
  // old databases too. A row is written ONLY for turns served while the
  // optimizer was enabled (the disabled path writes nothing), so legacy turns
  // and disabled deployments simply have no row; optimizerAnalytics INNER
  // JOINs, so those turns are not part of the experiment. Written in the SAME
  // transaction as the turn row, keyed by its `turn_id`.
  `CREATE TABLE IF NOT EXISTS turn_optimizer (
     turn_id INTEGER PRIMARY KEY REFERENCES turns(turn_id),
     arm TEXT NOT NULL,
     triggered INTEGER NOT NULL,
     estimated_tokens INTEGER NOT NULL,
     bytes_before INTEGER NOT NULL,
     bytes_after INTEGER NOT NULL,
     thinking_blocks_removed INTEGER NOT NULL,
     tool_results_pruned INTEGER NOT NULL,
     frontier INTEGER NOT NULL
   )`,
  // Always-on request metadata (spec §4.2): one content-free row per
  // authenticated inference request, success or error. A NEW table — no column
  // migration for pre-existing index.db files (`CREATE TABLE IF NOT EXISTS`
  // adds it on open). Persisted whenever `logging.enabled` is true,
  // independent of `logging.capture.*`; pruned by the same `retentionDays`
  // window as turn bodies.
  `CREATE TABLE IF NOT EXISTS request_metadata (
     request_id TEXT PRIMARY KEY,
     requested_at TEXT NOT NULL,
     responded_at TEXT,
     session_id TEXT,
     caller_key_label TEXT NOT NULL,
     serving_key_label TEXT,
     model_requested TEXT NOT NULL,
     model_served TEXT,
     provider TEXT,
     tier TEXT,
     status INTEGER,
     error_class TEXT,
     requested_effort TEXT,
     effective_effort TEXT,
     input_tokens INTEGER,
     output_tokens INTEGER,
     cache_read_tokens INTEGER,
     cache_creation_tokens INTEGER,
     thinking_tokens INTEGER,
     estimated_input_tokens INTEGER,
     exact_input_tokens INTEGER,
     ttfb_ms INTEGER,
     latency_ms INTEGER,
     failover_attempts INTEGER NOT NULL DEFAULT 0,
     streamed INTEGER,
     backend TEXT,
     translation_path TEXT
   )`,
  "CREATE INDEX IF NOT EXISTS idx_turns_requested_at ON turns(requested_at)",
  "CREATE INDEX IF NOT EXISTS idx_turns_prompt_version ON turns(prompt_version)",
  "CREATE INDEX IF NOT EXISTS idx_turns_model_served ON turns(model_served)",
  `CREATE INDEX IF NOT EXISTS idx_request_metadata_requested_at
     ON request_metadata(requested_at)`,
  `CREATE INDEX IF NOT EXISTS idx_request_metadata_caller_key
     ON request_metadata(caller_key_label)`,
];

/**
 * Cleanup run once at open, AFTER the schema. `idx_turns_session_seq` duplicated
 * the auto-index SQLite creates for `UNIQUE(session_id, seq)` (~220 KB each per
 * live dbstat); dropping it here, not just removing it from {@link SCHEMA_SQL},
 * is what retires it on an already-populated index.db. `IF EXISTS` keeps it a
 * no-op on a fresh database.
 */
const DROP_SQL: readonly string[] = ["DROP INDEX IF EXISTS idx_turns_session_seq"];

/** Column list shared by the read queries, in `TurnDbRow` order. */
const TURN_COLUMNS = `turn_id, session_id, seq, requested_at, responded_at,
  model_requested, model_served, backend, path, prompt_version, stop_reason,
  input_tokens, output_tokens, cache_read_tokens, latency_ms, failover,
  error_class, body_file, body_bytes, body_state, tool_calls, subagent_of`;

const SQL_INSERT_TURN = `INSERT OR IGNORE INTO turns (
  session_id, seq, requested_at, responded_at, model_requested, model_served,
  backend, path, prompt_version, stop_reason, input_tokens, output_tokens,
  cache_read_tokens, latency_ms, failover, error_class, body_file, body_bytes,
  body_state, tool_calls, subagent_of
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const SQL_SELECT_TURN_ID = "SELECT turn_id FROM turns WHERE session_id = ? AND seq = ?";

const SQL_DELETE_FAILOVER = "DELETE FROM failover_events WHERE turn_id = ?";

const SQL_INSERT_FAILOVER = `INSERT INTO failover_events (turn_id, from_label, to_label, reason)
  VALUES (?, ?, ?, ?)`;

/**
 * One telemetry row for a turn. Upserted (not plain INSERT) so a spool replay
 * of the same batch is idempotent, mirroring the failover-events replace
 * semantics in the same transaction.
 */
const SQL_UPSERT_TELEMETRY = `INSERT INTO turn_telemetry
  (turn_id, thinking_tokens, effort, thinking_type, tool_use_count)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(turn_id) DO UPDATE SET
    thinking_tokens = excluded.thinking_tokens,
    effort = excluded.effort,
    thinking_type = excluded.thinking_type,
    tool_use_count = excluded.tool_use_count`;

const SQL_GET_TELEMETRY = `SELECT turn_id, thinking_tokens, effort, thinking_type, tool_use_count
  FROM turn_telemetry WHERE turn_id = ?`;

/**
 * One `turn_optimizer` row for a turn. Upserted (not plain INSERT) so a spool
 * replay of the same batch is idempotent, mirroring the telemetry semantics.
 */
const SQL_UPSERT_OPTIMIZER = `INSERT INTO turn_optimizer
  (turn_id, arm, triggered, estimated_tokens, bytes_before, bytes_after,
   thinking_blocks_removed, tool_results_pruned, frontier)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(turn_id) DO UPDATE SET
    arm = excluded.arm,
    triggered = excluded.triggered,
    estimated_tokens = excluded.estimated_tokens,
    bytes_before = excluded.bytes_before,
    bytes_after = excluded.bytes_after,
    thinking_blocks_removed = excluded.thinking_blocks_removed,
    tool_results_pruned = excluded.tool_results_pruned,
    frontier = excluded.frontier`;

const SQL_GET_OPTIMIZER = `SELECT turn_id, arm, triggered, estimated_tokens, bytes_before,
  bytes_after, thinking_blocks_removed, tool_results_pruned, frontier
  FROM turn_optimizer WHERE turn_id = ?`;

/**
 * Token-optimizer A/B readout over the SAME UTC-day window as the day
 * buckets: one row per arm over `turns` INNER JOIN `turn_optimizer`. Turns
 * without an optimizer row (optimizer disabled, or captured before the table
 * existed) are not part of the experiment and contribute nothing. `triggered`
 * counts threshold firings; `pruned` the subset whose body actually shrank
 * (`bytes_after < bytes_before`). The REAL provider-reported token and latency
 * columns ride along so the arms compare like-for-like with the day buckets;
 * `avgEstimatedTokens` is the A/B balance check (both arms should see
 * request sizes of the same magnitude).
 */
const SQL_OPTIMIZER_ANALYTICS = `SELECT o.arm AS arm,
    COUNT(*) AS requests,
    COALESCE(SUM(o.triggered), 0) AS triggered,
    COALESCE(SUM(CASE WHEN o.bytes_after < o.bytes_before THEN 1 ELSE 0 END), 0) AS pruned,
    COALESCE(SUM(t.input_tokens), 0) AS inputTokens,
    COALESCE(SUM(t.output_tokens), 0) AS outputTokens,
    COALESCE(SUM(t.cache_read_tokens), 0) AS cacheReadTokens,
    AVG(t.latency_ms) AS avgLatencyMs,
    AVG(o.estimated_tokens) AS avgEstimatedTokens,
    COALESCE(SUM(o.bytes_before), 0) AS bytesBefore,
    COALESCE(SUM(o.bytes_after), 0) AS bytesAfter,
    COALESCE(SUM(o.thinking_blocks_removed), 0) AS thinkingBlocksRemoved,
    COALESCE(SUM(o.tool_results_pruned), 0) AS toolResultsPruned
  FROM turns t JOIN turn_optimizer o ON o.turn_id = t.turn_id
  WHERE t.requested_at >= ?
  GROUP BY o.arm
  ORDER BY o.arm ASC`;

/**
 * Analytics aggregation: day × requested tier × provider over the last N UTC
 * calendar days (the window and the day buckets share the same UTC boundary —
 * see {@link IndexDb.analytics}).
 *
 *   - day: `substr(requested_at, 1, 10)` (ISO date prefix).
 *   - tier: `model_requested` trimmed, EXCEPT virtual ids
 *     (`virtual.<backend>.<profile>.<tier>`) which collapse to the tier name
 *     (the segment after the third dot) — the candidate that served varies,
 *     the tier the client asked for is the reporting dimension. NULL, empty
 *     and whitespace-only requested ids (and a virtual id with an empty tier)
 *     report as `unknown`.
 *   - provider: first dot-segment of the canonical `model_served`, ONLY when
 *     the id actually has the canonical `<provider>.<backend>.<profile>.<native>`
 *     shape AND its SECOND segment is one of the known backends
 *     (`anthropic|openai|converse|mantle`). Everything else — bare native ids,
 *     unknown backends, empty/leading-dot ids — cannot be attributed to a
 *     provider: empty/NULL/leading-dot report as `unknown`, and other
 *     non-canonical ids report as `legacy:<id>` rather than a bogus first
 *     segment.
 *   - errors: rows with a non-NULL `error_class`.
 *   - thinking/tool counts come from `turn_telemetry` (LEFT JOIN — legacy
 *     turns without a telemetry row contribute 0).
 */
const ANALYTICS_TIER_EXPR = `CASE
  WHEN t.model_requested IS NULL OR trim(t.model_requested) = '' THEN 'unknown'
  WHEN trim(t.model_requested) LIKE 'virtual.%.%.%' THEN
    COALESCE(NULLIF(
      substr(
        substr(substr(trim(t.model_requested), 9), instr(substr(trim(t.model_requested), 9), '.') + 1),
        instr(substr(substr(trim(t.model_requested), 9), instr(substr(trim(t.model_requested), 9), '.') + 1), '.') + 1),
      ''
    ), 'unknown')
  ELSE trim(t.model_requested) END`;

const ANALYTICS_PROVIDER_EXPR = `CASE
  WHEN t.model_served IS NULL OR trim(t.model_served) = '' THEN 'unknown'
  WHEN instr(trim(t.model_served), '.') > 1 AND (
    substr(trim(t.model_served), instr(trim(t.model_served), '.') + 1) LIKE 'anthropic.%.%'
    OR substr(trim(t.model_served), instr(trim(t.model_served), '.') + 1) LIKE 'openai.%.%'
    OR substr(trim(t.model_served), instr(trim(t.model_served), '.') + 1) LIKE 'converse.%.%'
    OR substr(trim(t.model_served), instr(trim(t.model_served), '.') + 1) LIKE 'mantle.%.%'
  ) THEN substr(trim(t.model_served), 1, instr(trim(t.model_served), '.') - 1)
  WHEN instr(trim(t.model_served), '.') = 1 THEN 'unknown'
  ELSE 'legacy:' || trim(t.model_served) END`;

const SQL_ANALYTICS = `SELECT substr(t.requested_at, 1, 10) AS day,
    ${ANALYTICS_TIER_EXPR} AS tier,
    ${ANALYTICS_PROVIDER_EXPR} AS provider,
    COUNT(*) AS requests,
    COALESCE(SUM(t.input_tokens), 0) AS inputTokens,
    COALESCE(SUM(t.output_tokens), 0) AS outputTokens,
    COALESCE(SUM(t.cache_read_tokens), 0) AS cacheReadTokens,
    COALESCE(SUM(tel.thinking_tokens), 0) AS thinkingTokens,
    COALESCE(SUM(tel.tool_use_count), 0) AS toolUseCount,
    AVG(t.latency_ms) AS avgLatencyMs,
    COALESCE(SUM(CASE WHEN t.error_class IS NOT NULL THEN 1 ELSE 0 END), 0) AS errors
  FROM turns t
  LEFT JOIN turn_telemetry tel ON tel.turn_id = t.turn_id
  WHERE t.requested_at >= ?
  GROUP BY day, tier, provider
  ORDER BY day ASC, tier ASC, provider ASC`;

/**
 * Prompt-version METADATA row. The three legacy inline JSON columns are written
 * NULL — the content now lives in `prompt_parts` / `prompt_version_content`,
 * written in the SAME transaction. NULLing the inline columns atomically with
 * inserting the content row is what keeps a mid-batch failure from blanking
 * content with the parts row absent. `created_at` is set once, on first insert,
 * and never touched on conflict. `last_seen` and `seen_count` advance
 * MONOTONICALLY (MAX against the existing row): a spool replay of an OLDER
 * record (or of a batch that already landed once) must never regress the
 * library's usage stats.
 */
const SQL_UPSERT_PROMPT = `INSERT INTO prompt_versions (
  hash, created_at, last_seen, seen_count, system_json, tools_json, injected_json,
  system_bytes, tools_bytes
) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?)
ON CONFLICT(hash) DO UPDATE SET
  last_seen = CASE
    WHEN prompt_versions.last_seen IS NULL THEN excluded.last_seen
    WHEN excluded.last_seen IS NULL THEN prompt_versions.last_seen
    WHEN excluded.last_seen > prompt_versions.last_seen THEN excluded.last_seen
    ELSE prompt_versions.last_seen END,
  seen_count = MAX(COALESCE(prompt_versions.seen_count, 0), COALESCE(excluded.seen_count, 0)),
  system_json = NULL,
  tools_json = NULL,
  injected_json = NULL,
  system_bytes = excluded.system_bytes,
  tools_bytes = excluded.tools_bytes`;

/**
 * One content-addressed part. `DO NOTHING` on conflict: the key IS the sha256 of
 * `content`, so a hash that already exists already holds the same string — there
 * is nothing to rewrite.
 */
const SQL_UPSERT_PROMPT_PART = `INSERT INTO prompt_parts (part_hash, content, bytes)
  VALUES (?, ?, ?)
  ON CONFLICT(part_hash) DO NOTHING`;

/** The version -> three part-hash mapping, re-pointable on conflict. */
const SQL_UPSERT_PROMPT_CONTENT = `INSERT INTO prompt_version_content
  (hash, system_part, tools_part, injected_part)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(hash) DO UPDATE SET
    system_part = excluded.system_part,
    tools_part = excluded.tools_part,
    injected_part = excluded.injected_part`;

/**
 * Incremental session rollup, applied inside the SAME transaction as the turn
 * inserts that fed it (a per-batch {@link SessionDelta}). `MIN`/`MAX` against the
 * EXISTING row (not blind assignment) so an out-of-order replay can never move
 * `first_seen` later; `turns` accumulates by the count actually INSERTED, so a
 * replayed batch that already landed (changes === 0) adds nothing.
 */
const SQL_UPSERT_SESSION = `INSERT INTO sessions (session_id, first_seen, last_seen, turns)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(session_id) DO UPDATE SET
    first_seen = MIN(sessions.first_seen, excluded.first_seen),
    last_seen  = MAX(sessions.last_seen,  excluded.last_seen),
    turns      = sessions.turns + excluded.turns`;

/**
 * Derive/repair rollup: recompute a session's row from the authoritative `turns`
 * rows. Idempotent (re-running yields the same row), so it is kept as
 * {@link IndexDb.upsertSessions} for spool replay of legacy `sessions` entries
 * and as a repair path — the flush path no longer uses it.
 */
const SQL_REDERIVE_SESSION = `INSERT INTO sessions (session_id, first_seen, last_seen, turns)
  SELECT session_id, MIN(requested_at), MAX(COALESCE(responded_at, requested_at)), COUNT(*)
  FROM turns WHERE session_id = ? GROUP BY session_id
  ON CONFLICT(session_id) DO UPDATE SET
    first_seen = excluded.first_seen,
    last_seen = excluded.last_seen,
    turns = excluded.turns`;

/* ------------------------------------------------------------------ *
 * request_metadata SQL (spec §4.2)
 * ------------------------------------------------------------------ */

/** Column list shared by the request_metadata read queries (spec §4.2 order). */
const REQUEST_METADATA_COLUMNS = `request_id, requested_at, responded_at, session_id,
  caller_key_label, serving_key_label, model_requested, model_served, provider, tier,
  status, error_class, requested_effort, effective_effort, input_tokens, output_tokens,
  cache_read_tokens, cache_creation_tokens, thinking_tokens, estimated_input_tokens,
  exact_input_tokens, ttfb_ms, latency_ms, failover_attempts, streamed, backend,
  translation_path`;

/**
 * INSERT OR REPLACE is the idempotent upsert for a metadata row: the same
 * request_id replaces its row (a retried write / spool replay never
 * duplicates), and a different request_id inserts a new row.
 */
const SQL_INSERT_REQUEST_METADATA = `INSERT OR REPLACE INTO request_metadata (
  ${REQUEST_METADATA_COLUMNS}
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const SQL_PRUNE_REQUEST_METADATA = "DELETE FROM request_metadata WHERE requested_at < ?";

/**
 * Summary aggregation by (caller_key_label, tier). `errors` mirrors
 * `analytics`: rows with a non-NULL `error_class`. Averages use SQLite AVG
 * (NULL observations ignored; 0 when the bucket has none). Efforts are the
 * distinct non-null values per bucket, sorted and comma-joined in JS.
 */
const SQL_SUMMARY_REQUEST_METADATA = `SELECT caller_key_label AS keyLabel,
    tier AS tier,
    COUNT(*) AS requests,
    COALESCE(SUM(input_tokens), 0) AS inputTokens,
    COALESCE(SUM(output_tokens), 0) AS outputTokens,
    COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
    COALESCE(SUM(cache_creation_tokens), 0) AS cacheCreationTokens,
    COALESCE(SUM(thinking_tokens), 0) AS thinkingTokens,
    AVG(estimated_input_tokens) AS avgEstimatedInputTokens,
    AVG(input_tokens) AS avgInputTokens,
    AVG(ttfb_ms) AS avgTtfbMs,
    COALESCE(SUM(CASE WHEN error_class IS NOT NULL THEN 1 ELSE 0 END), 0) AS errors,
    GROUP_CONCAT(DISTINCT requested_effort) AS requestedEffort,
    GROUP_CONCAT(DISTINCT effective_effort) AS effectiveEffort
  FROM request_metadata`;

const SQL_LIST_SESSIONS = `SELECT s.session_id AS id, s.turns AS turnCount,
    COALESCE(SUM(t.input_tokens), 0) AS inputTokens,
    COALESCE(SUM(t.output_tokens), 0) AS outputTokens,
    s.first_seen AS firstAt, s.last_seen AS lastAt
  FROM sessions s
  LEFT JOIN turns t ON t.session_id = s.session_id
  GROUP BY s.session_id
  ORDER BY s.last_seen DESC, s.session_id ASC`;

const SQL_GET_TURN = `SELECT ${TURN_COLUMNS} FROM turns WHERE session_id = ? AND seq = ?`;

/** Metadata columns shared by the list/meta reads (no ~244 KB content). */
const PROMPT_META_COLUMNS = "hash, created_at, last_seen, seen_count, system_bytes, tools_bytes";

const SQL_LIST_PROMPT_VERSIONS = `SELECT ${PROMPT_META_COLUMNS}
  FROM prompt_versions ORDER BY last_seen DESC, hash ASC`;

const SQL_GET_PROMPT_VERSION_META = `SELECT ${PROMPT_META_COLUMNS}
  FROM prompt_versions WHERE hash = ?`;

/**
 * Reconstitute one version PARTS-FIRST with the legacy inline columns as
 * fallback: a row written by the current writer has no inline JSON (they are
 * NULL) and joins to its `prompt_version_content` + three `prompt_parts` rows; a
 * legacy row has no content row, so every join yields NULL and COALESCE returns
 * the inline columns it was written with. No migration needed — legacy rows read
 * correctly and are lazily migrated to parts when they are next re-seen.
 */
const SQL_GET_PROMPT_VERSION = `SELECT v.hash, v.created_at, v.last_seen, v.seen_count,
    COALESCE(sp.content, v.system_json) AS system_json,
    COALESCE(tp.content, v.tools_json) AS tools_json,
    COALESCE(ip.content, v.injected_json) AS injected_json,
    v.system_bytes, v.tools_bytes
  FROM prompt_versions v
  LEFT JOIN prompt_version_content c ON c.hash = v.hash
  LEFT JOIN prompt_parts sp ON sp.part_hash = c.system_part
  LEFT JOIN prompt_parts tp ON tp.part_hash = c.tools_part
  LEFT JOIN prompt_parts ip ON ip.part_hash = c.injected_part
  WHERE v.hash = ?`;

const SQL_STATS_AGG = `SELECT COUNT(*) AS turns,
    COUNT(DISTINCT session_id) AS sessions,
    COALESCE(SUM(input_tokens), 0) AS inputTokens,
    COALESCE(SUM(output_tokens), 0) AS outputTokens,
    COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
    MIN(latency_ms) AS minMs, MAX(latency_ms) AS maxMs, AVG(latency_ms) AS avgMs
  FROM turns WHERE prompt_version = ?`;

const SQL_STATS_MODELS = `SELECT model_served AS m, COUNT(*) AS c
  FROM turns WHERE prompt_version = ? AND model_served IS NOT NULL
  GROUP BY model_served ORDER BY c DESC, m ASC`;

const SQL_STATS_STOP_REASONS = `SELECT stop_reason AS r, COUNT(*) AS c
  FROM turns WHERE prompt_version = ? AND stop_reason IS NOT NULL
  GROUP BY stop_reason ORDER BY c DESC, r ASC`;

const SQL_STATS_FAILURES = `SELECT error_class AS e, COUNT(*) AS c
  FROM turns WHERE prompt_version = ? AND error_class IS NOT NULL
  GROUP BY error_class ORDER BY c DESC, e ASC`;

/**
 * Ordered tool-call shape. `json_each` walks each turn's `tool_calls` array and
 * `COUNT(DISTINCT turn_id)` counts each tool ONCE PER TURN (a tool invoked twice
 * in one turn still counts as one), which is "how many captured turns invoked
 * it". `json_valid` guards a stray non-JSON value so the viewer never crashes.
 */
const SQL_STATS_TOOLS = `SELECT j.value AS tool, COUNT(DISTINCT t.turn_id) AS count
  FROM turns t, json_each(t.tool_calls) j
  WHERE t.prompt_version = ? AND t.tool_calls IS NOT NULL AND json_valid(t.tool_calls)
  GROUP BY j.value ORDER BY count DESC, tool ASC`;

// Retention targets TURN BODIES only — it selects from `turns` and touches no
// prompt-library table. Keep it that way: prompt versions are permanent.
const SQL_SELECT_PRUNABLE = `SELECT turn_id AS turnId, body_file AS bodyFile
  FROM turns
  WHERE body_file IS NOT NULL AND body_state IN ('full', 'truncated') AND requested_at < ?`;

const SQL_MARK_PRUNED = `UPDATE turns SET body_state = 'pruned' WHERE turn_id = ?`;

/**
 * Every body file still referenced by a turn row (any state, including
 * `pruned`: a crash between the marking transaction and the caller's unlink
 * leaves the file on disk with its row still naming it). The writer's orphan
 * sweep compares this set with the files on disk so a crash-window orphan is
 * reclaimed on the next retention pass.
 */
const SQL_LIST_BODY_FILES = `SELECT DISTINCT body_file AS bodyFile
  FROM turns WHERE body_file IS NOT NULL`;

/* ------------------------------------------------------------------ *
 * Public input/result types
 * ------------------------------------------------------------------ */

/**
 * One `turns` row to insert. Mirrors the index columns; the writer builds it from
 * a {@link import("./log-types.ts").TurnRecord} plus the resolved body file. All
 * nullable columns may be omitted (normalized to NULL). `failoverEvents` are
 * written in the SAME transaction, keyed to the turn's assigned `turn_id`.
 */
export interface TurnRow {
  readonly sessionId: string;
  readonly seq: number;
  readonly requestedAt: string;
  readonly respondedAt?: string | null;
  readonly modelRequested?: string | null;
  readonly modelServed?: string | null;
  readonly backend?: string | null;
  readonly path?: string | null;
  readonly promptVersion?: string | null;
  readonly stopReason?: string | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly latencyMs?: number | null;
  readonly failover?: boolean;
  readonly errorClass?: ErrorClass | null;
  readonly bodyFile?: string | null;
  readonly bodyBytes?: number | null;
  readonly bodyState?: BodyState | null;
  readonly toolCalls?: readonly string[] | null;
  readonly subagentOf?: number | null;
  /** Credential-pool transitions observed while serving this turn. */
  readonly failoverEvents?: readonly FailoverEvent[];
  /**
   * Extended telemetry for this turn, written to `turn_telemetry` in the same
   * transaction. Omitted/null = no telemetry row.
   */
  readonly telemetry?: TurnTelemetry | null;
  /**
   * Token-optimizer summary of the serving attempt, written to
   * `turn_optimizer` in the same transaction. Omitted/null = no row (the
   * optimizer was disabled, or this is a failure row).
   */
  readonly optimizer?: TurnOptimizerStats | null;
}

/**
 * The per-session contribution of one batch of INSERTED turns: `firstSeen` /
 * `lastSeen` are the extremes over the rows that actually landed in this batch
 * and `inserted` how many did. Applied incrementally to the `sessions` rollup in
 * the same transaction as the inserts.
 */
export interface SessionDelta {
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly inserted: number;
}

/**
 * Result of inserting a batch of turns: the assigned `turn_id`s in input order
 * (0 for a row that could not be resolved) plus the per-session deltas the
 * rollup was (or would have been) advanced by.
 */
export interface TurnBatchResult {
  readonly ids: readonly number[];
  readonly sessions: ReadonlyMap<string, SessionDelta>;
}

/** Options for {@link IndexDb.listTurns}. */
export interface ListTurnsOptions {
  /** Max rows to return; omitted means no limit. */
  readonly limit?: number;
  /** Rows to skip; default 0. */
  readonly offset?: number;
  /** `seq` order; default `"asc"` (chronological). */
  readonly order?: "asc" | "desc";
}

/** Result of {@link IndexDb.pruneBodiesOlderThan}: the files the caller deletes. */
export interface PruneResult {
  /** `body_file` paths now marked `pruned`; the caller MUST delete each one. */
  readonly files: readonly string[];
  /** Number of index rows transitioned to `pruned` (== `files.length`). */
  readonly pruned: number;
}

/** Construction options for {@link IndexDb}. */
export interface IndexDbOptions {
  /** Spool path override; defaults to `index-spool.jsonl` beside the database. */
  readonly spoolPath?: string;
  /** SQLite `busy_timeout` (ms); default 5000. */
  readonly busyTimeoutMs?: number;
  /** SQLite `page_size` (bytes); default 4096. */
  readonly pageSize?: number;
}

/** Per-tool counts across a set of compared prompt versions (aligned to `hashes`). */
export interface ToolCallComparisonRow {
  readonly tool: string;
  /** Invocation counts, index-aligned to {@link PromptVersionComparison.hashes}. */
  readonly counts: readonly number[];
}

/** Cross-version comparison: per-version stats plus a tool-presence matrix. */
export interface PromptVersionComparison {
  readonly hashes: readonly string[];
  readonly versions: readonly PromptVersionStats[];
  /** Union of tools across all compared versions, ordered by total count desc. */
  readonly tools: readonly ToolCallComparisonRow[];
}

/* ------------------------------------------------------------------ *
 * Internal row shapes + coercion helpers
 * ------------------------------------------------------------------ */

interface TurnDbRow {
  turn_id: number;
  session_id: string;
  seq: number;
  requested_at: string;
  responded_at: string | null;
  model_requested: string | null;
  model_served: string | null;
  backend: string | null;
  path: string | null;
  prompt_version: string | null;
  stop_reason: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  latency_ms: number | null;
  failover: number | null;
  error_class: string | null;
  body_file: string | null;
  body_bytes: number | null;
  body_state: string | null;
  tool_calls: string | null;
  subagent_of: number | null;
}

interface RequestMetadataDbRow {
  request_id: string;
  requested_at: string;
  responded_at: string | null;
  session_id: string | null;
  caller_key_label: string;
  serving_key_label: string | null;
  model_requested: string;
  model_served: string | null;
  provider: string | null;
  tier: string | null;
  status: number | null;
  error_class: string | null;
  requested_effort: string | null;
  effective_effort: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  thinking_tokens: number | null;
  estimated_input_tokens: number | null;
  exact_input_tokens: number | null;
  ttfb_ms: number | null;
  latency_ms: number | null;
  failover_attempts: number;
  streamed: number | null;
  backend: string | null;
  translation_path: string | null;
}

interface RequestMetadataSummaryDbRow {
  keyLabel: string;
  tier: string | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  thinkingTokens: number;
  avgEstimatedInputTokens: number | null;
  avgInputTokens: number | null;
  avgTtfbMs: number | null;
  errors: number;
  requestedEffort: string | null;
  effectiveEffort: string | null;
}

interface PromptVersionMetaDbRow {
  hash: string;
  created_at: string | null;
  last_seen: string | null;
  seen_count: number | null;
  system_bytes: number | null;
  tools_bytes: number | null;
}

interface PromptVersionDbRow extends PromptVersionMetaDbRow {
  system_json: string | null;
  tools_json: string | null;
  injected_json: string | null;
}

interface SessionDbRow {
  id: string;
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  firstAt: string;
  lastAt: string;
}

interface TelemetryDbRow {
  turn_id: number;
  thinking_tokens: number | null;
  effort: string | null;
  thinking_type: string | null;
  tool_use_count: number | null;
}

interface OptimizerDbRow {
  turn_id: number;
  arm: string;
  triggered: number;
  estimated_tokens: number;
  bytes_before: number;
  bytes_after: number;
  thinking_blocks_removed: number;
  tool_results_pruned: number;
  frontier: number;
}

/**
 * `avgLatencyMs` is nullable (latency_ms may be NULL on every row of a group);
 * `avgEstimatedTokens` never is — the column is NOT NULL and a group only
 * exists with at least one row.
 */
interface OptimizerAnalyticsDbRow {
  arm: string;
  requests: number;
  triggered: number;
  pruned: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  avgLatencyMs: number | null;
  avgEstimatedTokens: number;
  bytesBefore: number;
  bytesAfter: number;
  thinkingBlocksRemoved: number;
  toolResultsPruned: number;
}

interface AnalyticsDbRow {
  day: string;
  tier: string;
  provider: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  thinkingTokens: number;
  toolUseCount: number;
  avgLatencyMs: number | null;
  errors: number;
}

interface StatsAggDbRow {
  turns: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  minMs: number | null;
  maxMs: number | null;
  avgMs: number | null;
}

/** `body_state` value crossing the SQLite boundary, or null when unrecognized. */
function asBodyState(v: unknown): BodyState | null {
  if (typeof v !== "string") return null;
  return (BODY_STATES as readonly string[]).includes(v) ? (v as BodyState) : null;
}

/** `error_class` value crossing the SQLite boundary, or null when unrecognized. */
function asErrorClass(v: unknown): ErrorClass | null {
  if (typeof v !== "string") return null;
  return (ERROR_CLASSES as readonly string[]).includes(v) ? (v as ErrorClass) : null;
}

/**
 * `turn_optimizer.arm` value crossing the SQLite boundary. The column is NOT
 * NULL and only ever written as one of {@link TURN_OPTIMIZER_ARMS}; anything
 * else reads back as the default `active` arm rather than a bogus label.
 */
function asOptimizerArm(v: unknown): TurnOptimizerArm {
  return v === "control" ? "control" : "active";
}

/** Parse the `tool_calls` JSON column to a string array, or null when absent. */
function asToolCalls(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return null;
  }
}

/** Map a `turns` row to the public {@link TurnMeta} shape. */
function toTurnMeta(r: TurnDbRow): TurnMeta {
  return {
    turnId: r.turn_id,
    sessionId: r.session_id,
    seq: r.seq,
    requestedAt: r.requested_at,
    respondedAt: r.responded_at,
    modelRequested: r.model_requested,
    modelServed: r.model_served,
    backend: r.backend,
    path: r.path,
    promptVersion: r.prompt_version,
    stopReason: r.stop_reason,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    latencyMs: r.latency_ms,
    // Legacy rows can have `failover IS NULL`; only the explicit 1 is true.
    failover: r.failover === 1,
    errorClass: asErrorClass(r.error_class),
    bodyFile: r.body_file,
    bodyBytes: r.body_bytes,
    bodyState: asBodyState(r.body_state),
    toolCalls: asToolCalls(r.tool_calls),
    subagentOf: r.subagent_of,
  };
}

/** Build the WHERE clause shared by the request_metadata list/summary reads. */
function buildMetadataWhere(
  cutoff: string,
  keyLabel: string | undefined,
  tier: string | undefined,
): { readonly sql: string; readonly params: readonly string[] } {
  const clauses = ["requested_at >= ?"];
  const params = [cutoff];
  if (keyLabel !== undefined) {
    clauses.push("caller_key_label = ?");
    params.push(keyLabel);
  }
  if (tier !== undefined) {
    clauses.push("tier = ?");
    params.push(tier);
  }
  return { sql: clauses.join(" AND "), params };
}

/** Round an AVG() result to the nearest integer; 0 when no observation. */
function roundAvg(value: number | null): number {
  return value === null ? 0 : Math.round(value);
}

/**
 * Format a `GROUP_CONCAT(DISTINCT effort)` result as a deterministic,
 * lexicographically sorted comma-joined list (null when no value).
 */
function joinEfforts(raw: string | null): string | null {
  if (raw === null) return null;
  const values = raw.split(",").filter((v) => v.length > 0);
  if (values.length === 0) return null;
  values.sort();
  return values.join(",");
}

/** Map a `request_metadata` row to the public {@link RequestMetadataRow} shape. */
function toRequestMetadataRow(r: RequestMetadataDbRow): RequestMetadataRow {
  return {
    requestId: r.request_id,
    requestedAt: r.requested_at,
    respondedAt: r.responded_at,
    sessionId: r.session_id,
    callerKeyLabel: r.caller_key_label,
    servingKeyLabel: r.serving_key_label,
    modelRequested: r.model_requested,
    modelServed: r.model_served,
    provider: r.provider,
    tier: r.tier,
    status: r.status,
    errorClass: asErrorClass(r.error_class),
    requestedEffort: r.requested_effort,
    effectiveEffort: r.effective_effort,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    thinkingTokens: r.thinking_tokens,
    estimatedInputTokens: r.estimated_input_tokens,
    exactInputTokens: r.exact_input_tokens,
    ttfbMs: r.ttfb_ms,
    latencyMs: r.latency_ms,
    failoverAttempts: r.failover_attempts,
    streamed: r.streamed === null ? null : r.streamed === 1,
    backend: r.backend,
    translationPath: r.translation_path,
  };
}

/** Map a `prompt_versions` row to the public {@link PromptVersionMeta} shape. */
function toPromptVersionMeta(r: PromptVersionMetaDbRow): PromptVersionMeta {
  return {
    hash: r.hash,
    createdAt: r.created_at ?? "",
    lastSeen: r.last_seen ?? r.created_at ?? "",
    seenCount: r.seen_count ?? 0,
    systemBytes: r.system_bytes ?? 0,
    toolsBytes: r.tools_bytes ?? 0,
  };
}

/** Map a full (content-reconstituting) `prompt_versions` row to its record. */
function toPromptVersionRecord(r: PromptVersionDbRow): PromptVersionRecord {
  return {
    ...toPromptVersionMeta(r),
    systemJson: r.system_json ?? "",
    toolsJson: r.tools_json ?? "",
    injectedJson: r.injected_json ?? "",
  };
}

/** sha256 of a canonical prompt part string. */
function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Build a content-addressed part ref from a part's canonical string. */
function makePartRef(content: string): PromptPartRef {
  return { hash: sha256Hex(content), content, bytes: Buffer.byteLength(content, "utf8") };
}

/** A prompt version as persisted: new part-ref form, or a legacy inline record. */
type PromptPersist = PromptVersionWrite | PromptVersionRecord;

/**
 * Normalize a persistable prompt version to the part-ref form. A record from the
 * current writer already carries `system`/`tools`/`injected` part refs; a LEGACY
 * record (an old `index-spool.jsonl` line, or a caller that predates content
 * addressing) carries inline JSON, which is hashed here to build the refs — the
 * same lazy migration the read path performs when it re-sees such a row.
 */
function toPromptVersionWrite(rec: PromptPersist): PromptVersionWrite {
  if ("system" in rec) return rec;
  return {
    hash: rec.hash,
    createdAt: rec.createdAt,
    lastSeen: rec.lastSeen,
    seenCount: rec.seenCount,
    systemBytes: rec.systemBytes,
    toolsBytes: rec.toolsBytes,
    system: makePartRef(rec.systemJson),
    tools: makePartRef(rec.toolsJson),
    injected: makePartRef(rec.injectedJson),
  };
}

/* ------------------------------------------------------------------ *
 * Spool
 * ------------------------------------------------------------------ */

/** A deferred batch: the unit spooled on failure and replayed on next open. */
type SpoolEntry =
  | { readonly kind: "turns"; readonly rows: readonly TurnRow[] }
  | { readonly kind: "prompt_versions"; readonly records: readonly PromptPersist[] }
  | { readonly kind: "request_metadata"; readonly records: readonly RequestMetadataRecord[] }
  | { readonly kind: "sessions"; readonly sessionIds: readonly string[] };

/** Parse one spool line into a typed entry, or null when unusable. */
function parseSpoolEntry(raw: string): SpoolEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { kind, payload } = parsed as { kind?: unknown; payload?: unknown };
  if (!Array.isArray(payload)) return null;
  if (kind === "turns") return { kind, rows: payload as TurnRow[] };
  // Legacy lines carry inline systemJson/toolsJson/injectedJson; new lines carry
  // system/tools/injected part refs. Both are re-normalized on apply.
  if (kind === "prompt_versions") return { kind, records: payload as PromptPersist[] };
  if (kind === "request_metadata") return { kind, records: payload as RequestMetadataRecord[] };
  if (kind === "sessions") return { kind, sessionIds: payload as string[] };
  return null;
}

/**
 * Serialize one spool entry to its on-disk line. The kind is lifted to the top
 * level and the batch array travels under a single `payload` key, so
 * {@link parseSpoolEntry} can read every kind uniformly.
 */
function serializeSpoolEntry(entry: SpoolEntry): string {
  const payload =
    entry.kind === "turns"
      ? entry.rows
      : entry.kind === "prompt_versions"
        ? entry.records
        : entry.kind === "request_metadata"
          ? entry.records
          : entry.sessionIds;
  return JSON.stringify({ kind: entry.kind, payload });
}

/* ------------------------------------------------------------------ *
 * IndexDb
 * ------------------------------------------------------------------ */

/**
 * The SQLite turn index. Open once per process/worker via the constructor (which
 * creates the schema and replays any spooled batches); all statements are cached.
 */
export class IndexDb {
  readonly #db: Database;
  readonly #spoolPath: string;
  readonly #opts: IndexDbOptions;
  readonly #cache = new Map<string, Statement>();
  #opened = false;
  #closed = false;

  /**
   * Open (creating if absent) the index at `indexPath`. Pass `":memory:"` for a
   * throwaway in-memory index (spooling is disabled in that case). File access
   * and the full schema setup happen here, never at import time.
   */
  constructor(indexPath: string, opts: IndexDbOptions = {}) {
    const memory = indexPath === "" || indexPath === ":memory:";
    if (!memory) ensureLogDir(dirname(indexPath));
    this.#db = new Database(indexPath);
    this.#opts = opts;
    this.#spoolPath =
      opts.spoolPath ?? (memory ? "" : join(dirname(indexPath), DEFAULT_SPOOL_NAME));
    this.open();
    if (!memory) {
      // SQLite creates index.db (and journal/WAL/SHM sidecars) with the process
      // umask; tighten the database and any sidecar/spool that exists to 0600.
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        tightenExistingLogFile(`${indexPath}${suffix}`);
      }
      if (this.#spoolPath !== "") tightenExistingLogFile(this.#spoolPath);
    }
  }

  /**
   * Apply pragmas + schema and replay the spool. Idempotent; the constructor
   * calls it, so an explicit `open()` afterwards is a harmless no-op.
   */
  open(): void {
    if (this.#opened || this.#closed) return;
    this.#opened = true;
    this.#configure();
    for (const sql of SCHEMA_SQL) this.#db.run(sql);
    // A DROP (not just a missing CREATE) is what retires a redundant index on an
    // already-populated index.db.
    for (const sql of DROP_SQL) this.#db.run(sql);
    this.replaySpool();
  }

  /* ------------------------------- writes ------------------------------- */

  /**
   * Insert turn rows (plus their failover events and the incremental `sessions`
   * rollup) in ONE transaction, returning the assigned `turn_id`s in input order
   * plus the per-session deltas. Idempotent per `(session_id, seq)`: a re-insert
   * of an existing turn is ignored (changes === 0), contributes nothing to the
   * rollup, and its id is re-read. Never throws — on any SQLite error the batch
   * is spooled and an empty result is returned.
   */
  insertTurnRows(rows: readonly TurnRow[]): TurnBatchResult {
    return this.#writeBatch(rows, []);
  }

  /**
   * Atomic flush (the writer's hot path): turn rows (+ failover + the
   * incremental `sessions` rollup) AND prompt versions committed as ONE
   * transaction, so a flush is a single commit rather than one per kind. Never
   * throws — on failure BOTH entry kinds are spooled, so replay is unchanged.
   */
  commitFlush(
    rows: readonly TurnRow[],
    prompts: readonly PromptPersist[],
    metadata: readonly RequestMetadataRecord[] = [],
  ): TurnBatchResult {
    return this.#writeBatch(rows, prompts, metadata);
  }

  /**
   * Insert (or replace, by `request_id`) one always-on request-metadata row in
   * one transaction. Idempotent: `INSERT OR REPLACE` means a retried write
   * replaces the same row rather than duplicating it. Never throws — on any
   * SQLite error the row is spooled and replayed on the next open.
   */
  insertRequestMetadata(row: RequestMetadataRecord): void {
    try {
      this.#transaction(() => this.#insertMetadataInner(row));
    } catch (err) {
      this.#spool({ kind: "request_metadata", records: [row] }, err);
    }
  }

  /**
   * Upsert prompt versions in ONE transaction: the metadata row, the three
   * content-addressed parts and the version -> parts mapping together. Each
   * record is written to its stated ABSOLUTE state (`created_at` is set once, on
   * first insert, and preserved thereafter). Callers should pre-aggregate per
   * hash; a repeated hash in one call simply leaves the last record's values.
   * Never throws.
   */
  upsertPromptVersions(records: readonly PromptPersist[]): void {
    if (records.length === 0) return;
    try {
      this.#commitPrompts(records);
    } catch (err) {
      this.#spool({ kind: "prompt_versions", records }, err);
    }
  }

  /**
   * DERIVE/REPAIR the `sessions` rollup for the given session ids from their
   * authoritative `turns` rows, in ONE transaction. The flush path no longer
   * needs this (the rollup now travels with the turn inserts), but it stays as
   * the idempotent repair path and the applier for legacy `sessions` spool
   * entries. Never throws.
   */
  upsertSessions(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return;
    try {
      this.#upsertSessions(sessionIds);
    } catch (err) {
      this.#spool({ kind: "sessions", sessionIds }, err);
    }
  }

  /* -------------------------------- reads ------------------------------- */

  /** All sessions, newest activity first. */
  listSessions(): SessionSummary[] {
    const rows = this.#prep(SQL_LIST_SESSIONS).all() as SessionDbRow[];
    return rows.map((r) => ({
      id: r.id,
      turnCount: r.turnCount,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      firstAt: r.firstAt,
      lastAt: r.lastAt,
    }));
  }

  /** Turn metadata for one session, `seq`-ascending unless `opts.order` says otherwise. */
  listTurns(sessionId: string, opts: ListTurnsOptions = {}): TurnMeta[] {
    const direction = opts.order === "desc" ? "DESC" : "ASC";
    const limit = opts.limit ?? -1;
    const offset = opts.offset ?? 0;
    const sql = `SELECT ${TURN_COLUMNS} FROM turns
      WHERE session_id = ? ORDER BY seq ${direction} LIMIT ? OFFSET ?`;
    const rows = this.#prep(sql).all(sessionId, limit, offset) as TurnDbRow[];
    return rows.map(toTurnMeta);
  }

  /**
   * Turn metadata for one session with `requested_at >= sinceIso`, filtered IN
   * SQL so a range export (today/1h) never scans a session's full history and
   * decompresses every old body. Same ordering/pagination as {@link listTurns}.
   */
  listTurnsSince(sessionId: string, sinceIso: string, opts: ListTurnsOptions = {}): TurnMeta[] {
    const direction = opts.order === "desc" ? "DESC" : "ASC";
    const limit = opts.limit ?? -1;
    const offset = opts.offset ?? 0;
    const sql = `SELECT ${TURN_COLUMNS} FROM turns
      WHERE session_id = ? AND requested_at >= ? ORDER BY seq ${direction} LIMIT ? OFFSET ?`;
    const rows = this.#prep(sql).all(sessionId, sinceIso, limit, offset) as TurnDbRow[];
    return rows.map(toTurnMeta);
  }

  /**
   * List `request_metadata` rows in the UTC-day-aligned `days` window (clamped
   * 1..90, non-finite -> 7, same window as {@link analytics}), newest
   * `requested_at` first with `request_id` as the deterministic tie-breaker.
   * Optional `keyLabel` / `tier` filters are exact. `limit` is bounded to
   * 0..5000 (non-finite -> 500) and `offset` clamped to >= 0; `total` is the
   * full count for the same window + filters (unaffected by pagination).
   */
  listRequestMetadata(
    opts: ListRequestMetadataOptions,
    now: Date = new Date(),
  ): RequestMetadataList {
    const cutoff = analyticsWindowStart(opts.days, now);
    const where = buildMetadataWhere(cutoff, opts.keyLabel, opts.tier);
    const totalRow = this.#prep(
      `SELECT COUNT(*) AS total FROM request_metadata WHERE ${where.sql}`,
    ).get(...where.params) as { total: number } | null;
    const total = totalRow?.total ?? 0;
    const limit = Number.isFinite(opts.limit)
      ? Math.min(5000, Math.max(0, Math.floor(opts.limit)))
      : 500;
    const offset = Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0;
    const rows = this.#prep(
      `SELECT ${REQUEST_METADATA_COLUMNS} FROM request_metadata
        WHERE ${where.sql} ORDER BY requested_at DESC, request_id ASC LIMIT ? OFFSET ?`,
    ).all(...where.params, limit, offset) as RequestMetadataDbRow[];
    return { rows: rows.map(toRequestMetadataRow), total };
  }

  /**
   * Aggregate `request_metadata` by (caller_key_label, tier) over the same UTC
   * window as {@link listRequestMetadata}, with the same exact filters. Ordered
   * by keyLabel ASC then tier ASC (SQLite NULL tier sorts first). See
   * {@link RequestMetadataSummary} for the averages/errors/effort rules.
   */
  summarizeRequestMetadata(
    days: number,
    filters: RequestMetadataFilters = {},
    now: Date = new Date(),
  ): RequestMetadataSummary[] {
    const cutoff = analyticsWindowStart(days, now);
    const where = buildMetadataWhere(cutoff, filters.keyLabel, filters.tier);
    const rows = this.#prep(
      `${SQL_SUMMARY_REQUEST_METADATA} WHERE ${where.sql}
        GROUP BY caller_key_label, tier
        ORDER BY caller_key_label ASC, tier ASC`,
    ).all(...where.params) as RequestMetadataSummaryDbRow[];
    return rows.map((r) => ({
      keyLabel: r.keyLabel,
      tier: r.tier,
      requests: r.requests,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      cacheCreationTokens: r.cacheCreationTokens,
      thinkingTokens: r.thinkingTokens,
      avgEstimatedInputTokens: roundAvg(r.avgEstimatedInputTokens),
      avgInputTokens: roundAvg(r.avgInputTokens),
      avgTtfbMs: roundAvg(r.avgTtfbMs),
      errors: r.errors,
      requestedEffort: joinEfforts(r.requestedEffort),
      effectiveEffort: joinEfforts(r.effectiveEffort),
    }));
  }

  /**
   * Delete `request_metadata` rows with `requested_at < cutoffIso`, returning
   * the number of rows deleted. The caller owns the retention policy
   * (`retentionDays == 0` keeps everything); throws on a SQLite error so the
   * writer's best-effort sweep can log it.
   */
  pruneRequestMetadata(cutoffIso: string): number {
    const info = this.#prep(SQL_PRUNE_REQUEST_METADATA).run(cutoffIso);
    return info.changes;
  }

  /** One turn by `(sessionId, seq)`, or null when absent. */
  getTurn(sessionId: string, seq: number): TurnMeta | null {
    const row = this.#prep(SQL_GET_TURN).get(sessionId, seq) as TurnDbRow | null;
    return row ? toTurnMeta(row) : null;
  }

  /** Extended telemetry for one turn by `turn_id`, or null when none was captured. */
  getTurnTelemetry(turnId: number): TurnTelemetryRecord | null {
    const row = this.#prep(SQL_GET_TELEMETRY).get(turnId) as TelemetryDbRow | null;
    if (!row) return null;
    return {
      turnId: row.turn_id,
      ...(row.thinking_tokens !== null ? { thinkingTokens: row.thinking_tokens } : {}),
      ...(row.effort !== null ? { effort: row.effort } : {}),
      ...(row.thinking_type !== null ? { thinkingType: row.thinking_type } : {}),
      ...(row.tool_use_count !== null ? { toolUseCount: row.tool_use_count } : {}),
    };
  }

  /**
   * Per-day × tier × provider aggregates over the last `days` UTC calendar
   * days, computed in SQL over `turns` LEFT JOIN `turn_telemetry`. The window
   * is aligned to the UTC day boundary so it covers exactly `days` buckets
   * (including today's UTC day) — a rolling `now - days` cutoff would disagree
   * with the `substr(requested_at, 1, 10)` day buckets. `days` is clamped to
   * 1..90 (non-finite → 7). See SQL_ANALYTICS for the tier/provider derivation
   * (virtual tiers collapse to the tier name; non-canonical ids report as
   * `legacy:<id>`, empty/NULL as `unknown`). `avgLatencyMs` is 0 for a bucket
   * with no latency data. Read-only; safe to call on the reader connection
   * while the writer commits.
   */
  analytics(days: number, now: Date = new Date()): AnalyticsRow[] {
    const cutoff = analyticsWindowStart(days, now);
    const rows = this.#prep(SQL_ANALYTICS).all(cutoff) as AnalyticsDbRow[];
    return rows.map((r) => ({
      day: r.day,
      tier: r.tier,
      provider: r.provider,
      requests: r.requests,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      thinkingTokens: r.thinkingTokens,
      toolUseCount: r.toolUseCount,
      avgLatencyMs: r.avgLatencyMs === null ? 0 : Math.round(r.avgLatencyMs),
      errors: r.errors,
    }));
  }

  /** Token-optimizer summary for one turn by `turn_id`, or null when none was recorded. */
  getTurnOptimizer(turnId: number): TurnOptimizerRecord | null {
    const row = this.#prep(SQL_GET_OPTIMIZER).get(turnId) as OptimizerDbRow | null;
    if (!row) return null;
    return {
      turnId: row.turn_id,
      arm: asOptimizerArm(row.arm),
      triggered: row.triggered === 1,
      estimatedTokens: row.estimated_tokens,
      bytesBefore: row.bytes_before,
      bytesAfter: row.bytes_after,
      thinkingBlocksRemoved: row.thinking_blocks_removed,
      toolResultsPruned: row.tool_results_pruned,
      frontier: row.frontier,
    };
  }

  /**
   * Token-optimizer A/B readout over the SAME window as {@link analytics}
   * (one row per arm present, `active` before `control`; empty when no turn
   * in the window carries a `turn_optimizer` row — an optimizer-disabled
   * deployment always reads `{ arms: [] }`). See SQL_OPTIMIZER_ANALYTICS for
   * the column derivation. Read-only; safe on the reader connection.
   */
  optimizerAnalytics(days: number, now: Date = new Date()): OptimizerAnalytics {
    const cutoff = analyticsWindowStart(days, now);
    const rows = this.#prep(SQL_OPTIMIZER_ANALYTICS).all(cutoff) as OptimizerAnalyticsDbRow[];
    const arms: OptimizerArmStats[] = rows.map((r) => ({
      arm: asOptimizerArm(r.arm),
      requests: r.requests,
      triggered: r.triggered,
      pruned: r.pruned,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      avgLatencyMs: r.avgLatencyMs === null ? 0 : Math.round(r.avgLatencyMs),
      avgEstimatedTokens: Math.round(r.avgEstimatedTokens),
      bytesBefore: r.bytesBefore,
      bytesAfter: r.bytesAfter,
      thinkingBlocksRemoved: r.thinkingBlocksRemoved,
      toolResultsPruned: r.toolResultsPruned,
    }));
    return { arms };
  }

  /**
   * All prompt versions, most recently seen first. METADATA ONLY — the ~244 KB
   * content of each version is deliberately not read, so a listing does not
   * deserialize the whole library.
   */
  listPromptVersions(): PromptVersionMeta[] {
    const rows = this.#prep(SQL_LIST_PROMPT_VERSIONS).all() as PromptVersionMetaDbRow[];
    return rows.map(toPromptVersionMeta);
  }

  /** Metadata for one prompt version (no content), or null when absent. */
  getPromptVersionMeta(hash: string): PromptVersionMeta | null {
    const row = this.#prep(SQL_GET_PROMPT_VERSION_META).get(hash) as PromptVersionMetaDbRow | null;
    return row ? toPromptVersionMeta(row) : null;
  }

  /**
   * One prompt version WITH its reconstructed content by hash, or null when
   * absent. Parts-first with the legacy inline columns as fallback.
   */
  getPromptVersion(hash: string): PromptVersionRecord | null {
    const row = this.#prep(SQL_GET_PROMPT_VERSION).get(hash) as PromptVersionDbRow | null;
    return row ? toPromptVersionRecord(row) : null;
  }

  /**
   * Aggregates for one prompt version: turn/session counts, token sums, latency,
   * `stop_reason` and `error_class` histograms, served models and the ordered
   * tool-call shape. A hash with no turns yields a zeroed record.
   */
  statsForPromptVersion(hash: string): PromptVersionStats {
    const agg = this.#prep(SQL_STATS_AGG).get(hash) as StatsAggDbRow | null;
    const modelsServed = (this.#prep(SQL_STATS_MODELS).all(hash) as { m: string }[]).map(
      (r) => r.m,
    );
    const stopReasons: Record<string, number> = {};
    for (const r of this.#prep(SQL_STATS_STOP_REASONS).all(hash) as { r: string; c: number }[]) {
      stopReasons[r.r] = r.c;
    }
    const failures: Partial<Record<ErrorClass, number>> = {};
    for (const r of this.#prep(SQL_STATS_FAILURES).all(hash) as { e: string; c: number }[]) {
      const cls = asErrorClass(r.e);
      if (cls) failures[cls] = r.c;
    }
    const toolCallShape: ToolCallShape[] = (
      this.#prep(SQL_STATS_TOOLS).all(hash) as { tool: string; count: number }[]
    ).map((r) => ({ tool: r.tool, count: r.count }));

    const minMs = agg?.minMs ?? null;
    const maxMs = agg?.maxMs ?? null;
    const avgMs = agg?.avgMs ?? null;
    return {
      hash,
      turns: agg?.turns ?? 0,
      sessions: agg?.sessions ?? 0,
      modelsServed,
      inputTokens: agg?.inputTokens ?? 0,
      outputTokens: agg?.outputTokens ?? 0,
      cacheReadTokens: agg?.cacheReadTokens ?? 0,
      latency: {
        minMs: minMs ?? 0,
        maxMs: maxMs ?? 0,
        avgMs: avgMs === null ? 0 : Math.round(avgMs),
      },
      stopReasons,
      failures,
      toolCallShape,
    };
  }

  /**
   * Cross-version comparison: per-version stats for each hash (in the given
   * order) plus a tool-presence matrix over the union of invoked tools, so the
   * orchestration analyst can see how a prompt change shifted the tool mix.
   */
  comparePromptVersions(hashes: readonly string[]): PromptVersionComparison {
    const versions = hashes.map((h) => this.statsForPromptVersion(h));
    const totals = new Map<string, number>();
    const perVersion = versions.map((stats) => {
      const counts = new Map<string, number>();
      for (const shape of stats.toolCallShape) {
        counts.set(shape.tool, shape.count);
        totals.set(shape.tool, (totals.get(shape.tool) ?? 0) + shape.count);
      }
      return counts;
    });
    const tools: ToolCallComparisonRow[] = [...totals.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([tool]) => ({ tool, counts: perVersion.map((m) => m.get(tool) ?? 0) }));
    return { hashes: [...hashes], versions, tools };
  }

  /* ------------------------------ retention ----------------------------- */

  /**
   * Mark TURN BODIES older than `days` as `pruned`, returning the file paths the
   * caller must delete from disk. `days <= 0` keeps everything (retention off).
   * Already-shed/pruned rows are skipped; the index row survives regardless.
   *
   * INVARIANT — retention applies to turn bodies ONLY. The prompt library
   * (`prompt_versions`, `prompt_version_content`, `prompt_parts`) is NEVER
   * pruned, deleted or aged out by any code path: system prompts and tool
   * schemas are strategic records, and `retentionDays` must never touch them.
   * The only DELETE in this module targets `failover_events` (re-inserted per
   * turn), and this sweep's SQL selects exclusively from `turns`.
   */
  pruneBodiesOlderThan(days: number, now: Date = new Date()): PruneResult {
    if (!(days > 0)) return { files: [], pruned: 0 };
    const cutoff = new Date(now.getTime() - days * MS_PER_DAY).toISOString();
    return this.#transaction(() => {
      const rows = this.#prep(SQL_SELECT_PRUNABLE).all(cutoff) as {
        turnId: number;
        bodyFile: string;
      }[];
      const files: string[] = [];
      for (const r of rows) {
        this.#prep(SQL_MARK_PRUNED).run(r.turnId);
        files.push(r.bodyFile);
      }
      return { files, pruned: files.length };
    });
  }

  /**
   * Every `body_file` path still referenced by a `turns` row (any `body_state`).
   * The writer uses this as the reference set for its orphan-body sweep:
   * `pruneBodiesOlderThan` marks rows in SQLite and returns the files to
   * delete, so a crash between commit and unlink leaves an unreferenced-by-
   * cleanup file behind. Comparing on-disk session bodies against this list on
   * the next retention pass reclaims those orphans (including files whose row
   * is already `pruned` and whose original result was lost).
   */
  listReferencedBodyFiles(): string[] {
    const rows = this.#prep(SQL_LIST_BODY_FILES).all() as { bodyFile: string }[];
    return rows.map((r) => r.bodyFile);
  }

  /* -------------------------------- spool ------------------------------- */

  /**
   * Re-apply spooled batches and clear the spool. Runs automatically from
   * {@link open}; also callable explicitly. Valid entries that still fail to
   * apply (e.g. the database is momentarily unavailable) are kept for the next
   * open; only irrecoverable, unparseable lines are dropped, and only loudly.
   */
  replaySpool(): void {
    if (this.#spoolPath === "" || !existsSync(this.#spoolPath)) return;
    let raw: string;
    try {
      raw = readFileSync(this.#spoolPath, "utf8");
    } catch (err) {
      logger.warn("logging index spool unreadable; deferring replay", {
        spool: this.#spoolPath,
        error: errorMessage(err),
      });
      return;
    }

    const pending: SpoolEntry[] = [];
    let dropped = 0;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      const entry = parseSpoolEntry(trimmed);
      if (entry) pending.push(entry);
      else dropped++;
    }

    const failed: SpoolEntry[] = [];
    for (const entry of pending) {
      try {
        this.#applyEntry(entry);
      } catch (err) {
        failed.push(entry);
        logger.warn("logging index spool replay deferred a batch", {
          kind: entry.kind,
          error: errorMessage(err),
        });
      }
    }
    if (dropped > 0) {
      logger.warn("logging index spool dropped unparseable lines", {
        spool: this.#spoolPath,
        lines: dropped,
      });
    }
    if (failed.length === 0) {
      // The `sessions` rollup is DERIVED from the `turns` rows, but a batch whose
      // turn insert failed could still have landed a rollup computed without those
      // turns. Re-derive it for every session this replay just restored, so
      // `listSessions().turnCount` cannot under-count after a spill.
      //
      // Run the THROWING repair path here (never the public `upsertSessions`,
      // which catches and appends a new `sessions` entry to the spool file):
      // if the repair fails, that entry must survive as a failed entry so
      // `#rewriteSpool` keeps it — calling `#clearSpool()` next would delete the
      // just-appended repair record along with the rest of the spool.
      const touched = new Set<string>();
      for (const entry of pending) {
        if (entry.kind !== "turns") continue;
        for (const row of entry.rows) touched.add(row.sessionId);
      }
      if (touched.size > 0) {
        const sessionIds = [...touched];
        try {
          this.#upsertSessions(sessionIds);
        } catch (err) {
          failed.push({ kind: "sessions", sessionIds });
          logger.warn("logging index spool replay deferred a batch", {
            kind: "sessions",
            error: errorMessage(err),
          });
        }
      }
    }
    if (failed.length === 0) {
      this.#clearSpool();
      if (pending.length > 0) {
        logger.info("logging index spool replayed", { batches: pending.length });
      }
    } else {
      this.#rewriteSpool(failed);
    }
  }

  /* -------------------------------- close ------------------------------- */

  /** Finalize every cached statement and close the database cleanly. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const stmt of this.#cache.values()) {
      try {
        stmt.finalize();
      } catch (err) {
        logger.warn("logging index statement finalize failed", { error: errorMessage(err) });
      }
    }
    this.#cache.clear();
    // Plain close() (sqlite3_close_v2): no throw-on-finalized semantics, and it is
    // a no-op if already closed.
    this.#db.close();
  }

  /* ------------------------------- private ------------------------------ */

  /** Set the pragmas that matter for this workload, in the required order. */
  #configure(): void {
    const busy = Math.max(0, Math.floor(this.#opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
    const pageSize = Math.max(0, Math.floor(this.#opts.pageSize ?? DEFAULT_PAGE_SIZE));
    // journal_mode must be set (and cannot change) outside a transaction; DELETE
    // is deliberate — WAL is unsafe and slow on the Docker bind mount.
    this.#db.run("PRAGMA journal_mode = DELETE");
    this.#db.run(`PRAGMA busy_timeout = ${busy}`);
    // FULL, not NORMAL: in rollback-journal mode NORMAL leaves the database file
    // unsynced after commit, so a power loss can corrupt it. Once retention prunes
    // old bodies the index is the ONLY surviving record of those turns, and commits
    // are batched to a few per second, so the extra fsyncs are cheap insurance.
    this.#db.run("PRAGMA synchronous = FULL");
    if (pageSize > 0) this.#db.run(`PRAGMA page_size = ${pageSize}`);
  }

  /**
   * Commit a flush atomically: turn rows (+ failover + the incremental
   * `sessions` rollup) and prompt versions in ONE transaction. On any SQLite
   * error the whole transaction rolls back and BOTH entry kinds are spooled, so
   * a replay re-applies exactly what the old per-kind spooling would have. Never
   * throws.
   */
  #writeBatch(
    rows: readonly TurnRow[],
    prompts: readonly PromptPersist[],
    metadata: readonly RequestMetadataRecord[] = [],
  ): TurnBatchResult {
    if (rows.length === 0 && prompts.length === 0 && metadata.length === 0) {
      return { ids: [], sessions: new Map() };
    }
    try {
      return this.#transaction(() => {
        const result = this.#commitTurnsInner(rows);
        this.#commitPromptsInner(prompts);
        this.#commitMetadataInner(metadata);
        return result;
      });
    } catch (err) {
      if (rows.length > 0) this.#spool({ kind: "turns", rows }, err);
      if (prompts.length > 0) this.#spool({ kind: "prompt_versions", records: prompts }, err);
      if (metadata.length > 0) {
        this.#spool({ kind: "request_metadata", records: metadata }, err);
      }
      return { ids: [], sessions: new Map() };
    }
  }

  /** Insert/replace one request_metadata row (no transaction; throws). */
  #insertMetadataInner(row: RequestMetadataRecord): void {
    this.#prep(SQL_INSERT_REQUEST_METADATA).run(
      row.requestId,
      row.requestedAt,
      row.respondedAt ?? null,
      row.sessionId ?? null,
      row.callerKeyLabel,
      row.servingKeyLabel ?? null,
      row.modelRequested,
      row.modelServed ?? null,
      row.provider ?? null,
      row.tier ?? null,
      row.status ?? null,
      row.errorClass ?? null,
      row.requestedEffort ?? null,
      row.effectiveEffort ?? null,
      row.inputTokens ?? null,
      row.outputTokens ?? null,
      row.cacheReadTokens ?? null,
      row.cacheCreationTokens ?? null,
      row.thinkingTokens ?? null,
      row.estimatedInputTokens ?? null,
      row.exactInputTokens ?? null,
      row.ttfbMs ?? null,
      row.latencyMs ?? null,
      row.failoverAttempts,
      row.streamed == null ? null : row.streamed ? 1 : 0,
      row.backend ?? null,
      row.translationPath ?? null,
    );
  }

  /** Insert/replace a batch of request_metadata rows (no transaction; throws). */
  #commitMetadataInner(records: readonly RequestMetadataRecord[]): void {
    for (const row of records) this.#insertMetadataInner(row);
  }

  /** Wrap {@link #commitTurnsInner} in its own transaction (spool replay). */
  #commitTurns(rows: readonly TurnRow[]): TurnBatchResult {
    return this.#transaction(() => this.#commitTurnsInner(rows));
  }

  /**
   * Insert turns + their failover events and advance each affected session's
   * rollup by the delta of the rows that actually landed — all without opening a
   * transaction (the caller owns it). Throws on any SQLite error.
   */
  #commitTurnsInner(rows: readonly TurnRow[]): TurnBatchResult {
    const ids: number[] = [];
    const deltas = new Map<string, { firstSeen: string; lastSeen: string; inserted: number }>();
    for (const row of rows) {
      const info = this.#prep(SQL_INSERT_TURN).run(
        row.sessionId,
        row.seq,
        row.requestedAt,
        row.respondedAt ?? null,
        row.modelRequested ?? null,
        row.modelServed ?? null,
        row.backend ?? null,
        row.path ?? null,
        row.promptVersion ?? null,
        row.stopReason ?? null,
        row.inputTokens ?? null,
        row.outputTokens ?? null,
        row.cacheReadTokens ?? null,
        row.latencyMs ?? null,
        row.failover ? 1 : 0,
        row.errorClass ?? null,
        row.bodyFile ?? null,
        row.bodyBytes ?? null,
        row.bodyState ?? null,
        row.toolCalls != null ? JSON.stringify(row.toolCalls) : null,
        row.subagentOf ?? null,
      );
      const inserted = info.changes === 1;
      // On insert, lastInsertRowid IS the turn_id; only an ignored re-insert
      // (changes === 0) needs the id re-read.
      let turnId: number;
      if (inserted) {
        turnId = Number(info.lastInsertRowid);
      } else {
        const found = this.#prep(SQL_SELECT_TURN_ID).get(row.sessionId, row.seq) as {
          turn_id: number;
        } | null;
        turnId = found?.turn_id ?? 0;
      }
      ids.push(turnId);
      // Extended telemetry rides in the SAME transaction, keyed to the turn.
      // Upserted so a spool replay replaces rather than duplicates.
      const telemetry = row.telemetry;
      if (turnId > 0 && telemetry != null) {
        this.#prep(SQL_UPSERT_TELEMETRY).run(
          turnId,
          telemetry.thinkingTokens ?? null,
          telemetry.effort ?? null,
          telemetry.thinkingType ?? null,
          telemetry.toolUseCount ?? null,
        );
      }
      // Token-optimizer summary rides in the SAME transaction, keyed to the
      // turn. Upserted so a spool replay replaces rather than duplicates.
      const optimizer = row.optimizer;
      if (turnId > 0 && optimizer != null) {
        this.#prep(SQL_UPSERT_OPTIMIZER).run(
          turnId,
          optimizer.arm,
          optimizer.triggered ? 1 : 0,
          optimizer.estimatedTokens,
          optimizer.bytesBefore,
          optimizer.bytesAfter,
          optimizer.thinkingBlocksRemoved,
          optimizer.toolResultsPruned,
          optimizer.frontier,
        );
      }
      const events = row.failoverEvents;
      if (turnId > 0 && events && events.length > 0) {
        // Replace any prior rows for this turn so a spool replay is idempotent
        // rather than appending duplicates.
        this.#prep(SQL_DELETE_FAILOVER).run(turnId);
        for (const ev of events) {
          this.#prep(SQL_INSERT_FAILOVER).run(turnId, ev.fromLabel, ev.toLabel, ev.reason);
        }
      }
      if (inserted) {
        const responded = row.respondedAt ?? row.requestedAt;
        const delta = deltas.get(row.sessionId);
        if (delta === undefined) {
          deltas.set(row.sessionId, {
            firstSeen: row.requestedAt,
            lastSeen: responded,
            inserted: 1,
          });
        } else {
          if (row.requestedAt < delta.firstSeen) delta.firstSeen = row.requestedAt;
          if (responded > delta.lastSeen) delta.lastSeen = responded;
          delta.inserted += 1;
        }
      }
    }
    for (const [sid, delta] of deltas) {
      this.#prep(SQL_UPSERT_SESSION).run(sid, delta.firstSeen, delta.lastSeen, delta.inserted);
    }
    return { ids, sessions: deltas };
  }

  /** Wrap {@link #commitPromptsInner} in its own transaction. */
  #commitPrompts(records: readonly PromptPersist[]): void {
    this.#transaction(() => this.#commitPromptsInner(records));
  }

  /**
   * Write each prompt version's parts, its parts mapping and its metadata row —
   * no transaction opened (the caller owns it). A legacy inline record is
   * normalized to part refs first. Throws on any SQLite error.
   */
  #commitPromptsInner(records: readonly PromptPersist[]): void {
    for (const rec of records) {
      const write = toPromptVersionWrite(rec);
      this.#prep(SQL_UPSERT_PROMPT).run(
        write.hash,
        write.createdAt,
        write.lastSeen,
        write.seenCount,
        write.systemBytes,
        write.toolsBytes,
      );
      for (const part of [write.system, write.tools, write.injected]) {
        this.#prep(SQL_UPSERT_PROMPT_PART).run(part.hash, part.content, part.bytes);
      }
      this.#prep(SQL_UPSERT_PROMPT_CONTENT).run(
        write.hash,
        write.system.hash,
        write.tools.hash,
        write.injected.hash,
      );
    }
  }

  /** Refresh the sessions rollup by derivation; throws on any SQLite error. */
  #upsertSessions(sessionIds: readonly string[]): void {
    this.#transaction(() => {
      for (const sid of sessionIds) this.#prep(SQL_REDERIVE_SESSION).run(sid);
    });
  }

  /** Re-apply one spooled batch via the throwing private paths. */
  #applyEntry(entry: SpoolEntry): void {
    switch (entry.kind) {
      case "turns":
        this.#commitTurns(entry.rows);
        break;
      case "prompt_versions":
        this.#commitPrompts(entry.records);
        break;
      case "request_metadata":
        this.#transaction(() => this.#commitMetadataInner(entry.records));
        break;
      case "sessions":
        this.#upsertSessions(entry.sessionIds);
        break;
    }
  }

  /**
   * Run `fn` inside one BEGIN..COMMIT, rolling back on any throw. BEGIN/COMMIT
   * are themselves cached prepared statements so the hot path does not re-prepare
   * them on every batch.
   */
  #transaction<T>(fn: () => T): T {
    this.#prep("BEGIN").run();
    try {
      const out = fn();
      this.#prep("COMMIT").run();
      return out;
    } catch (err) {
      try {
        this.#prep("ROLLBACK").run();
      } catch {
        // Already rolled back or no active transaction — the original error wins.
      }
      throw err;
    }
  }

  /** Append a failed batch to the spool; never throws (logs loudly if it cannot). */
  #spool(entry: SpoolEntry, err: unknown): void {
    if (this.#spoolPath === "") {
      logger.error("logging index write failed (no spool: in-memory index)", {
        kind: entry.kind,
        error: errorMessage(err),
      });
      return;
    }
    try {
      ensureLogDir(dirname(this.#spoolPath));
      appendLogFile(this.#spoolPath, `${serializeSpoolEntry(entry)}\n`);
      logger.error("logging index write failed; spooled batch for replay", {
        kind: entry.kind,
        error: errorMessage(err),
      });
    } catch (spoolErr) {
      logger.error("logging index write AND spool append failed; metadata lost", {
        kind: entry.kind,
        error: errorMessage(err),
        spoolError: errorMessage(spoolErr),
      });
    }
  }

  /** Delete the spool file once every entry has been applied. Never throws. */
  #clearSpool(): void {
    if (this.#spoolPath === "") return;
    try {
      rmSync(this.#spoolPath, { force: true });
    } catch (err) {
      logger.warn("logging index spool clear failed", {
        spool: this.#spoolPath,
        error: errorMessage(err),
      });
    }
  }

  /** Atomically rewrite the spool with only the still-pending entries. Never throws. */
  #rewriteSpool(entries: readonly SpoolEntry[]): void {
    if (this.#spoolPath === "") return;
    try {
      const tmp = `${this.#spoolPath}.tmp`;
      const body = entries.map((e) => serializeSpoolEntry(e)).join("\n");
      writeLogFile(tmp, entries.length > 0 ? `${body}\n` : "");
      renameSync(tmp, this.#spoolPath);
    } catch (err) {
      // The original spool is left intact on any failure, so nothing is lost.
      logger.warn("logging index spool rewrite failed; spool left as-is", {
        spool: this.#spoolPath,
        error: errorMessage(err),
      });
    }
  }

  /** Compile-or-fetch a cached prepared statement. */
  #prep(sql: string): Statement {
    if (this.#closed) throw new Error("IndexDb is closed");
    const cached = this.#cache.get(sql);
    if (cached) return cached;
    const stmt = this.#db.prepare(sql);
    this.#cache.set(sql, stmt);
    return stmt;
  }
}
