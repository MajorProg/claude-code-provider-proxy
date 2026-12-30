/**
 * Opt-in capture of raw UPSTREAM error responses for future fixture recording.
 *
 * A provider rejecting a translation (z.ai 1310/1313 quota, 1210 conversion bug,
 * 1261 context-too-long, Meta reasoning-effort 400s, …) is the single most
 * valuable diagnostic for the fixture suite — but those bodies are currently
 * only ever truncated into a log line and then gone. This module persists the
 * raw body (plus status, route/model context and serving metadata) as a JSON
 * file under `<logging.dir>/upstream-errors/<YYYY-MM-DD>/`, so a future
 * `scripts/capture-fixtures.ts` import can turn an authentic capture into a
 * hermetic fixture instead of a hand-authored payload.
 *
 * Gated by `logging.capture.upstreamErrors` (default OFF — production behavior
 * is unchanged until an operator opts in) and master-gated by
 * `logging.enabled`. NEVER stores request headers or credentials: the serving
 * key is recorded by LABEL only (`provider/label`), and free-text fields are
 * redacted for credential-shaped URL parts before they hit the file.
 *
 * Bounds: the body is capped at {@link MAX_BODY_BYTES} (256 KiB), at most
 * {@link MAX_FILES_PER_DAY} captures are kept per UTC day, and day directories
 * older than {@link RETENTION_DAYS} (14) are pruned on the first capture of a
 * new day. All writes are fire-and-forget, serialized on one chain, and a
 * failure is logged — an error capture must never affect the response path.
 */
