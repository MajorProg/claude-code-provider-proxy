/**
 * .env read/write + auth-token tests — hermetic (real temp files, no network).
 *
 * setEnvValue must preserve comments/order/other keys and only rewrite the one
 * requested key (or append it). getEnvValue is last-occurrence-wins.
 * generateAuthToken must produce a 256-bit ccpp_ token.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateAuthToken,
  getEnvValue,
  INBOUND_KEY_PLACEHOLDER,
  isInboundKeyUnset,
  readEnvFile,
  setEnvValue,
} from "../src/cli/env.ts";

let dir: string;
let envPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ccpp-env-"));
  envPath = join(dir, ".env");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("generateAuthToken", () => {
  test("produces a ccpp_-prefixed base64url token with 256 bits of entropy", () => {
    const t = generateAuthToken();
    expect(t.startsWith("ccpp_")).toBe(true);
    const body = t.slice("ccpp_".length);
    // 32 bytes base64url (no padding) = 43 chars, url-safe alphabet only.
    expect(body).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Overwhelmingly unique.
    expect(generateAuthToken()).not.toBe(t);
  });
});

describe("isInboundKeyUnset", () => {
  test("treats undefined, empty, whitespace, and the placeholder as unset", () => {
    expect(isInboundKeyUnset(undefined)).toBe(true);
    expect(isInboundKeyUnset("")).toBe(true);
    expect(isInboundKeyUnset("   ")).toBe(true);
    expect(isInboundKeyUnset(INBOUND_KEY_PLACEHOLDER)).toBe(true);
  });
  test("treats a real value as set", () => {
    expect(isInboundKeyUnset("ccpp_realtoken")).toBe(false);
  });
});

describe("getEnvValue / setEnvValue", () => {
  test("getEnvValue returns undefined for a missing file or absent key", () => {
    expect(getEnvValue(envPath, "PROXY_INBOUND_KEY")).toBeUndefined();
    writeFileSync(envPath, "OTHER=1\n");
    expect(getEnvValue(envPath, "PROXY_INBOUND_KEY")).toBeUndefined();
  });

  test("setEnvValue appends a new key to a fresh file", () => {
    setEnvValue(envPath, "PROXY_INBOUND_KEY", "ccpp_abc");
    expect(getEnvValue(envPath, "PROXY_INBOUND_KEY")).toBe("ccpp_abc");
    expect(readFileSync(envPath, "utf8").endsWith("\n")).toBe(true);
  });

  test("setEnvValue rewrites an existing key in place, preserving comments and other keys", () => {
    writeFileSync(
      envPath,
      "# header comment\nPORT=8787\nPROXY_INBOUND_KEY=old\n# trailing comment\nBIND_IP=192.168.1.5\n",
    );
    setEnvValue(envPath, "PROXY_INBOUND_KEY", "new");
    const text = readFileSync(envPath, "utf8");
    expect(getEnvValue(envPath, "PROXY_INBOUND_KEY")).toBe("new");
    // Comments and unrelated keys survive, order preserved.
    expect(text).toContain("# header comment");
    expect(text).toContain("# trailing comment");
    expect(getEnvValue(envPath, "PORT")).toBe("8787");
    expect(getEnvValue(envPath, "BIND_IP")).toBe("192.168.1.5");
    // Old value gone (not duplicated).
    expect(text.match(/PROXY_INBOUND_KEY=/g)?.length).toBe(1);
  });

  test("getEnvValue is last-occurrence-wins for duplicate keys", () => {
    writeFileSync(envPath, "K=first\nK=second\n");
    expect(getEnvValue(envPath, "K")).toBe("second");
  });

  test("setEnvValue writes the file with owner-only (0o600) permissions", () => {
    setEnvValue(envPath, "PROXY_INBOUND_KEY", "ccpp_secret");
    const { statSync } = require("node:fs");
    const mode = statSync(envPath).mode & 0o777;
    // On POSIX this is exactly 0o600; skip the strict check on platforms that
    // don't honor mode bits.
    if (process.platform !== "win32") {
      expect(mode).toBe(0o600);
    }
  });
});

describe("dotenv-compatible parsing", () => {
  test("handles export prefixes, spacing, quotes, escapes, and inline comments", () => {
    writeFileSync(
      envPath,
      [
        "# full-line comment",
        "export EXPORTED=value",
        "SPACED = spaced value # inline comment",
        'DOUBLE="hello world"',
        'DOUBLE_ESC="line1\\nline2\\r\\t\\"q\\" \\\\"',
        'UNKNOWN_ESC="keep\\q"',
        "SINGLE='a # b'",
        "SINGLE_UNCLOSED='abc",
        "URL=https://example.com/path#frag",
        "COMMENTED=foo # trailing",
        "HASH_ONLY=#comment",
        "NO_SPACE_HASH=abc#def",
        "EMPTY=",
        'QUOTED_WITH_COMMENT="keep # this" # drop this',
        "INVALID LINE=ignored",
        "9BAD=ignored",
        "",
      ].join("\n"),
    );
    expect(getEnvValue(envPath, "EXPORTED")).toBe("value");
    expect(getEnvValue(envPath, "SPACED")).toBe("spaced value");
    expect(getEnvValue(envPath, "DOUBLE")).toBe("hello world");
    expect(getEnvValue(envPath, "DOUBLE_ESC")).toBe('line1\nline2\r\t"q" \\');
    expect(getEnvValue(envPath, "UNKNOWN_ESC")).toBe("keep\\q");
    expect(getEnvValue(envPath, "SINGLE")).toBe("a # b");
    expect(getEnvValue(envPath, "SINGLE_UNCLOSED")).toBe("'abc");
    expect(getEnvValue(envPath, "URL")).toBe("https://example.com/path#frag");
    expect(getEnvValue(envPath, "COMMENTED")).toBe("foo");
    expect(getEnvValue(envPath, "HASH_ONLY")).toBe("");
    expect(getEnvValue(envPath, "NO_SPACE_HASH")).toBe("abc#def");
    expect(getEnvValue(envPath, "EMPTY")).toBe("");
    expect(getEnvValue(envPath, "QUOTED_WITH_COMMENT")).toBe("keep # this");

    const env = readEnvFile(envPath);
    expect(env.EXPORTED).toBe("value");
    expect(env.URL).toBe("https://example.com/path#frag");
    expect("INVALID LINE" in env).toBe(false);
    expect("9BAD" in env).toBe(false);
  });

  test("unclosed quotes and trailing backslashes do not crash", () => {
    writeFileSync(envPath, 'A="unterminated\nB=single\'\nC="trail\\\\"\n');
    expect(getEnvValue(envPath, "A")).toBe('"unterminated');
    expect(getEnvValue(envPath, "B")).toBe("single'");
    // Trailing backslash inside the closing quote is preserved.
    expect(getEnvValue(envPath, "C")).toBe("trail\\");
  });
});

describe("setEnvValue quoting / validation", () => {
  test("quotes values with spaces, #, quotes, or backslashes and round-trips them", () => {
    const values = [
      "two words",
      "has # hash",
      'say "hi"',
      "it's",
      "back\\slash",
      "  padded  ",
      "plain-url=https://a.b/c:d_e-f",
      "",
    ];
    for (const value of values) {
      setEnvValue(envPath, "K", value);
      expect(getEnvValue(envPath, "K")).toBe(value);
      const line = readFileSync(envPath, "utf8").trim();
      if (value === "" || /^[^\s#"'\\]+$/.test(value)) {
        expect(line).toBe(`K=${value}`);
      } else {
        expect(line.startsWith('K="')).toBe(true);
      }
    }
  });

  test("rewrites a matching export line preserving the export prefix", () => {
    writeFileSync(envPath, "export K=old\nOTHER=1\n");
    setEnvValue(envPath, "K", "new value");
    const text = readFileSync(envPath, "utf8");
    expect(text).toBe('export K="new value"\nOTHER=1\n');
    expect(getEnvValue(envPath, "K")).toBe("new value");
  });

  test("rejects values containing newlines", () => {
    expect(() => setEnvValue(envPath, "K", "line1\nline2")).toThrow(/newlines/);
    expect(() => setEnvValue(envPath, "K", "line1\rline2")).toThrow(/newlines/);
    expect(existsSync(envPath)).toBe(false);
  });

  test("does not treat a commented-out assignment as the key to rewrite", () => {
    writeFileSync(envPath, "# K=commented\nOTHER=1\n");
    setEnvValue(envPath, "K", "new");
    const text = readFileSync(envPath, "utf8");
    expect(text).toContain("# K=commented");
    expect(getEnvValue(envPath, "K")).toBe("new");
  });
});
