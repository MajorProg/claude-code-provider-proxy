/**
 * Minimal leveled, structured JSON logger (design §4.1 / R19).
 *
 * Wraps console.* with a level gate and emits one JSON object per line:
 * `{"ts":"<ISO>","level":"info","msg":"...", ...fields}` to stdout for
 * debug/info and stderr for warn/error. Field values keep their types; undefined
 * fields are dropped by JSON.stringify. Level is read once from LOG_LEVEL env
 * (debug|info|warn|error), default "info".
 *
 * Request-scoped enrichment: inside `requestContext.run()` the logger merges
 * the current request's `requestId` and caller key label (as `keyLabel`) under
 * any explicitly passed fields — explicit fields win. Lines outside a request
 * scope carry neither automatically.
 *
 * NEVER log secrets: callers pass identifiers (requestId, provider, model,
 * status, latencyMs), never credentials, tokens, headers, or request bodies.
 */
import { requestContextLogFields } from "./request-context.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function parseLevel(raw: string | undefined): LogLevel {
  const v = (raw ?? "").toLowerCase();
  if (v === "debug" || v === "info" || v === "warn" || v === "error") return v;
  return "info";
}

const activeLevel: LogLevel = parseLevel(Bun.env.LOG_LEVEL);

/** Structured fields to append to a log line (identifiers only — no secrets). */
export type LogFields = Record<string, string | number | boolean | undefined>;

function emit(level: LogLevel, msg: string, fields?: LogFields): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[activeLevel]) return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg,
    ...requestContextLogFields(),
    ...fields,
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const logger = {
  level: activeLevel,
  debug: (msg: string, fields?: LogFields): void => emit("debug", msg, fields),
  info: (msg: string, fields?: LogFields): void => emit("info", msg, fields),
  warn: (msg: string, fields?: LogFields): void => emit("warn", msg, fields),
  error: (msg: string, fields?: LogFields): void => emit("error", msg, fields),
};

/** Safe error message extraction (never throws on non-Error values). */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Short correlation id for a request (8 hex chars). */
export function newRequestId(): string {
  return crypto.randomUUID().slice(0, 8);
}
