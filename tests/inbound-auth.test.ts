import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authenticateInbound,
  extractInboundCredential,
  INBOUND_KEY_PLACEHOLDER,
  isPlaceholderInboundKey,
} from "../src/auth/inbound.ts";
import type { InboundKeyEntry } from "../src/config.ts";
import { UnauthorizedError } from "../src/errors.ts";

function entry(label: string, value: string): InboundKeyEntry {
  return { label, secret: { kind: "literal", value } };
}

const KEY_ONE = entry("one", "secret-one");
const KEY_TWO = entry("two", "secret-two");
const KEYS: InboundKeyEntry[] = [KEY_ONE, KEY_TWO];

function h(init: Record<string, string>) {
  return new Request("http://localhost/", { headers: init }).headers;
}

describe("INBOUND_KEY_PLACEHOLDER / isPlaceholderInboundKey", () => {
  test("matches the shipped placeholder exactly (ignoring outer whitespace)", () => {
    expect(INBOUND_KEY_PLACEHOLDER).toBe("change-me-to-a-strong-random-string");
    expect(isPlaceholderInboundKey(INBOUND_KEY_PLACEHOLDER)).toBe(true);
    expect(isPlaceholderInboundKey(` ${INBOUND_KEY_PLACEHOLDER} `)).toBe(true);
    expect(isPlaceholderInboundKey("ccpp_real")).toBe(false);
    expect(isPlaceholderInboundKey("")).toBe(false);
    expect(isPlaceholderInboundKey(undefined)).toBe(false);
  });
});

describe("extractInboundCredential", () => {
  test("reads Bearer token from Authorization", () => {
    expect(extractInboundCredential(h({ authorization: "Bearer abc123" }))).toBe("abc123");
  });
  test("Bearer is case-insensitive and trims", () => {
    expect(extractInboundCredential(h({ authorization: "bearer   xyz  " }))).toBe("xyz");
  });
  test("reads x-api-key", () => {
    expect(extractInboundCredential(h({ "x-api-key": "keyval" }))).toBe("keyval");
  });
  test("prefers Authorization Bearer over x-api-key", () => {
    expect(
      extractInboundCredential(h({ authorization: "Bearer fromauth", "x-api-key": "fromkey" })),
    ).toBe("fromauth");
  });
  test("returns null when nothing present", () => {
    expect(extractInboundCredential(h({}))).toBeNull();
  });
  test("returns null for non-Bearer Authorization with no x-api-key", () => {
    expect(extractInboundCredential(h({ authorization: "Basic abc" }))).toBeNull();
  });
});

describe("authenticateInbound", () => {
  test("accepts a matching Bearer key and returns the matched entry", () => {
    expect(authenticateInbound(h({ authorization: "Bearer secret-one" }), KEYS)).toBe(KEY_ONE);
    expect(authenticateInbound(h({ authorization: "Bearer secret-two" }), KEYS)).toBe(KEY_TWO);
  });
  test("accepts a matching x-api-key", () => {
    expect(authenticateInbound(h({ "x-api-key": "secret-two" }), KEYS)).toBe(KEY_TWO);
  });
  test("rejects a wrong key", () => {
    expect(() => authenticateInbound(h({ authorization: "Bearer nope" }), KEYS)).toThrow(
      UnauthorizedError,
    );
  });
  test("rejects when no credential presented", () => {
    expect(() => authenticateInbound(h({}), KEYS)).toThrow(UnauthorizedError);
  });
  test("rejects a prefix of a valid key (constant-time full compare)", () => {
    expect(() => authenticateInbound(h({ authorization: "Bearer secret-on" }), KEYS)).toThrow(
      UnauthorizedError,
    );
  });
});

