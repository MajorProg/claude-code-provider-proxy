/**
 * Log-storage permission policy (R21 / #1089).
 *
 * The logging root and its subdirectories are created mode 0700 and every file
 * written under the logging dir is created mode 0600 (turn bodies, index.db +
 * sidecars, spool, upstream-error captures, cooldown state). Existing entries
 * from earlier runs (or created by SQLite with the process umask) are tightened
 * best-effort on writer startup and during the retention sweep: directories to
 * 0700, regular files to 0600. Symlinks are NEVER followed (so a link inside
 * the logging dir can never chmod a target outside it), and failures are warned
 * once per error class per pass — a permission problem must never break logging
 * or inference.
 */
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { errorMessage, logger } from "./logger.ts";

/** Mode for the logging root and every directory under it (owner-only rwx). */
export const LOG_DIR_MODE = 0o700;

/** Mode for every file written under the logging dir (owner-only rw). */
export const LOG_FILE_MODE = 0o600;

/** Minimal stat surface used by the permission walker (satisfied by fs.Stats). */
export interface PathStat {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** Minimal dirent surface used by the permission walker (satisfied by fs.Dirent). */
export interface PathEntry extends PathStat {
  readonly name: string;
}

/** Injectable filesystem surface (tests exercise the failure paths). */
export interface LogPermissionOps {
  readonly lstatSync: (path: string) => PathStat;
  readonly chmodSync: (path: string, mode: number) => void;
  readonly readdirSync: (path: string) => readonly PathEntry[];
}

const REAL_OPS: LogPermissionOps = {
  lstatSync: (path) => lstatSync(path),
  chmodSync: (path, mode) => chmodSync(path, mode),
  readdirSync: (path) => readdirSync(path, { withFileTypes: true }),
};

/** Error code as a string ("unknown" for code-less throws). */
function errorCode(err: unknown): string {
  const code = (err as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : "unknown";
}

function warnPermission(message: string, path: string, err: unknown): void {
  logger.warn(message, { path, code: errorCode(err), error: errorMessage(err) });
}

/**
 * Create `dir` (recursively) with mode 0700. Existing directories are left
 * alone here (startup/sweep tightening owns looser modes, and a deliberately
 * read-only directory must stay read-only for the write paths).
 */
export function ensureLogDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: LOG_DIR_MODE });
}

/** Write a logging file with mode 0600 (tightens an existing target too). */
export function writeLogFile(path: string, data: string | Uint8Array): void {
  writeFileSync(path, data, { mode: LOG_FILE_MODE });
  chmodSync(path, LOG_FILE_MODE);
}

/** Append to a logging file, creating it mode 0600 and tightening an existing file. */
export function appendLogFile(path: string, data: string): void {
  appendFileSync(path, data, { mode: LOG_FILE_MODE });
  chmodSync(path, LOG_FILE_MODE);
}

/**
 * Tighten ONE existing regular file to 0600 (best-effort). Absent paths are a
 * silent no-op; symlinks and non-files are skipped without following them.
 */
export function tightenExistingLogFile(
  file: string,
  ops: Pick<LogPermissionOps, "lstatSync" | "chmodSync"> = REAL_OPS,
): void {
  let stat: PathStat;
  try {
    stat = ops.lstatSync(file);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      warnPermission("log file permission tightening failed", file, err);
    }
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return;
  try {
    ops.chmodSync(file, LOG_FILE_MODE);
  } catch (err) {
    warnPermission("log file permission tightening failed", file, err);
  }
}

/**
 * Best-effort recursive tightening of an existing logging tree: directories to
 * 0700, regular files to 0600. The root itself is tightened when it is a
 * directory (or a regular file); a missing root is ignored and a symlink root is
 * never followed. Symlinks inside the tree are skipped. Failures warn once per
 * error class for the whole pass so a large broken tree cannot flood the log.
 */
export function tightenLogTree(root: string, ops: LogPermissionOps = REAL_OPS): void {
  const warned = new Set<string>();
  const warnOnce = (path: string, err: unknown): void => {
    const code = errorCode(err);
    if (warned.has(code)) return;
    warned.add(code);
    warnPermission("log directory permission tightening failed", path, err);
  };
  let rootStat: PathStat;
  try {
    rootStat = ops.lstatSync(root);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") warnOnce(root, err);
    return;
  }
  if (rootStat.isSymbolicLink()) return;
  if (rootStat.isDirectory()) {
    tightenDirectory(root, ops, warnOnce);
  } else if (rootStat.isFile()) {
    try {
      ops.chmodSync(root, LOG_FILE_MODE);
    } catch (err) {
      warnOnce(root, err);
    }
  }
}

function tightenDirectory(
  dir: string,
  ops: LogPermissionOps,
  warnOnce: (path: string, err: unknown) => void,
): void {
  try {
    ops.chmodSync(dir, LOG_DIR_MODE);
  } catch (err) {
    warnOnce(dir, err);
  }
  let entries: readonly PathEntry[];
  try {
    entries = ops.readdirSync(dir);
  } catch (err) {
    warnOnce(dir, err);
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      tightenDirectory(full, ops, warnOnce);
    } else if (entry.isFile()) {
      try {
        ops.chmodSync(full, LOG_FILE_MODE);
      } catch (err) {
        warnOnce(full, err);
      }
    }
  }
}
