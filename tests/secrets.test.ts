/**
 * secrets.ts tests (hermetic, real filesystem in a temp dir — no network).
 *
 * Covers secret refs with call-time file reads: sentinel parsing, literal/env
 * resolution, owner-only file modes, missing env/file errors, rotation picked
 * up without restart, serialization refs, and the want-once failure warning.
 * Secret values here are throwaway test strings, never real credentials.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FILE_REF_SENTINEL,
  isSecretSet,
  parseSecretInput,
  readSecret,
  resolveSecret,
  secretEnvRef,
} from "../src/secrets.ts";

let dir = "";

/** Write a secret file with an exact mode and return its path. */
function writeSecret(name: string, content: string, mode: number): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

/** Capture console.warn lines produced while running `fn`. */
function captureWarn(fn: () => void): string[] {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = ((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  }) as typeof console.warn;
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ccpp-secrets-test-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("parseSecretInput", () => {
  test("plain string becomes a literal ref", () => {
    expect(parseSecretInput("plain-value")).toEqual({ kind: "literal", value: "plain-value" });
    expect(parseSecretInput("")).toEqual({ kind: "literal", value: "" });
  });

  test("sentinel token round-trips to a file ref", () => {
    expect(FILE_REF_SENTINEL).toBe("\u0000ccpp-file:");
    const raw = `${FILE_REF_SENTINEL}PROVIDER_KEY_FILE\u0000`;
    expect(parseSecretInput(raw)).toEqual({ kind: "file", envVar: "PROVIDER_KEY_FILE" });
  });

  test("embedded or malformed sentinel markers are rejected", () => {
    const token = `${FILE_REF_SENTINEL}PROVIDER_KEY_FILE\u0000`;
    expect(() => parseSecretInput(`prefix-${token}`)).toThrow();
    expect(() => parseSecretInput(`${token}-suffix`)).toThrow();
    expect(() => parseSecretInput(`${FILE_REF_SENTINEL}PROVIDER_KEY_FILE`)).toThrow();
    expect(() => parseSecretInput(`${FILE_REF_SENTINEL}\u0000`)).toThrow();
    expect(() => parseSecretInput(`${token}${token}`)).toThrow();
  });
});

describe("secretEnvRef", () => {
  test("returns ${VAR} / ${VAR_FILE} refs and undefined for literals", () => {
    expect(secretEnvRef({ kind: "env", envVar: "MY_VAR" })).toBe("${MY_VAR}");
    expect(secretEnvRef({ kind: "file", envVar: "MY_VAR_FILE" })).toBe("${MY_VAR_FILE}");
    expect(secretEnvRef(`${FILE_REF_SENTINEL}MY_VAR_FILE\u0000`)).toBe("${MY_VAR_FILE}");
    expect(secretEnvRef({ kind: "literal", value: "abc" })).toBeUndefined();
    expect(secretEnvRef("abc")).toBeUndefined();
  });
});

describe("readSecret literals and env refs", () => {
  test("literal strings and objects pass through unchanged", () => {
    expect(readSecret("abc")).toEqual({ value: "abc" });
    expect(readSecret({ kind: "literal", value: "xyz" })).toEqual({ value: "xyz" });
    expect(readSecret("")).toEqual({ value: "" });
  });

  test("env ref resolves from the given env map", () => {
    expect(readSecret({ kind: "env", envVar: "TOKEN" }, { TOKEN: "env-value" })).toEqual({
      value: "env-value",
    });
  });

  test("env ref defaults to process.env", () => {
    process.env.CCPP_TEST_SECRET_DEFAULT = "from-process-env";
    try {
      expect(readSecret({ kind: "env", envVar: "CCPP_TEST_SECRET_DEFAULT" })).toEqual({
        value: "from-process-env",
      });
    } finally {
      delete process.env.CCPP_TEST_SECRET_DEFAULT;
    }
  });

  test("missing or empty env vars report missing-env", () => {
    expect(readSecret({ kind: "env", envVar: "NOPE_NOT_SET" }, {})).toEqual({
      value: null,
      error: "missing-env",
    });
    expect(readSecret({ kind: "env", envVar: "EMPTY_VAR" }, { EMPTY_VAR: "" })).toEqual({
      value: null,
      error: "missing-env",
    });
  });
});

describe("readSecret file refs", () => {
  test("reads content and strips trailing CR/LF", () => {
    const path = writeSecret("key1", "s3cr3t-value\r\n", 0o600);
    expect(readSecret({ kind: "file", envVar: "KEY1_FILE" }, { KEY1_FILE: path })).toEqual({
      value: "s3cr3t-value",
    });
    const path2 = writeSecret("key1b", "line1\nline2\n\n", 0o600);
    expect(readSecret({ kind: "file", envVar: "KEY1B_FILE" }, { KEY1B_FILE: path2 })).toEqual({
      value: "line1\nline2",
    });
  });

  test("owner-only mode 0400 is accepted and 0644 is refused as bad-mode", () => {
    const okPath = writeSecret("key2", "read-only-secret\n", 0o400);
    expect(readSecret({ kind: "file", envVar: "KEY2_FILE" }, { KEY2_FILE: okPath })).toEqual({
      value: "read-only-secret",
    });
    const loosePath = writeSecret("key3", "loose-secret\n", 0o644);
    expect(readSecret({ kind: "file", envVar: "KEY3_FILE" }, { KEY3_FILE: loosePath })).toEqual({
      value: null,
      error: "bad-mode",
    });
  });

  test("file rewrite between calls yields the new value (no caching)", () => {
    const path = writeSecret("key4", "first-value\n", 0o600);
    const ref = { kind: "file", envVar: "KEY4_FILE" } as const;
    const env = { KEY4_FILE: path };
    expect(readSecret(ref, env)).toEqual({ value: "first-value" });
    writeFileSync(path, "second-value\n");
    chmodSync(path, 0o600);
    expect(readSecret(ref, env)).toEqual({ value: "second-value" });
  });

  test("missing env var for a file ref reports missing-env", () => {
    expect(readSecret({ kind: "file", envVar: "UNSET_FILE" }, {})).toEqual({
      value: null,
      error: "missing-env",
    });
    expect(readSecret({ kind: "file", envVar: "EMPTY_FILE" }, { EMPTY_FILE: "" })).toEqual({
      value: null,
      error: "missing-env",
    });
  });

  test("missing file reports missing-file", () => {
    const missing = join(dir, "does-not-exist");
    expect(readSecret({ kind: "file", envVar: "MISSING_FILE" }, { MISSING_FILE: missing })).toEqual(
      { value: null, error: "missing-file" },
    );
  });

  test("a directory path reports read-error", () => {
    expect(readSecret({ kind: "file", envVar: "DIR_FILE" }, { DIR_FILE: dir })).toEqual({
      value: null,
      error: "read-error",
    });
  });

  test("sentinel string input reads through parseSecretInput", () => {
    const path = writeSecret("key5", "sentinel-secret\n", 0o600);
    const raw = `${FILE_REF_SENTINEL}KEY5_FILE\u0000`;
    expect(readSecret(raw, { KEY5_FILE: path })).toEqual({ value: "sentinel-secret" });
  });
});

describe("isSecretSet", () => {
  test("non-empty resolved values count as set", () => {
    expect(isSecretSet("abc")).toBe(true);
    expect(isSecretSet({ kind: "env", envVar: "TOKEN" }, { TOKEN: "v" })).toBe(true);
  });

  test("empty, missing, and placeholder values do not count", () => {
    expect(isSecretSet("")).toBe(false);
    expect(isSecretSet({ kind: "env", envVar: "NOPE" }, {})).toBe(false);
    expect(isSecretSet("bedrock-api-key-REPLACE_ME")).toBe(false);
    expect(isSecretSet("change-me-to-a-strong-random-string")).toBe(false);
  });

  test("file refs follow the same rule at call time", () => {
    const path = writeSecret("key6", "file-secret\n", 0o600);
    expect(isSecretSet({ kind: "file", envVar: "KEY6_FILE" }, { KEY6_FILE: path })).toBe(true);
    const loosePath = writeSecret("key7", "loose\n", 0o644);
    expect(isSecretSet({ kind: "file", envVar: "KEY7_FILE" }, { KEY7_FILE: loosePath })).toBe(
      false,
    );
  });
});

describe("resolveSecret", () => {
  test("returns the resolved value and empty string on failure", () => {
    expect(resolveSecret("abc")).toBe("abc");
    expect(resolveSecret({ kind: "env", envVar: "TOKEN" }, { TOKEN: "v" })).toBe("v");
    expect(resolveSecret({ kind: "env", envVar: "RESOLVE_MISSING_1" }, {})).toBe("");
    const path = writeSecret("key8", "resolved-file-secret\n", 0o600);
    expect(resolveSecret({ kind: "file", envVar: "KEY8_FILE" }, { KEY8_FILE: path })).toBe(
      "resolved-file-secret",
    );
  });

  test("warns secret_read_failed once per (envVar, error)", () => {
    const lines = captureWarn(() => {
      expect(resolveSecret({ kind: "env", envVar: "WARN_ONCE_VAR" }, {})).toBe("");
      expect(resolveSecret({ kind: "env", envVar: "WARN_ONCE_VAR" }, {})).toBe("");
      // A different error for the same var warns again.
      const loosePath = writeSecret("key9", "loose\n", 0o644);
      expect(
        resolveSecret({ kind: "file", envVar: "WARN_ONCE_VAR" }, { WARN_ONCE_VAR: loosePath }),
      ).toBe("");
      expect(
        resolveSecret({ kind: "file", envVar: "WARN_ONCE_VAR" }, { WARN_ONCE_VAR: loosePath }),
      ).toBe("");
    });
    const failures = lines
      .filter((l) => l.includes("secret_read_failed"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(failures).toHaveLength(2);
    expect(failures[0]?.msg).toBe("secret_read_failed");
    expect(failures[0]?.envVar).toBe("WARN_ONCE_VAR");
    expect(failures[0]?.error).toBe("missing-env");
    expect(failures[1]?.error).toBe("bad-mode");
    // The warning must never carry a secret value or file path.
    expect(lines.join("\n")).not.toContain("loose");
  });
});

describe("literal-path file refs (keyFile/credentialFile)", () => {
  test("readSecret reads a literal-path file ref with the same owner-only + strip rule", () => {
    const path = writeSecret("path-key1", "literal-path-secret\r\n", 0o600);
    expect(readSecret({ kind: "file", path }, {})).toEqual({ value: "literal-path-secret" });
    const readOnly = writeSecret("path-key2", "read-only-path-secret\n", 0o400);
    expect(readSecret({ kind: "file", path: readOnly }, {})).toEqual({
      value: "read-only-path-secret",
    });
    const loose = writeSecret("path-key3", "loose\n", 0o644);
    expect(readSecret({ kind: "file", path: loose }, {})).toEqual({
      value: null,
      error: "bad-mode",
    });
    expect(readSecret({ kind: "file", path: join(dir, "nope-path") }, {})).toEqual({
      value: null,
      error: "missing-file",
    });
  });

  test("secretEnvRef returns undefined for a literal-path file ref", () => {
    expect(secretEnvRef({ kind: "file", path: "/tmp/key" })).toBeUndefined();
  });

  test("isSecretSet follows the call-time file rule for literal-path refs", () => {
    const path = writeSecret("path-key4", "set-secret\n", 0o600);
    expect(isSecretSet({ kind: "file", path }, {})).toBe(true);
    const loose = writeSecret("path-key5", "loose\n", 0o644);
    expect(isSecretSet({ kind: "file", path: loose }, {})).toBe(false);
  });

  test("resolveSecret warns without leaking the literal file path", () => {
    const path = join(dir, "warn-path-missing");
    const lines = captureWarn(() => {
      expect(resolveSecret({ kind: "file", path }, {})).toBe("");
      expect(resolveSecret({ kind: "file", path }, {})).toBe("");
    });
    const failures = lines
      .filter((l) => l.includes("secret_read_failed"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.msg).toBe("secret_read_failed");
    expect(failures[0]?.error).toBe("missing-file");
    expect(lines.join("\n")).not.toContain(path);
  });
});