describe("authenticateInbound with secret refs resolved at request time", () => {
  let dir: string;
  const ENV_VAR = "CCPP_INBOUND_AUTH_TEST_KEY";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccpp-inbound-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env[ENV_VAR];
  });

  test("reads a keyFile on every call; rotation rejects old and accepts new", () => {
    const path = join(dir, "swarm.key");
    writeFileSync(path, "old-key\n");
    chmodSync(path, 0o600);
    const fileEntry: InboundKeyEntry = {
      label: "swarm",
      secret: { kind: "file", path },
      contextWindowTokens: 400_000,
      maxOutputTokens: 8192,
      defaultEffort: "high",
    };
    const keys = [fileEntry];
    expect(authenticateInbound(h({ authorization: "Bearer old-key" }), keys)).toBe(fileEntry);
    writeFileSync(path, "new-key\n");
    chmodSync(path, 0o600);
    expect(() => authenticateInbound(h({ authorization: "Bearer old-key" }), keys)).toThrow(
      UnauthorizedError,
    );
    expect(authenticateInbound(h({ "x-api-key": "new-key" }), keys)).toBe(fileEntry);
  });

  test("missing or loose-permission key files count as no-match (401)", () => {
    const path = join(dir, "loose.key");
    writeFileSync(path, "secret\n");
    chmodSync(path, 0o644);
    const loose = [{ label: "loose", secret: { kind: "file", path } as const }];
    expect(() => authenticateInbound(h({ authorization: "Bearer secret" }), loose)).toThrow(
      UnauthorizedError,
    );
    const missing = [
      { label: "missing", secret: { kind: "file", path: join(dir, "absent.key") } as const },
    ];
    expect(() => authenticateInbound(h({ authorization: "Bearer secret" }), missing)).toThrow(
      UnauthorizedError,
    );
  });

  test("env-ref key resolves from the environment at call time", () => {
    process.env[ENV_VAR] = "env-key";
    const envEntry: InboundKeyEntry = {
      label: "env",
      secret: { kind: "env", envVar: ENV_VAR },
    };
    const keys = [envEntry];
    expect(authenticateInbound(h({ authorization: "Bearer env-key" }), keys)).toBe(envEntry);
    process.env[ENV_VAR] = "rotated-key";
    expect(() => authenticateInbound(h({ authorization: "Bearer env-key" }), keys)).toThrow(
      UnauthorizedError,
    );
    expect(authenticateInbound(h({ authorization: "Bearer rotated-key" }), keys)).toBe(envEntry);
    delete process.env[ENV_VAR];
    expect(() => authenticateInbound(h({ authorization: "Bearer rotated-key" }), keys)).toThrow(
      UnauthorizedError,
    );
  });

  test("returns the matched entry with its limits/defaultEffort intact", () => {
    const tagged: InboundKeyEntry = {
      label: "tagged",
      secret: { kind: "literal", value: "secret-x" },
      contextWindowTokens: 1000,
      maxOutputTokens: 200,
      defaultEffort: "max",
    };
    expect(authenticateInbound(h({ authorization: "Bearer secret-x" }), [tagged])).toBe(tagged);
  });
});

describe("authenticateInbound fail-closed placeholder / stale-ephemeral values", () => {
  const ENV_VAR = "CCPP_INBOUND_AUTH_BAD_KEY";
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccpp-inbound-bad-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env[ENV_VAR];
  });

  test("literal placeholder and stale ephemeral entries never authenticate", () => {
    for (const bad of [INBOUND_KEY_PLACEHOLDER, "ccpp-ephemeral-deadbeef"]) {
      const keys: InboundKeyEntry[] = [{ label: "bad", secret: { kind: "literal", value: bad } }];
      expect(() => authenticateInbound(h({ authorization: `Bearer ${bad}` }), keys)).toThrow(
        UnauthorizedError,
      );
    }
    // A normal literal key still authenticates.
    const okEntry = entry("ok", "ok-key");
    expect(authenticateInbound(h({ authorization: "Bearer ok-key" }), [okEntry])).toBe(okEntry);
  });

  test("env ref resolving to placeholder or stale ephemeral is rejected", () => {
    const envEntry: InboundKeyEntry = { label: "env", secret: { kind: "env", envVar: ENV_VAR } };
    const keys = [envEntry];
    process.env[ENV_VAR] = INBOUND_KEY_PLACEHOLDER;
    expect(() =>
      authenticateInbound(h({ authorization: `Bearer ${INBOUND_KEY_PLACEHOLDER}` }), keys),
    ).toThrow(UnauthorizedError);
    process.env[ENV_VAR] = "ccpp-ephemeral-deadbeef";
    expect(() =>
      authenticateInbound(h({ authorization: "Bearer ccpp-ephemeral-deadbeef" }), keys),
    ).toThrow(UnauthorizedError);
    process.env[ENV_VAR] = "real-env-key";
    expect(authenticateInbound(h({ authorization: "Bearer real-env-key" }), keys)).toBe(envEntry);
  });

  test("file ref containing placeholder/ephemeral is rejected, including after rotation", () => {
    const path = join(dir, "rotating.key");
    writeFileSync(path, "real-file-key\n");
    chmodSync(path, 0o600);
    const fileEntry: InboundKeyEntry = { label: "file", secret: { kind: "file", path } };
    const keys = [fileEntry];
    expect(authenticateInbound(h({ authorization: "Bearer real-file-key" }), keys)).toBe(fileEntry);
    // Rotated to the shipped placeholder -> rejected.
    writeFileSync(path, `${INBOUND_KEY_PLACEHOLDER}\n`);
    chmodSync(path, 0o600);
    expect(() =>
      authenticateInbound(h({ authorization: `Bearer ${INBOUND_KEY_PLACEHOLDER}` }), keys),
    ).toThrow(UnauthorizedError);
    // Rotated to a stale ephemeral-looking value -> rejected.
    writeFileSync(path, "ccpp-ephemeral-deadbeef\n");
    chmodSync(path, 0o600);
    expect(() =>
      authenticateInbound(h({ authorization: "Bearer ccpp-ephemeral-deadbeef" }), keys),
    ).toThrow(UnauthorizedError);
    // Rotated to a new real key -> accepted.
    writeFileSync(path, "rotated-real-key\n");
    chmodSync(path, 0o600);
    expect(authenticateInbound(h({ authorization: "Bearer rotated-real-key" }), keys)).toBe(
      fileEntry,
    );
  });
});
