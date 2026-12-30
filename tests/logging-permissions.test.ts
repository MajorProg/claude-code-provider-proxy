/**
 * Log-storage permission tests (Task 5.5 / R21, #1089).
 *
 * The logging root + session/date directories are created 0700 and every file
 * written under the logging dir is created 0600; existing loose entries are
 * tightened best-effort on writer startup and during the retention sweep.
 * Hermetic: temp directories only.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggingConfig } from "../src/config.ts";
import { UpstreamError } from "../src/errors.ts";
import { IndexDb, type TurnRow } from "../src/logging/index-db.ts";
import { LogStore } from "../src/logging/log-store.ts";
import type { TurnRecord, WriterConfig } from "../src/logging/log-types.ts";
import { logger } from "../src/logging/logger.ts";
import {
  ensureLogDir,
  type LogPermissionOps,
  tightenExistingLogFile,
  tightenLogTree,
} from "../src/logging/permissions.ts";
import { UpstreamErrorCapture } from "../src/logging/upstream-errors.ts";
import { InlineWriter } from "../src/logging/writer.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-logging-permissions-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function loggingConfig(dir: string, over: Partial<LoggingConfig> = {}): LoggingConfig {
  return {
    enabled: true,
    dir,
    systemDir: "system",
    sessionDir: "sessions",
    captureTimeoutMs: 120_000,
    compression: { enabled: false, minAgeMinutes: 10 },
    capture: { systemPrompts: false, chatTurns: true, upstreamErrors: false },
    retentionDays: 30,
    maxTurnBytes: 8 * 1024 * 1024,
    inFlightBudgetBytes: 256 * 1024 * 1024,
    indexFlushMs: 60_000,
    zstdLevel: 3,
    ...over,
  };
}

function writerConfig(dir: string, over: Partial<WriterConfig> = {}): WriterConfig {
  return {
    dir,
    sessionDir: "sessions",
    indexPath: join(dir, "index.db"),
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

function row(sessionId: string, seq: number): TurnRow {
  return {
    sessionId,
    seq,
    requestedAt: "2026-09-12T10:00:00.000Z",
    respondedAt: "2026-09-12T10:00:01.000Z",
    modelRequested: "bedrock.converse.global.model-x",
    modelServed: "model-x",
    backend: "converse",
    path: "converse",
    promptVersion: null,
    stopReason: "end_turn",
    inputTokens: 10,
    outputTokens: 5,
  };
}

describe("log storage: fresh directories and files are created 0700 / 0600", () => {
  test("LogStore creates root, session dirs 0700 and body/index files 0600", async () => {
    const dir = join(root, "logs");
    const s = new LogStore(loggingConfig(dir), { writerMode: "inline" });
    try {
      await s.recordTurn(turn("sess-1"));
      await s.flush();
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, "sessions"))).toBe(0o700);
      expect(mode(join(dir, "sessions", "sess-1"))).toBe(0o700);
      expect(mode(join(dir, "index.db"))).toBe(0o600);
      const files = readdirSync(join(dir, "sessions", "sess-1"));
      expect(files).toHaveLength(1);
      expect(mode(join(dir, "sessions", "sess-1", files[0] ?? ""))).toBe(0o600);
    } finally {
      await s.close();
    }
  });

  test("IndexDb creates its directory 0700, index.db and spool 0600", () => {
    const dir = join(root, "db");
    const spoolPath = join(dir, "spool.jsonl");
    const idx = new IndexDb(join(dir, "index.db"), { spoolPath });
    try {
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, "index.db"))).toBe(0o600);
      // Closed database: the batch cannot commit and is appended to the spool.
      idx.close();
      idx.insertTurnRows([row("s1", 1)]);
      expect(mode(spoolPath)).toBe(0o600);
    } finally {
      idx.close();
    }
  });

  test("upstream-error date directories are 0700 and capture files 0600", async () => {
    const captureRoot = join(root, "logs", "upstream-errors");
    const cap = new UpstreamErrorCapture({ dir: captureRoot });
    cap.record(new UpstreamError(429, "rate limited", { upstreamBody: "{}" }), {
      requestId: "req-1",
    });
    await cap.flush();
    expect(mode(captureRoot)).toBe(0o700);
    const days = readdirSync(captureRoot);
    expect(days).toHaveLength(1);
    const dayDir = join(captureRoot, days[0] ?? "");
    expect(mode(dayDir)).toBe(0o700);
    const files = readdirSync(dayDir);
    expect(files).toHaveLength(1);
    expect(mode(join(dayDir, files[0] ?? ""))).toBe(0o600);
  });

  test("a disabled LogStore touches nothing on disk", async () => {
    const dir = join(root, "never-created", "logs");
    const s = new LogStore(loggingConfig(dir, { enabled: false }), { writerMode: "inline" });
    try {
      await s.verifyWritable();
      await s.recordTurn(turn("sess-1"));
      await s.flush();
    } finally {
      await s.close();
    }
    expect(existsSync(join(root, "never-created"))).toBe(false);
  });
});

describe("log storage: existing loose permissions are tightened", () => {
  test("writer startup tightens loose dirs to 0700 and files to 0600, skipping symlinks", async () => {
    const dir = join(root, "logs");
    const sub = join(dir, "system");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(dir, "loose.txt"), "x");
    writeFileSync(join(sub, "loose.bin"), "y");
    chmodSync(dir, 0o755);
    chmodSync(sub, 0o755);
    chmodSync(join(dir, "loose.txt"), 0o644);
    chmodSync(join(sub, "loose.bin"), 0o644);
    // A symlink inside the log tree must NOT be followed: its target keeps its
    // loose mode outside the logging dir.
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "outside");
    chmodSync(outside, 0o644);
    symlinkSync(outside, join(dir, "outside-link"));

    const w = new InlineWriter(writerConfig(dir));
    try {
      expect(mode(dir)).toBe(0o700);
      expect(mode(sub)).toBe(0o700);
      expect(mode(join(dir, "loose.txt"))).toBe(0o600);
      expect(mode(join(sub, "loose.bin"))).toBe(0o600);
      expect(mode(join(dir, "index.db"))).toBe(0o600);
      expect(mode(outside)).toBe(0o644);
    } finally {
      await w.close();
    }
  });

  test("retention sweep tightens entries created after startup (even with retention 0)", async () => {
    const dir = join(root, "logs");
    const w = new InlineWriter(writerConfig(dir, { retentionDays: 0 }));
    try {
      const looseFile = join(dir, "after-start.txt");
      writeFileSync(looseFile, "x");
      chmodSync(looseFile, 0o644);
      const looseDir = join(dir, "after-start");
      mkdirSync(looseDir);
      chmodSync(looseDir, 0o755);
      await w.pruneBodies();
      expect(mode(looseFile)).toBe(0o600);
      expect(mode(looseDir)).toBe(0o700);
    } finally {
      await w.close();
    }
  });
});

describe("permissions helpers: edge cases and error paths", () => {
  test("ensureLogDir creates nested dirs 0700", () => {
    const nested = join(root, "a", "b", "c");
    ensureLogDir(nested);
    expect(mode(join(root, "a"))).toBe(0o700);
    expect(mode(join(root, "a", "b"))).toBe(0o700);
    expect(mode(nested)).toBe(0o700);
  });

  test("tightenLogTree ignores a missing root, a symlink root and handles a file root", () => {
    const missing = join(root, "missing");
    expect(() => tightenLogTree(missing)).not.toThrow();

    const target = join(root, "target.txt");
    writeFileSync(target, "x");
    chmodSync(target, 0o644);
    const link = join(root, "link-root");
    symlinkSync(target, link);
    tightenLogTree(link);
    expect(mode(target)).toBe(0o644);

    tightenLogTree(target);
    expect(mode(target)).toBe(0o600);
  });

  test("tightenLogTree warns once per failure class and continues the walk", () => {
    const dir = join(root, "tree");
    mkdirSync(dir);
    const entries = [
      { name: "link", isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false },
      { name: "sub", isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false },
      { name: "file1", isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true },
      { name: "file2", isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true },
    ];
    const chmodded: string[] = [];
    const ops: LogPermissionOps = {
      lstatSync: () => ({
        isSymbolicLink: () => false,
        isDirectory: () => true,
        isFile: () => false,
      }),
      readdirSync: (path) => (path === dir ? entries : []),
      chmodSync: (path) => {
        if (path.endsWith("file1") || path.endsWith("file2")) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        chmodded.push(path);
      },
    };
    const warn = spyOn(logger, "warn");
    try {
      tightenLogTree(dir, ops);
      expect(chmodded).toContain(dir);
      expect(chmodded).toContain(join(dir, "sub"));
      // file1 and file2 both fail EACCES -> a single warn for the class.
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("tightenLogTree catches lstat and readdir failures without throwing", () => {
    const ops = (over: Partial<LogPermissionOps>): LogPermissionOps => ({
      lstatSync: () => ({
        isSymbolicLink: () => false,
        isDirectory: () => true,
        isFile: () => false,
      }),
      readdirSync: () => [],
      chmodSync: () => {},
      ...over,
    });
    const warn = spyOn(logger, "warn");
    try {
      // Non-ENOENT lstat failure (with a code and without one).
      tightenLogTree(
        root,
        ops({
          lstatSync: () => {
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          },
        }),
      );
      tightenLogTree(
        root,
        ops({
          lstatSync: () => {
            throw new Error("no code");
          },
        }),
      );
      // ENOENT lstat: silent.
      tightenLogTree(
        root,
        ops({
          lstatSync: () => {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          },
        }),
      );
      // Directory chmod + readdir failures are warned, never thrown.
      tightenLogTree(
        root,
        ops({
          chmodSync: () => {
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          },
          readdirSync: () => {
            throw Object.assign(new Error("not a dir"), { code: "ENOTDIR" });
          },
        }),
      );
      // A root that is neither dir nor file is ignored.
      tightenLogTree(
        root,
        ops({
          lstatSync: () => ({
            isSymbolicLink: () => false,
            isDirectory: () => false,
            isFile: () => false,
          }),
        }),
      );
      // A file root whose chmod fails is warned, never thrown.
      tightenLogTree(
        root,
        ops({
          lstatSync: () => ({
            isSymbolicLink: () => false,
            isDirectory: () => false,
            isFile: () => true,
          }),
          chmodSync: () => {
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          },
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("tightenExistingLogFile tightens files and skips symlinks/dirs/absent paths", () => {
    const file = join(root, "existing.txt");
    writeFileSync(file, "x");
    chmodSync(file, 0o644);
    tightenExistingLogFile(file);
    expect(mode(file)).toBe(0o600);

    // Symlink: target untouched.
    chmodSync(file, 0o644);
    const link = join(root, "link.txt");
    symlinkSync(file, link);
    tightenExistingLogFile(link);
    expect(mode(file)).toBe(0o644);

    // Directory: skipped.
    const dir = join(root, "somedir");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    tightenExistingLogFile(dir);
    expect(mode(dir)).toBe(0o755);

    // Absent path: no throw.
    expect(() => tightenExistingLogFile(join(root, "missing.txt"))).not.toThrow();
  });

  test("tightenExistingLogFile warns on lstat/chmod failures without throwing", () => {
    const warn = spyOn(logger, "warn");
    try {
      const statOk = () => ({
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
      });
      expect(() =>
        tightenExistingLogFile(join(root, "x"), {
          lstatSync: () => {
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          },
          chmodSync: () => {},
        }),
      ).not.toThrow();
      expect(() =>
        tightenExistingLogFile(join(root, "x"), {
          lstatSync: () => {
            throw new Error("no code");
          },
          chmodSync: () => {},
        }),
      ).not.toThrow();
      expect(() =>
        tightenExistingLogFile(join(root, "x"), {
          lstatSync: statOk,
          chmodSync: () => {
            throw Object.assign(new Error("denied"), { code: "EPERM" });
          },
        }),
      ).not.toThrow();
    } finally {
      warn.mockRestore();
    }
  });
});
