/**
 * CLI admin client + key-file resolution (Task 2.3).
 *
 * Covers the `.env` helpers for the split listeners (ADMIN_PORT, ADMIN_KEY_FILE,
 * CCPP_ADMIN_URL, CCPP_TLS_CA_FILE, PROXY_INBOUND_KEY_FILE), the generated
 * key files under secrets/ (0600), the ping watcher's admin auth/TLS wiring,
 * and the real fetch `tls: { ca }` path against an ephemeral self-signed server.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BootstrapPaths,
  bootstrapPaths,
  ensureAdminKey,
  ensureAuthToken,
  ensureConfigFiles,
} from "../src/cli/bootstrap.ts";
import {
  getEnvValue,
  resolveAdminEndpoint,
  resolveAdminKey,
  resolveInboundKey,
} from "../src/cli/env.ts";
import { type CliEnv, cmdDoctor, cmdStatus, main, realCliEnv } from "../src/cli/index.ts";
import { createTlsFixture } from "./helpers/tls-fixture.ts";

let dir: string;
let envPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ccpp-cli-admin-"));
  envPath = join(dir, ".env");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write a key file owned by the current user with the given mode. */
function writeKey(path: string, value: string, mode = 0o600): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${value}\n`);
  chmodSync(path, mode);
}

describe("resolveInboundKey (.env)", () => {
  test("prefers PROXY_INBOUND_KEY_FILE and reads it at call time", () => {
    writeKey(join(dir, "secrets", "proxy_inbound_key"), "key-one");
    writeFileSync(
      envPath,
      "PROXY_INBOUND_KEY_FILE=secrets/proxy_inbound_key\nPROXY_INBOUND_KEY=legacy-inline\n",
    );
    const first = resolveInboundKey(envPath);
    expect(first).toEqual({ ok: true, value: "key-one", source: "file" });
    // Rotated file content is picked up without editing .env.
    writeKey(join(dir, "secrets", "proxy_inbound_key"), "key-rotated");
    expect(resolveInboundKey(envPath)).toEqual({
      ok: true,
      value: "key-rotated",
      source: "file",
    });
  });

  test("falls back to the legacy inline PROXY_INBOUND_KEY (source env)", () => {
    writeFileSync(envPath, "PROXY_INBOUND_KEY=legacy-token\n");
    expect(resolveInboundKey(envPath)).toEqual({
      ok: true,
      value: "legacy-token",
      source: "env",
    });
  });

  test("rejects placeholder, missing, missing-file, and loose-mode keys", () => {
    expect(resolveInboundKey(join(dir, "absent.env")).ok).toBe(false);
    writeFileSync(envPath, "PROXY_INBOUND_KEY=change-me-to-a-strong-random-string\n");
    const placeholder = resolveInboundKey(envPath);
    expect(placeholder.ok).toBe(false);
    if (!placeholder.ok) expect(placeholder.reason).toContain("placeholder");

    writeFileSync(envPath, "PROXY_INBOUND_KEY_FILE=secrets/missing\n");
    const missing = resolveInboundKey(envPath);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("PROXY_INBOUND_KEY_FILE");

    writeKey(join(dir, "secrets", "loose"), "loose-secret", 0o644);
    writeFileSync(envPath, "PROXY_INBOUND_KEY_FILE=secrets/loose\n");
    const loose = resolveInboundKey(envPath);
    expect(loose.ok).toBe(false);
    if (!loose.ok) expect(loose.reason).toContain("PROXY_INBOUND_KEY_FILE");

    // Empty / placeholder file content.
    writeKey(join(dir, "secrets", "empty"), "");
    writeFileSync(envPath, "PROXY_INBOUND_KEY_FILE=secrets/empty\n");
    const empty = resolveInboundKey(envPath);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.reason).toContain("empty or placeholder");
    writeKey(join(dir, "secrets", "placeholder"), "change-me-to-a-strong-random-string");
    writeFileSync(envPath, "PROXY_INBOUND_KEY_FILE=secrets/placeholder\n");
    expect(resolveInboundKey(envPath).ok).toBe(false);

    // A directory that passes the mode check but cannot be read as a file.
    const dirKey = join(dir, "secrets", "dirkey");
    mkdirSync(dirKey, { recursive: true });
    chmodSync(dirKey, 0o700);
    writeFileSync(envPath, "PROXY_INBOUND_KEY_FILE=secrets/dirkey\n");
    const unreadable = resolveInboundKey(envPath);
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) expect(unreadable.reason).toContain("could not be read");
  });
});

describe("resolveAdminKey (.env)", () => {
  test("reads ADMIN_KEY_FILE at call time and rotates", () => {
    const keyPath = join(dir, "secrets", "admin_key");
    writeKey(keyPath, "admin-one");
    writeFileSync(envPath, "ADMIN_KEY_FILE=secrets/admin_key\n");
    expect(resolveAdminKey(envPath)).toEqual({ ok: true, value: "admin-one", source: "file" });
    writeKey(keyPath, "admin-two");
    expect(resolveAdminKey(envPath)).toEqual({ ok: true, value: "admin-two", source: "file" });
  });

  test("returns an actionable reason when unset or unreadable", () => {
    const unset = resolveAdminKey(envPath);
    expect(unset.ok).toBe(false);
    if (!unset.ok) expect(unset.reason).toContain("ADMIN_KEY_FILE");

    writeFileSync(envPath, "ADMIN_KEY_FILE=secrets/nope\n");
    const missing = resolveAdminKey(envPath);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("ADMIN_KEY_FILE");

    writeKey(join(dir, "secrets", "loose_admin"), "x", 0o644);
    writeFileSync(envPath, "ADMIN_KEY_FILE=secrets/loose_admin\n");
    const loose = resolveAdminKey(envPath);
    expect(loose.ok).toBe(false);
    if (!loose.ok) expect(loose.reason).toContain("ADMIN_KEY_FILE");
  });
});

describe("resolveAdminEndpoint (.env)", () => {
  test("defaults to http://127.0.0.1:8788 and honors ADMIN_PORT", () => {
    writeFileSync(envPath, "");
    expect(resolveAdminEndpoint(envPath)).toEqual({ ok: true, baseUrl: "http://127.0.0.1:8788" });
    writeFileSync(envPath, "ADMIN_PORT=9099\n");
    expect(resolveAdminEndpoint(envPath)).toEqual({ ok: true, baseUrl: "http://127.0.0.1:9099" });
  });

  test("rejects a non-numeric or out-of-range ADMIN_PORT", () => {
    for (const bad of ["abc", "0", "70000"]) {
      writeFileSync(envPath, `ADMIN_PORT=${bad}\n`);
      const res = resolveAdminEndpoint(envPath);
      expect(res.ok, bad).toBe(false);
      if (!res.ok) expect(res.reason).toContain("ADMIN_PORT");
    }
  });

  test("CCPP_TLS_CA_FILE switches to https and loads the CA bundle", () => {
    writeFileSync(join(dir, "ca.pem"), "-----BEGIN CERTIFICATE-----\nCA\n");
    writeFileSync(envPath, "CCPP_TLS_CA_FILE=ca.pem\n");
    expect(resolveAdminEndpoint(envPath)).toEqual({
      ok: true,
      baseUrl: "https://127.0.0.1:8788",
      ca: "-----BEGIN CERTIFICATE-----\nCA\n",
      caFile: join(dir, "ca.pem"),
    });

    writeFileSync(envPath, "CCPP_TLS_CA_FILE=missing-ca.pem\n");
    const missing = resolveAdminEndpoint(envPath);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("CCPP_TLS_CA_FILE");
  });

  test("CCPP_ADMIN_URL overrides host/port and requires https off-loopback", () => {
    writeFileSync(envPath, "CCPP_ADMIN_URL=https://nas.example:8788/\n");
    expect(resolveAdminEndpoint(envPath)).toEqual({
      ok: true,
      baseUrl: "https://nas.example:8788",
    });

    writeFileSync(envPath, "CCPP_ADMIN_URL=http://127.0.0.1:8788\n");
    expect(resolveAdminEndpoint(envPath).ok).toBe(true);
    writeFileSync(envPath, "CCPP_ADMIN_URL=http://localhost:8788\n");
    expect(resolveAdminEndpoint(envPath).ok).toBe(true);

    writeFileSync(envPath, "CCPP_ADMIN_URL=http://192.168.1.90:8788\n");
    const remoteHttp = resolveAdminEndpoint(envPath);
    expect(remoteHttp.ok).toBe(false);
    if (!remoteHttp.ok) expect(remoteHttp.reason).toContain("CCPP_ADMIN_URL");

    writeFileSync(envPath, "CCPP_ADMIN_URL=not a url\n");
    const invalid = resolveAdminEndpoint(envPath);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).toContain("CCPP_ADMIN_URL");

    writeFileSync(envPath, "CCPP_ADMIN_URL=ftp://nas.example:8788\n");
    const ftp = resolveAdminEndpoint(envPath);
    expect(ftp.ok).toBe(false);
    if (!ftp.ok) expect(ftp.reason).toContain("CCPP_ADMIN_URL");
  });
});

/** Trap `die()`'s process.exit and capture stderr. */
function trapExit(fn: () => unknown): { code: number | undefined; stderr: string } {
  let code: number | undefined;
  const errs: string[] = [];
  const origExit = process.exit;
  const origErr = process.stderr.write.bind(process.stderr);
  process.exit = ((c?: number) => {
    code = c ?? 1;
    throw new Error("EXIT");
  }) as unknown as typeof process.exit;
  process.stderr.write = ((chunk: unknown) => {
    errs.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
  } catch {
    // die() throws after setting the trapped exit code
  } finally {
    process.exit = origExit;
    process.stderr.write = origErr;
  }
  return { code, stderr: errs.join("") };
}

describe("bootstrap key files under secrets/", () => {
  let paths: BootstrapPaths;
  beforeEach(() => {
    paths = bootstrapPaths(dir);
    writeFileSync(
      paths.envExample,
      "PROXY_INBOUND_KEY=change-me-to-a-strong-random-string\nANTHROPIC_MODEL=x\n",
    );
    writeFileSync(paths.configExample, "{}\n");
  });

  test("ensureAuthToken writes secrets/proxy_inbound_key (0600) and PROXY_INBOUND_KEY_FILE", () => {
    ensureConfigFiles(paths);
    const token = ensureAuthToken(paths, false);
    expect(token.startsWith("ccpp_")).toBe(true);
    expect(getEnvValue(paths.env, "PROXY_INBOUND_KEY_FILE")).toBe("secrets/proxy_inbound_key");
    const keyFile = join(dir, "secrets", "proxy_inbound_key");
    expect(readFileSync(keyFile, "utf8").trim()).toBe(token);
    if (process.platform !== "win32") {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
    // Preserved on a second run without rotate.
    expect(ensureAuthToken(paths, false)).toBe(token);
  });

  test("ensureAuthToken migrates a legacy inline key into the file (same value)", () => {
    ensureConfigFiles(paths);
    writeFileSync(paths.env, "PROXY_INBOUND_KEY=ccpp_legacy_value\n");
    const token = ensureAuthToken(paths, false);
    expect(token).toBe("ccpp_legacy_value");
    expect(getEnvValue(paths.env, "PROXY_INBOUND_KEY_FILE")).toBe("secrets/proxy_inbound_key");
    expect(readFileSync(join(dir, "secrets", "proxy_inbound_key"), "utf8").trim()).toBe(
      "ccpp_legacy_value",
    );
    // Legacy refs stay in sync: the inline value is preserved.
    expect(getEnvValue(paths.env, "PROXY_INBOUND_KEY")).toBe("ccpp_legacy_value");
  });

  test("ensureAuthToken --rotate rewrites the file and keeps a legacy line in sync", () => {
    ensureConfigFiles(paths);
    writeFileSync(paths.env, "PROXY_INBOUND_KEY=ccpp_old\n");
    const rotated = ensureAuthToken(paths, true);
    expect(rotated).not.toBe("ccpp_old");
    expect(readFileSync(join(dir, "secrets", "proxy_inbound_key"), "utf8").trim()).toBe(rotated);
    expect(getEnvValue(paths.env, "PROXY_INBOUND_KEY")).toBe(rotated);
  });

  test("ensureAuthToken without a legacy line does not add one", () => {
    ensureConfigFiles(paths);
    writeFileSync(paths.env, "PORT=8787\n");
    ensureAuthToken(paths, false);
    expect(getEnvValue(paths.env, "PROXY_INBOUND_KEY")).toBeUndefined();
    expect(getEnvValue(paths.env, "PROXY_INBOUND_KEY_FILE")).toBe("secrets/proxy_inbound_key");
  });

  test("writeSecretFile tightens an existing loose secrets/ dir to 0700", () => {
    if (process.platform === "win32") return;
    ensureConfigFiles(paths);
    writeFileSync(paths.env, "");
    const secretsDir = join(dir, "secrets");
    mkdirSync(secretsDir, { recursive: true });
    chmodSync(secretsDir, 0o755);
    ensureAdminKey(paths);
    expect(statSync(secretsDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(secretsDir, "admin_key")).mode & 0o777).toBe(0o600);
  });

  test("ensureAdminKey generates secrets/admin_key (0600), then preserves it", () => {
    ensureConfigFiles(paths);
    writeFileSync(paths.env, "");
    const first = ensureAdminKey(paths);
    expect(first.startsWith("ccpp_")).toBe(true);
    expect(getEnvValue(paths.env, "ADMIN_KEY_FILE")).toBe("secrets/admin_key");
    const keyFile = join(dir, "secrets", "admin_key");
    expect(readFileSync(keyFile, "utf8").trim()).toBe(first);
    if (process.platform !== "win32") {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
    expect(ensureAdminKey(paths)).toBe(first);
  });
});

// --- ping watcher admin client wiring --------------------------------------

interface StubIo extends CliEnv {
  polls: Array<{ url: string; init: unknown }>;
  sleeps: number[];
}

function stubIo(
  over: Partial<CliEnv> & { polls?: StubIo["polls"]; sleeps?: StubIo["sleeps"] } = {},
): StubIo {
  const polls: StubIo["polls"] = over.polls ?? [];
  const sleeps: StubIo["sleeps"] = over.sleeps ?? [];
  const base: StubIo = {
    polls,
    sleeps,
    commandExists: () => false,
    runCapture: () => null,
    runInherit: () => 0,
    currentPlatform: () => "windows", // no sound player -> no audio side effects
    spawnDetached: () => 4242,
    kill: () => {},
    networkInterfaces: () => ({}),
    pollStatus: (url, _signal, init) => {
      polls.push({ url, init: init ?? null });
      return Promise.resolve({ servingAccount: null });
    },
    sleep: () => Promise.resolve(),
    pidAlive: () => false,
    processCommandLine: () => null,
    sleepSync: () => {},
  };
  return Object.assign(base, over);
}

describe("cmdPing admin client", () => {
  test("polls the admin URL with the admin key read from ADMIN_KEY_FILE", async () => {
    const keyFile = join(dir, "secrets", "admin_key");
    writeKey(keyFile, "admin-ping-key");
    writeFileSync(envPath, `ADMIN_PORT=9876\nADMIN_KEY_FILE=secrets/admin_key\n`);
    const io = stubIo();
    const controller = new AbortController();
    io.sleep = () => {
      controller.abort();
      return Promise.resolve();
    };
    const code = await main(["ping"], io, dir, controller.signal);
    expect(code).toBe(0);
    expect(io.polls.length).toBe(1);
    expect(io.polls[0]?.url).toBe("http://127.0.0.1:9876/status.json");
    expect(io.polls[0]?.init).toEqual({ headers: { authorization: "Bearer admin-ping-key" } });
  });

  test("passes the CA bundle so the poll uses https + tls.ca", async () => {
    writeKey(join(dir, "secrets", "admin_key"), "admin-ping-key");
    writeFileSync(join(dir, "ca.pem"), "CA-PEM");
    writeFileSync(
      envPath,
      "ADMIN_PORT=9876\nADMIN_KEY_FILE=secrets/admin_key\nCCPP_TLS_CA_FILE=ca.pem\n",
    );
    const io = stubIo();
    const controller = new AbortController();
    io.sleep = () => {
      controller.abort();
      return Promise.resolve();
    };
    await main(["ping"], io, dir, controller.signal);
    expect(io.polls[0]?.url).toBe("https://127.0.0.1:9876/status.json");
    expect(io.polls[0]?.init).toEqual({
      headers: { authorization: "Bearer admin-ping-key" },
      tls: { ca: "CA-PEM" },
    });
  });

  test("CCPP_ADMIN_URL overrides the polled base URL", async () => {
    writeKey(join(dir, "secrets", "admin_key"), "k");
    writeFileSync(
      envPath,
      "ADMIN_KEY_FILE=secrets/admin_key\nCCPP_ADMIN_URL=https://nas.example:8788\n",
    );
    const io = stubIo();
    const controller = new AbortController();
    io.sleep = () => {
      controller.abort();
      return Promise.resolve();
    };
    await main(["ping"], io, dir, controller.signal);
    expect(io.polls[0]?.url).toBe("https://nas.example:8788/status.json");
  });

  test("dies with an actionable error when ADMIN_KEY_FILE is unset", async () => {
    writeFileSync(envPath, "");
    let code: number | undefined;
    const origExit = process.exit;
    const errs: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.exit = ((c?: number) => {
      code = c ?? 1;
      throw new Error("EXIT");
    }) as unknown as typeof process.exit;
    process.stderr.write = ((chunk: unknown) => {
      errs.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await main(["ping"], stubIo(), dir, new AbortController().signal).catch(() => undefined);
    } finally {
      process.exit = origExit;
      process.stderr.write = origErr;
    }
    expect(code).toBe(1);
    expect(errs.join("")).toContain("ADMIN_KEY_FILE");
  });
});

describe("CLI status/doctor admin endpoint diagnostics", () => {
  test("cmdDoctor reports readable file keys and the admin endpoint", async () => {
    writeKey(join(dir, "secrets", "proxy_inbound_key"), "inbound-ok");
    writeKey(join(dir, "secrets", "admin_key"), "admin-ok");
    writeFileSync(
      envPath,
      "PROXY_INBOUND_KEY_FILE=secrets/proxy_inbound_key\nADMIN_KEY_FILE=secrets/admin_key\nADMIN_PORT=8899\n",
    );
    const io = stubIo();
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await cmdDoctor(dir, "local", io);
    } finally {
      process.stdout.write = orig;
    }
    const text = out.join("");
    expect(text).toContain("PROXY_INBOUND_KEY_FILE readable");
    expect(text).toContain("ADMIN_KEY_FILE readable");
    expect(text).toContain("Admin endpoint: http://127.0.0.1:8899/");
  });

  test("cmdDoctor warns on legacy inline inbound key and an invalid admin endpoint", async () => {
    writeFileSync(envPath, "PROXY_INBOUND_KEY=legacy-ok\nADMIN_PORT=bad\n");
    const io = stubIo();
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await cmdDoctor(dir, "local", io);
    } finally {
      process.stdout.write = orig;
    }
    const text = out.join("");
    expect(text).toContain("legacy PROXY_INBOUND_KEY");
    expect(text).toContain("Admin endpoint: Invalid ADMIN_PORT");
  });

  test("cmdStatus --local warns on an invalid admin endpoint while running", () => {
    mkdirSync(join(dir, "logs"), { recursive: true });
    writeFileSync(join(dir, "logs", "proxy.pid"), `${process.pid}\n`);
    writeFileSync(envPath, "ADMIN_PORT=bad\n");
    const io = stubIo({
      pidAlive: () => true,
      processCommandLine: () => "bun run src/server.ts",
    });
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      cmdStatus(dir, "local", io);
    } finally {
      process.stdout.write = orig;
    }
    expect(out.join("")).toContain("Admin endpoint: Invalid ADMIN_PORT");
  });

  test("cmdStatus --docker warns on an invalid admin endpoint", () => {
    writeFileSync(envPath, "ADMIN_PORT=bad\n");
    const io = stubIo({
      commandExists: () => true,
      runCapture: () => "Docker version 27",
    });
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      cmdStatus(dir, "docker", io);
    } finally {
      process.stdout.write = orig;
    }
    expect(out.join("")).toContain("Admin endpoint: Invalid ADMIN_PORT");
  });
});

describe("realCliEnv.pollStatus admin auth + TLS", () => {
  test("sends the bearer header and returns servingAccount", async () => {
    let seenAuth = null as string | null;
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        seenAuth = req.headers.get("authorization");
        return Response.json({ servingAccount: "acct" });
      },
    });
    try {
      const res = await realCliEnv.pollStatus(
        `http://127.0.0.1:${server.port}/status.json`,
        undefined,
        {
          headers: { authorization: "Bearer admin-x" },
        },
      );
      expect(res).toEqual({ servingAccount: "acct" });
      expect(seenAuth).toBe("Bearer admin-x");
    } finally {
      server.stop(true);
    }
  });

  test("trusts an ephemeral self-signed server when given tls.ca", async () => {
    const fixture = createTlsFixture();
    const server = Bun.serve({
      port: 0,
      tls: {
        cert: readFileSync(fixture.certFile),
        key: readFileSync(fixture.keyFile),
      },
      fetch: () => Response.json({ servingAccount: "tls-acct" }),
    });
    try {
      const res = await realCliEnv.pollStatus(
        `https://localhost:${server.port}/status.json`,
        undefined,
        {
          headers: { authorization: "Bearer k" },
          tls: { ca: readFileSync(fixture.certFile, "utf8") },
        },
      );
      expect(res).toEqual({ servingAccount: "tls-acct" });
    } finally {
      server.stop(true);
      fixture.cleanup();
    }
  });

  test("rejects an untrusted self-signed cert without a CA bundle", async () => {
    const fixture = createTlsFixture();
    const server = Bun.serve({
      port: 0,
      tls: { cert: readFileSync(fixture.certFile), key: readFileSync(fixture.keyFile) },
      fetch: () => Response.json({ servingAccount: "nope" }),
    });
    try {
      await expect(
        realCliEnv.pollStatus(`https://127.0.0.1:${server.port}/status.json`),
      ).rejects.toThrow();
    } finally {
      server.stop(true);
      fixture.cleanup();
    }
  });
});

