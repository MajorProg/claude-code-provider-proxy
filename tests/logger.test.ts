/**
 * Logger unit tests (Task 5.1 / design §4.1): one JSON object per line, typed
 * fields, stdout/stderr routing by level, LOG_LEVEL gating, and the
 * errorMessage / newRequestId helpers.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { errorMessage, logger, newRequestId, parseLevel } from "../src/logging/logger.ts";

const REPO_ROOT = join(import.meta.dir, "..");

interface Captured {
  stdout: string[];
  stderr: string[];
}

/** Capture console output for assertions, keeping stdout and stderr separate. */
function capture(fn: () => void): Captured {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a: unknown[]) => {
    stdout.push(a.join(" "));
  };
  console.warn = (...a: unknown[]) => {
    stderr.push(a.join(" "));
  };
  console.error = (...a: unknown[]) => {
    stderr.push(a.join(" "));
  };
  try {
    fn();
  } finally {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  }
  return { stdout, stderr };
}

function parse(line: string | undefined): Record<string, unknown> {
  expect(line).toBeDefined();
  return JSON.parse(line as string) as Record<string, unknown>;
}

describe("logger", () => {
  test("writes one JSON object per line with typed fields and an ISO timestamp", () => {
    const out = capture(() =>
      logger.info("request completed", {
        status: 200,
        streamed: false,
        note: "has space",
        count: 3,
      }),
    );
    expect(out.stdout).toHaveLength(1);
    expect(out.stderr).toHaveLength(0);
    const record = parse(out.stdout[0]);
    expect(record.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(record.level).toBe("info");
    expect(record.msg).toBe("request completed");
    expect(record.status).toBe(200);
    expect(typeof record.status).toBe("number");
    expect(record.streamed).toBe(false);
    expect(typeof record.streamed).toBe("boolean");
    expect(record.note).toBe("has space");
    expect(record.count).toBe(3);
    // Outside a request scope there is no automatic enrichment.
    expect("requestId" in record).toBe(false);
    expect("keyLabel" in record).toBe(false);
  });

  test("drops undefined fields but keeps explicit false/zero values", () => {
    const out = capture(() => logger.warn("x", { a: 1, b: undefined, zero: 0, off: false }));
    const record = parse(out.stderr[0]);
    expect(record.msg).toBe("x");
    expect(record.level).toBe("warn");
    expect(record.a).toBe(1);
    expect(record.zero).toBe(0);
    expect(record.off).toBe(false);
    expect("b" in record).toBe(false);
  });

  test("routes info to stdout and warn/error to stderr as JSON", () => {
    const out = capture(() => {
      logger.info("info-visible", { n: 1 });
      logger.warn("warn-visible", { n: 2 });
      logger.error("error-visible", { n: 3 });
    });
    expect(out.stdout.map((l) => parse(l).msg)).toEqual(["info-visible"]);
    expect(out.stderr.map((l) => parse(l).msg)).toEqual(["warn-visible", "error-visible"]);
    expect(parse(out.stderr[1]).n).toBe(3);
  });

  /** Run the real logger in a child with an explicit LOG_LEVEL (Bun auto-loads .env). */
  function logInChild(level: "info" | "debug"): {
    stdout: Record<string, unknown>[];
    stderr: Record<string, unknown>[];
  } {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      // Drop inherited coverage config so the child never writes a coverage dir.
      if (v !== undefined && !k.startsWith("BUN_COVERAGE") && k !== "LOG_LEVEL") env[k] = v;
    }
    env.LOG_LEVEL = level;
    const loggerPath = JSON.stringify(join(REPO_ROOT, "src/logging/logger.ts"));
    const script =
      `import { logger } from ${loggerPath}; ` +
      `logger.debug("d", { n: 1 }); logger.info("i", { flag: true }); ` +
      `logger.warn("w"); logger.error("e");`;
    const proc = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: REPO_ROOT,
      env,
    });
    expect(proc.exitCode).toBe(0);
    const split = (text: string) =>
      text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => parse(l));
    return { stdout: split(proc.stdout.toString()), stderr: split(proc.stderr.toString()) };
  }

  test("LOG_LEVEL=debug emits debug/info to stdout and warn/error to stderr as JSON", () => {
    const out = logInChild("debug");
    expect(out.stdout.map((r) => r.msg)).toEqual(["d", "i"]);
    expect(out.stderr.map((r) => r.msg)).toEqual(["w", "e"]);
    expect(out.stdout[0]?.level).toBe("debug");
    expect(out.stdout[0]?.n).toBe(1);
    expect(out.stdout[1]?.flag).toBe(true);
    expect(out.stderr[0]?.level).toBe("warn");
    expect(out.stderr[1]?.level).toBe("error");
  });

  test("LOG_LEVEL=info suppresses debug while still emitting info/warn/error", () => {
    const out = logInChild("info");
    expect(out.stdout.map((r) => r.msg)).toEqual(["i"]);
    expect(out.stderr.map((r) => r.msg)).toEqual(["w", "e"]);
  });
});

describe("parseLevel", () => {
  test("accepts valid levels case-insensitively and falls back to info", () => {
    expect(parseLevel("DEBUG")).toBe("debug");
    expect(parseLevel("warn")).toBe("warn");
    expect(parseLevel("error")).toBe("error");
    expect(parseLevel("info")).toBe("info");
    expect(parseLevel(undefined)).toBe("info");
    expect(parseLevel("verbose")).toBe("info");
  });
});

describe("errorMessage", () => {
  test("extracts message from Error", () => {
    expect(errorMessage(new Error("nope"))).toBe("nope");
  });
  test("stringifies non-Error values", () => {
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
  });
});

describe("newRequestId", () => {
  test("returns an 8-char hex id", () => {
    const id = newRequestId();
    expect(id).toMatch(/^[0-9a-f]{8}$/);
  });
});
