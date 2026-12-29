/**
 * Tests for src/tls.ts — startup TLS material loading (swarm requirements §1.5).
 * Certificates are generated at test runtime by tests/helpers/tls-fixture.ts;
 * no private-key fixture files live in the repo.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "../src/errors.ts";
import { loadTlsMaterial } from "../src/tls.ts";
import { createTlsFixture, type TlsFixture } from "./helpers/tls-fixture.ts";

describe("loadTlsMaterial", () => {
  let fx: TlsFixture;

  beforeEach(() => {
    fx = createTlsFixture();
  });
  afterEach(() => {
    fx.cleanup();
  });

  test("reads cert and key contents from disk; fixture key is owner-only", () => {
    const material = loadTlsMaterial({ certFile: fx.certFile, keyFile: fx.keyFile });
    expect(material.cert).toBe(readFileSync(fx.certFile, "utf8"));
    // The key goes through the secrets rule, which strips trailing CR/LF.
    expect(material.key).toBe(readFileSync(fx.keyFile, "utf8").replace(/[\r\n]+$/, ""));
    expect(material.cert).toContain("BEGIN CERTIFICATE");
    expect(material.key).toContain("PRIVATE KEY");
    expect(statSync(fx.keyFile).mode & 0o777).toBe(0o600);
  });

  test("accepts a group/world-readable certificate alongside an owner-only key", () => {
    chmodSync(fx.certFile, 0o644);
    const material = loadTlsMaterial({ certFile: fx.certFile, keyFile: fx.keyFile });
    expect(material.cert).toContain("BEGIN CERTIFICATE");
  });

  test("rejects a key with group/other permission bits via the secrets rule", () => {
    chmodSync(fx.keyFile, 0o640);
    expect(() => loadTlsMaterial({ certFile: fx.certFile, keyFile: fx.keyFile })).toThrow(
      ConfigError,
    );
    expect(() => loadTlsMaterial({ certFile: fx.certFile, keyFile: fx.keyFile })).toThrow(
      /keyFile.*owner-only/,
    );
  });

  test("missing certFile throws an actionable ConfigError", () => {
    const missing = join(fx.dir, "absent-cert.pem");
    expect(() => loadTlsMaterial({ certFile: missing, keyFile: fx.keyFile })).toThrow(ConfigError);
    expect(() => loadTlsMaterial({ certFile: missing, keyFile: fx.keyFile })).toThrow(
      /certFile.*not found/,
    );
  });

  test("missing keyFile throws an actionable ConfigError", () => {
    const missing = join(fx.dir, "absent-key.pem");
    expect(() => loadTlsMaterial({ certFile: fx.certFile, keyFile: missing })).toThrow(ConfigError);
    expect(() => loadTlsMaterial({ certFile: fx.certFile, keyFile: missing })).toThrow(
      /keyFile.*not found/,
    );
  });

  test("unreadable certFile (a directory) throws an actionable ConfigError", () => {
    const dirPath = join(fx.dir, "cert-dir");
    mkdirSync(dirPath);
    expect(() => loadTlsMaterial({ certFile: dirPath, keyFile: fx.keyFile })).toThrow(ConfigError);
    expect(() => loadTlsMaterial({ certFile: dirPath, keyFile: fx.keyFile })).toThrow(
      /certFile.*not readable/,
    );
  });

  test("unreadable keyFile (owner-only directory) throws an actionable ConfigError", () => {
    const dirPath = join(fx.dir, "key-dir");
    mkdirSync(dirPath, { mode: 0o700 });
    chmodSync(dirPath, 0o700);
    expect(() => loadTlsMaterial({ certFile: fx.certFile, keyFile: dirPath })).toThrow(ConfigError);
    expect(() => loadTlsMaterial({ certFile: fx.certFile, keyFile: dirPath })).toThrow(
      /keyFile.*not readable/,
    );
  });

  test("a symlink loop is reported as unreadable (not missing) for both files", () => {
    const loop = join(fx.dir, "loop.pem");
    symlinkSync(loop, loop);
    expect(() => loadTlsMaterial({ certFile: loop, keyFile: fx.keyFile })).toThrow(
      /certFile.*not readable/,
    );
    expect(() => loadTlsMaterial({ certFile: fx.certFile, keyFile: loop })).toThrow(
      /keyFile.*not readable/,
    );
  });
});