describe("bootstrap never silently rotates unreadable key files", () => {
  let paths: BootstrapPaths;
  beforeEach(() => {
    paths = bootstrapPaths(dir);
    writeFileSync(paths.envExample, "PORT=8787\n");
    writeFileSync(paths.configExample, "{}\n");
  });

  test("loose-mode inbound key file dies with chmod/--rotate guidance and is not replaced", () => {
    ensureConfigFiles(paths);
    const keyFile = join(dir, "secrets", "proxy_inbound_key");
    writeKey(keyFile, "keep-this-key", 0o644);
    writeFileSync(paths.env, "PROXY_INBOUND_KEY_FILE=secrets/proxy_inbound_key\n");
    const { code, stderr } = trapExit(() => ensureAuthToken(paths, false));
    expect(code).toBe(1);
    expect(stderr).toContain("chmod 0600");
    expect(stderr).toContain("--rotate");
    expect(readFileSync(keyFile, "utf8").trim()).toBe("keep-this-key");
    // rotate is allowed to replace + re-tighten the key.
    const rotated = ensureAuthToken(paths, true);
    expect(rotated).not.toBe("keep-this-key");
    expect(readFileSync(keyFile, "utf8").trim()).toBe(rotated);
    if (process.platform !== "win32") {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
  });

  test("unreadable inbound key file (read-error) also dies instead of regenerating", () => {
    ensureConfigFiles(paths);
    const dirKey = join(dir, "secrets", "inbound_dir");
    mkdirSync(dirKey, { recursive: true });
    chmodSync(dirKey, 0o700);
    writeFileSync(paths.env, "PROXY_INBOUND_KEY_FILE=secrets/inbound_dir\n");
    const { code, stderr } = trapExit(() => ensureAuthToken(paths, false));
    expect(code).toBe(1);
    expect(stderr).toContain("could not be read");
  });

  test("missing configured inbound key file is generated at that path", () => {
    ensureConfigFiles(paths);
    writeFileSync(paths.env, "PROXY_INBOUND_KEY_FILE=custom/inbound.key\n");
    const token = ensureAuthToken(paths, false);
    expect(readFileSync(join(dir, "custom", "inbound.key"), "utf8").trim()).toBe(token);
    expect(getEnvValue(paths.env, "PROXY_INBOUND_KEY_FILE")).toBe("custom/inbound.key");
  });

  test("loose-mode admin key file dies; --rotate replaces it and re-tightens", () => {
    ensureConfigFiles(paths);
    const keyFile = join(dir, "secrets", "admin_key");
    writeKey(keyFile, "keep-admin", 0o644);
    writeFileSync(paths.env, "ADMIN_KEY_FILE=secrets/admin_key\n");
    const { code, stderr } = trapExit(() => ensureAdminKey(paths, false));
    expect(code).toBe(1);
    expect(stderr).toContain("ADMIN_KEY_FILE");
    expect(stderr).toContain("chmod 0600");
    expect(readFileSync(keyFile, "utf8").trim()).toBe("keep-admin");
    const rotated = ensureAdminKey(paths, true);
    expect(rotated).not.toBe("keep-admin");
    expect(readFileSync(keyFile, "utf8").trim()).toBe(rotated);
    if (process.platform !== "win32") {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
  });

  test("missing configured admin key file is generated at that path", () => {
    ensureConfigFiles(paths);
    writeFileSync(paths.env, "ADMIN_KEY_FILE=custom/admin.key\n");
    const token = ensureAdminKey(paths);
    expect(readFileSync(join(dir, "custom", "admin.key"), "utf8").trim()).toBe(token);
    expect(getEnvValue(paths.env, "ADMIN_KEY_FILE")).toBe("custom/admin.key");
  });
});

// Keep existsSync import used (ensureConfigFiles creates .env).
describe("bootstrap sanity", () => {
  test("ensureConfigFiles creates .env", () => {
    const paths = bootstrapPaths(dir);
    writeFileSync(paths.envExample, "PROXY_INBOUND_KEY_FILE=secrets/proxy_inbound_key\n");
    writeFileSync(paths.configExample, "{}\n");
    ensureConfigFiles(paths);
    expect(existsSync(paths.env)).toBe(true);
  });
});