import { randomUUID } from "node:crypto";
import { readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { UpstreamError } from "../errors.ts";
import { errorMessage, logger } from "./logger.ts";
import { ensureLogDir, LOG_FILE_MODE } from "./permissions.ts";

/** Per-body byte cap before the stored body is truncated (256 KiB). */
export const MAX_BODY_BYTES = 256 * 1024;

/** Per-UTC-day capture cap; further errors that day are dropped (logged once). */
export const MAX_FILES_PER_DAY = 500;

/** Day directories older than this are deleted (14 days). */
export const RETENTION_DAYS = 14;

/** Context the server fills in for one capture (all optional, all clone-safe). */
export interface UpstreamErrorMeta {
  readonly requestId?: string | null;
  readonly method?: string | null;
  readonly path?: string | null;
  /** Outbound route/URL of the failing attempt (from `err.context.route`), or null. */
  readonly route?: string | null;
  /** Provider id that served the failing attempt, or null when unknown. */
  readonly provider?: string | null;
  /** Canonical model the client asked for. */
  readonly requestedModel?: string | null;
  /** Canonical model actually served (or the route's invocation id). */
  readonly servedModel?: string | null;
  /** `provider/label` of the pool entry that served — a LABEL, never the key. */
  readonly servingKey?: string | null;
}

/** The on-disk capture shape (self-describing so an import needs no schema). */
export interface UpstreamErrorRecord {
  readonly capturedAt: string;
  readonly requestId: string | null;
  readonly method: string | null;
  readonly path: string | null;
  readonly route: string | null;
  readonly provider: string | null;
  readonly requestedModel: string | null;
  readonly servedModel: string | null;
  readonly servingKey: string | null;
  readonly status: number;
  readonly errorClass: string | null;
  readonly message: string;
  readonly context: Record<string, string | number | boolean | null>;
  readonly bodyTruncated: boolean;
  readonly body: string;
}

/**
 * Redact credential-shaped URL parts in free text: a `userinfo@host` prefix and
 * the VALUES of sensitive query parameters (key/token/secret/sig/signature/
 * credential/password/auth). The upstream BODY itself is stored verbatim (it is
 * provider output, never our credential); this applies to logs-derived fields.
 */
export function redactSecrets(value: string): string {
  return value
    .replace(/\/\/[^/@\s]+@/g, "//[redacted]@")
    .replace(
      /([?&][^=&\s]*(?:key|token|secret|sig|signature|credential|password|auth)[^=&\s]*=)[^&\s]*/gi,
      "$1[redacted]",
    );
}

/** Keep only scalar context entries, redacted and length-capped. */
export function sanitizeContext(
  context: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (context === undefined) return out;
  for (const [key, value] of Object.entries(context)) {
    if (typeof value === "string") {
      const capped = value.length > 1024 ? `${value.slice(0, 1024)}…` : value;
      out[key] = redactSecrets(capped);
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      out[key] = value;
    }
    // Objects/arrays/undefined are dropped: nothing a fixture import needs.
  }
  return out;
}

/** Options for {@link UpstreamErrorCapture} (bounds are constants by default). */
export interface UpstreamErrorCaptureOptions {
  /** Root directory (the `<YYYY-MM-DD>` subdirectories live under it). */
  readonly dir: string;
  readonly maxBodyBytes?: number;
  readonly maxFilesPerDay?: number;
  readonly retentionDays?: number;
}

/** A length-capped, redacted message for the capture file. */
function capturedMessage(err: UpstreamError): string {
  const raw = err.message.length > 1024 ? `${err.message.slice(0, 1024)}…` : err.message;
  return redactSecrets(raw);
}

/** UTC day directory name for an ISO timestamp. */
function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Fire-and-forget upstream-error recorder. `record` is enqueue-only (it never
 * awaits disk); `flush` and `close` await the serialized write chain. Idempotent
 * and re-entrant: writes are chained, so the per-day cap and retention pruning
 * run strictly ordered.
 */
export class UpstreamErrorCapture {
  readonly #dir: string;
  readonly #maxBodyBytes: number;
  readonly #maxFilesPerDay: number;
  readonly #retentionDays: number;
  #chain: Promise<void> = Promise.resolve();
  #closed = false;
  /** The UTC day the in-memory cap counter belongs to. */
  #day = "";
  /** Number of captures already on disk (or written) for `#day`. */
  #count = 0;
  /** The per-day "cap reached" warning is logged once per day. */
  #capWarned = false;

  constructor(options: UpstreamErrorCaptureOptions) {
    this.#dir = options.dir;
    this.#maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
    this.#maxFilesPerDay = options.maxFilesPerDay ?? MAX_FILES_PER_DAY;
    this.#retentionDays = options.retentionDays ?? RETENTION_DAYS;
  }

  /** Record one upstream error; enqueue-only, never throws, never blocks. */
  record(err: UpstreamError, meta: UpstreamErrorMeta = {}): void {
    if (this.#closed) return;
    this.#chain = this.#chain
      .then(() => this.#writeOne(err, meta))
      .catch((cause) => {
        logger.warn("upstream-error capture failed to persist a capture", {
          message: errorMessage(cause),
        });
      });
  }

  /** Await the pending write chain (tests and orderly shutdown). */
  async flush(): Promise<void> {
    await this.#chain;
  }

  /** Stop accepting captures and await the pending writes. Idempotent. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#chain;
  }

  async #writeOne(err: UpstreamError, meta: UpstreamErrorMeta): Promise<void> {
    const now = new Date().toISOString();
    const day = dayOf(now);
    if (day !== this.#day) {
      this.#day = day;
      this.#count = await countFiles(join(this.#dir, day));
      this.#capWarned = false;
      await pruneOldDays(this.#dir, this.#retentionDays);
    }
    if (this.#count >= this.#maxFilesPerDay) {
      if (!this.#capWarned) {
        this.#capWarned = true;
        logger.warn("upstream-error capture reached its per-day cap", {
          day,
          cap: this.#maxFilesPerDay,
        });
      }
      return;
    }

    const bodyRaw = err.upstreamBody ?? "";
    const bodyTruncated = bodyRaw.length > this.#maxBodyBytes;
    const body = bodyTruncated ? bodyRaw.slice(0, this.#maxBodyBytes) : bodyRaw;
    const record: UpstreamErrorRecord = {
      capturedAt: now,
      requestId: meta.requestId ?? null,
      method: meta.method ?? null,
      path: meta.path ?? null,
      route: meta.route ?? null,
      provider: meta.provider ?? null,
      requestedModel: meta.requestedModel ?? null,
      servedModel: meta.servedModel ?? null,
      servingKey: meta.servingKey ?? null,
      status: err.status,
      errorClass: err.upstreamErrorClass ?? null,
      message: capturedMessage(err),
      context: sanitizeContext(err.context),
      bodyTruncated,
      body,
    };

    const dayDir = join(this.#dir, day);
    ensureLogDir(dayDir);
    const name = `${now.slice(11, 23).replace(/[^0-9]/g, "")}-${randomUUID().slice(0, 8)}-${err.status}.json`;
    const target = join(dayDir, name);
    const tmp = join(dayDir, `.${name}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(record), { mode: LOG_FILE_MODE });
      await rename(tmp, target);
      this.#count += 1;
    } catch (cause) {
      await rm(tmp, { force: true }).catch(() => {});
      throw cause;
    }
  }
}

/** Number of files already in a day directory (0 when it does not exist). */
async function countFiles(dayDir: string): Promise<number> {
  try {
    return (await readdir(dayDir)).length;
  } catch {
    return 0;
  }
}

/** Delete day directories older than `retentionDays`, by their UTC name. */
async function pruneOldDays(dir: string, retentionDays: number): Promise<void> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return; // the root does not exist yet
  }
  for (const entry of entries) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry)) continue;
    if (entry >= cutoff) continue; // ISO dates compare lexicographically
    await rm(join(dir, entry), { recursive: true, force: true }).catch(() => {});
  }
}
