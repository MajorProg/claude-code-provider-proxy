/**
 * Doctor config diagnostics + `doctor --config <path>` (Task 6.2, R26).
 *
 * Pure `doctorConfigDiagnostics(config, env, opts)` unit tests for every rule
 * (secrets, TLS, admin, contextWindows, blocked models, log-dir modes,
 * listener conflicts, version/paths) plus CLI tests driving the real
 * `cmdDoctor`/`main` against temp project roots: valid `--config` (exit 0),
 * blocked tier (exit 1), loose log modes (exit 1), missing config (exit 1),
 * admin reachability probe (soft, never fails config checks), and no secret
 * value ever appears in the output.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CliEnv,
  cmdDoctor,
  doctorConfigDiagnostics,
  main,
  parseArgs,
} from "../src/cli/index.ts";
import { loadConfig, type ProxyConfig, validateConfig } from "../src/config.ts";
import { commitSha, VERSION } from "../src/version.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ccpp-doctor-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function writeFileMode(path: string, content: string, mode = 0o600): string {
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

function baseRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {},
    logging: { enabled: false },
    chatPage: { enabled: false },
    ...overrides,
  };
}

function providerRaw(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    type: "anthropic",
    auth: "x-api-key",
    credential: "literal-provider-key",
    baseUrl: "https://api.example.com/anthropic",
    modelsUrl: "https://api.example.com/v1/models",
    ...extra,
  };
  if (extra.credentialFile !== undefined) delete base.credential;
  return base;
}

async function loadRaw(
  raw: unknown,
  env: Record<string, string | undefined> = {},
  path = join(dir, "config.jsonc"),
): Promise<ProxyConfig> {
  writeFileSync(path, JSON.stringify(raw, null, 2));
  return loadConfig(path, env);
}

function linesAt(lines: readonly { level: string; line: string }[], level: string): string[] {
  return lines.filter((l) => l.level === level).map((l) => l.line);
}

function hasLine(
  lines: readonly { level: string; line: string }[],
  level: string,
  fragment: string,
): boolean {
  return lines.some((l) => l.level === level && l.line.includes(fragment));
}

function statLike(
  kind: "dir" | "file" | "symlink" | "other",
  mode: number,
): {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  mode: number;
} {
  return {
    isSymbolicLink: () => kind === "symlink",
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    mode,
  };
}

// ---------------------------------------------------------------------------
// Pure diagnostics: baseline + secrets
// ---------------------------------------------------------------------------

describe("doctorConfigDiagnostics — clean config", () => {
  test("clean config with file secrets, TLS, admin, contextWindows and log modes has zero errors", async () => {
    const secret = "SENTINEL-CLEAN-SECRET-77";
    const certPath = writeFileMode(join(dir, "cert.pem"), "CERT", 0o644);
    const keyPath = writeFileMode(join(dir, "key.pem"), "KEY", 0o600);
    const adminKeyPath = writeFileMode(join(dir, "admin.key"), secret, 0o600);
    const inboundPath = writeFileMode(join(dir, "inbound.key"), secret, 0o600);
    const deepseekPath = writeFileMode(join(dir, "deepseek.key"), secret, 0o600);
    const poolPath = writeFileMode(join(dir, "pool.key"), secret, 0o600);
    const regionPath = writeFileMode(join(dir, "region.key"), secret, 0o600);
    const logDir = join(dir, "logs");
    mkdirSync(join(logDir, "sessions"), { recursive: true });
    chmodSync(logDir, 0o700);
    chmodSync(join(logDir, "sessions"), 0o700);
    writeFileMode(join(logDir, "index.db"), "x", 0o600);

    const raw = baseRaw({
      server: { host: "127.0.0.1", port: 8787, tls: { certFile: certPath, keyFile: keyPath } },
      admin: { port: 8788, keys: [{ label: "owner", keyFile: adminKeyPath }] },
      inboundAuth: { keys: [{ label: "owner", keyFile: inboundPath }] },
      logging: { enabled: true, dir: logDir },
      providers: {
        deepseek: providerRaw({
          credential: "${DEEPSEEK_API_KEY_FILE}",
          contextWindows: [{ pattern: "^deepseek-", tokens: 600000 }],
        }),
        pooled: providerRaw({
          credentials: [
            { credential: "${POOL_KEY_FILE}", label: "primary" },
            { credentialFile: poolPath },
          ],
          contextWindows: [{ pattern: "^m-", tokens: 1000 }],
        }),
        regional: providerRaw({
          credential: "${POOL_KEY_FILE}",
          contextWindows: [{ pattern: "^r-", tokens: 1000 }],
          regions: {
            "eu-central-1": {
              modelsUrl: "https://eu.example.com/v1/models",
              credentialFile: regionPath,
            },
          },
        }),
      },
    });
    const env = { DEEPSEEK_API_KEY_FILE: deepseekPath, POOL_KEY_FILE: poolPath };
    const cfg = await loadRaw(raw, env);
    const lines = doctorConfigDiagnostics(cfg, env, { configPath: join(dir, "config.jsonc") });

    expect(linesAt(lines, "error")).toEqual([]);
    expect(hasLine(lines, "ok", "Secrets: all 7 file references readable.")).toBe(true);
    expect(hasLine(lines, "ok", "TLS: server.tls")).toBe(true);
    expect(hasLine(lines, "ok", "Admin: listener configured (port 8788, 1 key)")).toBe(true);
    expect(hasLine(lines, "ok", "Admin TLS: using server.tls")).toBe(true);
    expect(hasLine(lines, "ok", "Logging:")).toBe(true);
    expect(hasLine(lines, "ok", "Listeners: inference port 8787, admin port 8788")).toBe(true);
    expect(hasLine(lines, "warn", "contextWindows")).toBe(false);
    const text = lines.map((l) => l.line).join("\n");
    expect(text).not.toContain(secret);
  });

  test("surfaces loadWarnings from the config as warn lines", async () => {
    const raw = baseRaw({
      providers: {
        p: providerRaw({ credential: "k", baseUrl: "${UNSET_BASE_URL}" }),
      },
    });
    const cfg = await loadRaw(raw, {});
    expect(cfg.loadWarnings).toContain("UNSET_BASE_URL");
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "warn", "config warning: UNSET_BASE_URL")).toBe(true);
  });

  test("warns when no admin listener is configured", async () => {
    const cfg = await loadRaw(baseRaw(), {});
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "warn", "Admin: not configured")).toBe(true);
  });
});

describe("doctorConfigDiagnostics — secret references", () => {
  test("literal, legacy, missing, loose, empty and unreadable secret refs are diagnosed without leaking values", async () => {
    const literalSentinel = "LITERAL-SENTINEL-abc123";
    const envSentinel = "ENV-SENTINEL-xyz789";
    const loose = writeFileMode(join(dir, "loose.key"), "LOOSE-SENTINEL", 0o644);
    const empty = writeFileMode(join(dir, "empty.key"), "", 0o600);
    const secretDir = join(dir, "secret-dir");
    mkdirSync(secretDir);
    chmodSync(secretDir, 0o700);

    const raw = baseRaw({
      admin: { port: 8788, keys: [{ label: "owner", keyFile: loose }] },
      inboundAuth: { keys: [{ label: "owner", keyFile: loose }] },
      providers: {
        lit: providerRaw({ credential: literalSentinel }),
        legacySet: providerRaw({ credential: "${LEGACY_SET}" }),
        legacyMissing: providerRaw({ credential: "${LEGACY_MISSING}" }),
        fileEnvUnset: providerRaw({ credential: "${UNSET_FILE}" }),
        fileEnvLoose: providerRaw({ credential: "${LOOSE_FILE}" }),
        missingFile: providerRaw({ credentialFile: join(dir, "does-not-exist.key") }),
        looseFile: providerRaw({ credentialFile: loose }),
        emptyFile: providerRaw({ credentialFile: empty }),
        readError: providerRaw({ credentialFile: secretDir }),
      },
    });
    const env = { LEGACY_SET: envSentinel, LOOSE_FILE: loose };
    const cfg = await loadRaw(raw, env);
    const lines = doctorConfigDiagnostics(cfg, env, { configPath: join(dir, "config.jsonc") });

    expect(hasLine(lines, "warn", "providers.lit") && hasLine(lines, "warn", "literal")).toBe(true);
    expect(hasLine(lines, "warn", "providers.legacySet")).toBe(true);
    expect(hasLine(lines, "warn", "legacy") && hasLine(lines, "warn", "LEGACY_SET")).toBe(true);
    expect(hasLine(lines, "error", "providers.legacyMissing")).toBe(true);
    expect(hasLine(lines, "error", "LEGACY_MISSING")).toBe(true);
    expect(hasLine(lines, "error", "providers.fileEnvUnset")).toBe(true);
    expect(hasLine(lines, "error", "UNSET_FILE")).toBe(true);
    expect(hasLine(lines, "error", "providers.fileEnvLoose")).toBe(true);
    expect(hasLine(lines, "error", "LOOSE_FILE")).toBe(true);
    expect(hasLine(lines, "error", "providers.missingFile")).toBe(true);
    expect(hasLine(lines, "error", "providers.looseFile")).toBe(true);
    expect(hasLine(lines, "error", "0400/0600")).toBe(true);
    expect(hasLine(lines, "error", "inboundAuth[owner]")).toBe(true);
    expect(hasLine(lines, "error", "admin[owner]")).toBe(true);
    expect(hasLine(lines, "error", "providers.emptyFile")).toBe(true);
    expect(hasLine(lines, "error", "providers.readError")).toBe(true);
    expect(hasLine(lines, "error", "not readable")).toBe(true);
    // Error-producing targets: legacyMissing, fileEnvUnset, missingFile,
    // looseFile, emptyFile, readError, inboundBad, adminBad.
    expect(linesAt(lines, "error").length).toBeGreaterThanOrEqual(8);
    expect(hasLine(lines, "ok", "Secrets: all")).toBe(false);
    const text = lines.map((l) => l.line).join("\n");
    expect(text).not.toContain(literalSentinel);
    expect(text).not.toContain(envSentinel);
    expect(text).not.toContain("LOOSE-SENTINEL");
  });

  test("empty literal credentials are skipped (provider inactive, no literal warning)", async () => {
    const cfg = await loadRaw(
      baseRaw({
        providers: {
          empty: providerRaw({ credential: "" }),
        },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "warn", "providers.empty is a literal")).toBe(false);
  });

  test("missing bedrock credential is a warning (optional/degraded), other providers stay errors", async () => {
    const cfg = await loadRaw(
      baseRaw({
        providers: {
          bedrock: {
            credential: "${BEDROCK_API_KEY_FILE}",
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
              control: "bedrock.{region}.amazonaws.com",
            },
          },
          ext: providerRaw({ credential: "${EXT_API_KEY_FILE}" }),
        },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "warn", "providers.bedrock bedrock disabled")).toBe(true);
    expect(hasLine(lines, "warn", "BEDROCK_API_KEY_FILE")).toBe(true);
    expect(hasLine(lines, "error", "providers.bedrock")).toBe(false);
    expect(hasLine(lines, "error", "providers.ext")).toBe(true);
    expect(hasLine(lines, "error", "EXT_API_KEY_FILE")).toBe(true);
  });

  test("loose bedrock credential file is an error while a missing bedrock env var is only a warning", async () => {
    const loose = writeFileMode(join(dir, "bedrock-loose.key"), "BEDROCK-LOOSE-SENTINEL", 0o640);
    const cfg = await loadRaw(
      baseRaw({
        providers: {
          bedrock: {
            credential: "${BEDROCK_API_KEY_FILE}",
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
              control: "bedrock.{region}.amazonaws.com",
            },
          },
        },
      }),
      { BEDROCK_API_KEY_FILE: loose },
    );
    const lines = doctorConfigDiagnostics(cfg, { BEDROCK_API_KEY_FILE: loose });
    expect(hasLine(lines, "error", "providers.bedrock")).toBe(true);
    expect(hasLine(lines, "error", "0400/0600")).toBe(true);
    expect(hasLine(lines, "warn", "providers.bedrock bedrock disabled")).toBe(false);
    expect(lines.map((l) => l.line).join("\n")).not.toContain("BEDROCK-LOOSE-SENTINEL");

    const missingEnvLines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(missingEnvLines, "warn", "providers.bedrock bedrock disabled")).toBe(true);
    expect(hasLine(missingEnvLines, "error", "providers.bedrock")).toBe(false);
  });

  test("empty bedrock credential file is a disabled warning, not an error", async () => {
    const empty = writeFileMode(join(dir, "bedrock-empty.key"), "", 0o600);
    const cfg = await loadRaw(
      baseRaw({
        providers: {
          bedrock: {
            credentialFile: empty,
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
              control: "bedrock.{region}.amazonaws.com",
            },
          },
        },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "warn", "providers.bedrock bedrock disabled: credential is empty")).toBe(
      true,
    );
    expect(hasLine(lines, "error", "providers.bedrock")).toBe(false);
  });

  test("warns for Bedrock dev-mode AWS env credentials", async () => {
    const cfg = await loadRaw(
      baseRaw({
        providers: {
          bedrock: {
            credential: "dev",
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
              control: "bedrock.{region}.amazonaws.com",
            },
          },
        },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "warn", "Bedrock: dev-mode AWS env credentials")).toBe(true);
  });

  test("file env refs without trailing newline resolve and are reported readable", async () => {
    const path = writeFileMode(join(dir, "trailing.key"), "TOKEN-1\n", 0o600);
    const cfg = await loadRaw(
      baseRaw({
        inboundAuth: { keys: [{ label: "only", keyFile: path }] },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "ok", "Secrets: all 1 file reference readable.")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Pure diagnostics: TLS + admin
// ---------------------------------------------------------------------------

describe("doctorConfigDiagnostics — TLS and admin", () => {
  test("warns when server.tls is not configured", async () => {
    const cfg = await loadRaw(baseRaw(), {});
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "warn", "TLS: server.tls not configured")).toBe(true);
  });

  test("errors when TLS files are missing or the key is not owner-only", async () => {
    const missing = join(dir, "nope.pem");
    const certPath = writeFileMode(join(dir, "cert.pem"), "CERT", 0o644);
    const looseKey = writeFileMode(join(dir, "key.pem"), "KEY", 0o644);
    const missingCertCfg = await loadRaw(
      baseRaw({
        server: {
          host: "127.0.0.1",
          port: 8787,
          tls: { certFile: missing, keyFile: writeFileMode(join(dir, "k2.pem"), "K", 0o600) },
        },
      }),
      {},
    );
    const missingCertLines = doctorConfigDiagnostics(missingCertCfg, {});
    expect(hasLine(missingCertLines, "error", "TLS: server.tls")).toBe(true);
    expect(hasLine(missingCertLines, "error", "not found")).toBe(true);

    const looseKeyCfg = await loadRaw(
      baseRaw({
        server: {
          host: "127.0.0.1",
          port: 8787,
          tls: { certFile: certPath, keyFile: looseKey },
        },
      }),
      {},
    );
    const looseLines = doctorConfigDiagnostics(looseKeyCfg, {});
    expect(hasLine(looseLines, "error", "TLS: server.tls")).toBe(true);
    expect(hasLine(looseLines, "error", "too open")).toBe(true);
  });

  test("validates admin.tls independently and reports it as the effective admin TLS", async () => {
    const certPath = writeFileMode(join(dir, "admin-cert.pem"), "CERT", 0o644);
    const keyPath = writeFileMode(join(dir, "admin-key.pem"), "KEY", 0o600);
    const cfg = await loadRaw(
      baseRaw({
        admin: {
          port: 8788,
          keys: [{ label: "owner", key: "admin-key-literal" }],
          tls: { certFile: certPath, keyFile: keyPath },
        },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "ok", "TLS: admin.tls")).toBe(true);
    expect(hasLine(lines, "ok", "Admin TLS: using admin.tls")).toBe(true);

    const badCfg = await loadRaw(
      baseRaw({
        admin: {
          port: 8788,
          keys: [{ label: "owner", key: "admin-key-literal" }],
          tls: { certFile: join(dir, "missing-cert.pem"), keyFile: keyPath },
        },
      }),
      {},
    );
    const badLines = doctorConfigDiagnostics(badCfg, {});
    expect(hasLine(badLines, "error", "TLS: admin.tls")).toBe(true);
    expect(hasLine(badLines, "ok", "Admin TLS: using admin.tls")).toBe(false);
  });

  test("admin without TLS on loopback is a warning; non-loopback is an error", async () => {
    const loopCfg = await loadRaw(
      baseRaw({
        admin: { port: 8788, keys: [{ label: "owner", key: "ADMIN-LOOP-SENTINEL" }] },
      }),
      {},
    );
    const loopLines = doctorConfigDiagnostics(loopCfg, {});
    expect(hasLine(loopLines, "warn", "Admin TLS: not configured")).toBe(true);
    expect(hasLine(loopLines, "warn", "loopback 127.0.0.1")).toBe(true);
    expect(loopLines.map((l) => l.line).join("\n")).not.toContain("ADMIN-LOOP-SENTINEL");

    const remoteCfg = await loadRaw(
      baseRaw({
        admin: {
          port: 8788,
          host: "192.168.1.90",
          keys: [{ label: "owner", key: "k" }],
        },
      }),
      {},
    );
    const remoteLines = doctorConfigDiagnostics(remoteCfg, {});
    expect(hasLine(remoteLines, "error", "downgraded to loopback")).toBe(true);
    expect(hasLine(remoteLines, "error", "192.168.1.90")).toBe(true);
    expect(hasLine(remoteLines, "warn", "downgraded to loopback")).toBe(false);

    // ADMIN_HOST env override drives the effective admin host.
    const envHostLines = doctorConfigDiagnostics(remoteCfg, { ADMIN_HOST: "10.0.0.5" });
    expect(hasLine(envHostLines, "error", "downgraded to loopback")).toBe(true);
    expect(hasLine(envHostLines, "error", "10.0.0.5")).toBe(true);

    // admin.host 0.0.0.0 without ADMIN_HOST is a non-loopback bind -> error.
    const allIfCfg = await loadRaw(
      baseRaw({
        admin: { port: 8788, host: "0.0.0.0", keys: [{ label: "owner", key: "k" }] },
      }),
      {},
    );
    const allIfLines = doctorConfigDiagnostics(allIfCfg, {});
    expect(hasLine(allIfLines, "error", "downgraded to loopback")).toBe(true);
    expect(hasLine(allIfLines, "error", "0.0.0.0")).toBe(true);

    // Inherited server.host 0.0.0.0 (no admin.host) is likewise non-loopback.
    const inheritedCfg = await loadRaw(
      baseRaw({
        server: { host: "0.0.0.0", port: 8787 },
        admin: { port: 8788, keys: [{ label: "owner", key: "k" }] },
      }),
      {},
    );
    const inheritedLines = doctorConfigDiagnostics(inheritedCfg, {});
    expect(hasLine(inheritedLines, "error", "downgraded to loopback")).toBe(true);
    expect(hasLine(inheritedLines, "error", "0.0.0.0")).toBe(true);
  });

  test("errors when an admin block has no keys (crafted config)", async () => {
    const cfg = validateConfig(baseRaw());
    const broken = {
      ...cfg,
      admin: { port: 8788, keys: [] },
    } as ProxyConfig;
    const lines = doctorConfigDiagnostics(broken, {});
    expect(hasLine(lines, "error", "Admin: no usable keys configured")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Pure diagnostics: contextWindows + blocked models
// ---------------------------------------------------------------------------

describe("doctorConfigDiagnostics — contextWindows and blocked models", () => {
  test("warns per external provider missing contextWindows", async () => {
    const cfg = await loadRaw(
      baseRaw({
        providers: {
          nowin: providerRaw({ credential: "k" }),
          haswin: providerRaw({
            credential: "k",
            contextWindows: [{ pattern: "^x-", tokens: 1000 }],
          }),
        },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "warn", "nowin: no contextWindows")).toBe(true);
    expect(hasLine(lines, "warn", "haswin: no contextWindows")).toBe(false);
  });

  test("errors when a virtualModels candidate is blocked", async () => {
    const cfg = await loadRaw(
      baseRaw({
        blockedModels: ["badprov.*"],
        virtualModels: { "sonnet-like": ["badprov.anthropic.global.some-model"] },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "error", 'virtualModels["sonnet-like"] references blocked')).toBe(true);
    expect(hasLine(lines, "error", "badprov.anthropic.global.some-model")).toBe(true);
  });

  test("errors when a blocked pattern matches a configured provider or Bedrock", async () => {
    const cfg = await loadRaw(
      baseRaw({
        blockedModels: ["badprov.*"],
        providers: {
          badprov: providerRaw({
            credential: "k",
            contextWindows: [{ pattern: "^x-", tokens: 1000 }],
          }),
        },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "error", 'provider "badprov" matches blockedModels')).toBe(true);

    const bedrockCfg = await loadRaw(
      baseRaw({
        blockedModels: ["bedrock.*"],
        providers: {
          bedrock: {
            credential: "k",
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
              control: "bedrock.{region}.amazonaws.com",
            },
          },
        },
      }),
      {},
    );
    const bedrockLines = doctorConfigDiagnostics(bedrockCfg, {});
    expect(hasLine(bedrockLines, "error", 'provider "bedrock" matches blockedModels')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Pure diagnostics: log modes
// ---------------------------------------------------------------------------

describe("doctorConfigDiagnostics — log directory/file modes", () => {
  test("missing logging dir is an info line (created on start)", async () => {
    const cfg = await loadRaw(
      baseRaw({ logging: { enabled: true, dir: join(dir, "missing-logs") } }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {}, { configPath: join(dir, "config.jsonc") });
    expect(hasLine(lines, "info", "does not exist yet")).toBe(true);
  });

  test("clean tree reports ok; loose dir/file modes are errors", async () => {
    const logDir = join(dir, "logs");
    const sessions = join(logDir, "sessions");
    mkdirSync(sessions, { recursive: true });
    chmodSync(logDir, 0o700);
    chmodSync(sessions, 0o700);
    const file = join(sessions, "turn.json");
    writeFileMode(file, "{}", 0o600);

    const cfg = await loadRaw(baseRaw({ logging: { enabled: true, dir: logDir } }), {});
    const clean = doctorConfigDiagnostics(cfg, {}, { configPath: join(dir, "config.jsonc") });
    expect(hasLine(clean, "ok", "owner-only modes")).toBe(true);
    expect(linesAt(clean, "error")).toEqual([]);

    chmodSync(sessions, 0o755);
    chmodSync(file, 0o644);
    const loose = doctorConfigDiagnostics(cfg, {}, { configPath: join(dir, "config.jsonc") });
    expect(hasLine(loose, "error", "directory")).toBe(true);
    expect(hasLine(loose, "error", "0755")).toBe(true);
    expect(hasLine(loose, "error", "expected 0700")).toBe(true);
    expect(hasLine(loose, "error", "file")).toBe(true);
    expect(hasLine(loose, "error", "0644")).toBe(true);
    expect(hasLine(loose, "error", "expected 0600")).toBe(true);
    expect(hasLine(loose, "ok", "owner-only modes")).toBe(false);

    // Owner-execute bits are also looser than 0600/0400.
    chmodSync(file, 0o700);
    const execLoose = doctorConfigDiagnostics(cfg, {}, { configPath: join(dir, "config.jsonc") });
    expect(hasLine(execLoose, "error", "0700")).toBe(true);
  });

  test("relative logging.dir resolves against the config file's directory", async () => {
    const project = join(dir, "proj");
    const logDir = join(project, "logs");
    mkdirSync(logDir, { recursive: true });
    chmodSync(project, 0o700);
    chmodSync(logDir, 0o700);
    const cfg = await loadRaw(
      baseRaw({ logging: { enabled: true, dir: "./logs" } }),
      {},
      join(project, "config.jsonc"),
    );
    const lines = doctorConfigDiagnostics(cfg, {}, { configPath: join(project, "config.jsonc") });
    expect(hasLine(lines, "ok", "owner-only modes")).toBe(true);
  });

  test("symlinks are skipped: a symlink root is an info line, a symlink child is ignored", async () => {
    const target = join(dir, "outside.txt");
    writeFileMode(target, "x", 0o644);
    const realLogs = join(dir, "real-logs");
    mkdirSync(realLogs, { recursive: true });
    chmodSync(realLogs, 0o700);
    symlinkSync(target, join(realLogs, "link.txt"));
    const cfg = await loadRaw(baseRaw({ logging: { enabled: true, dir: realLogs } }), {});
    const lines = doctorConfigDiagnostics(cfg, {}, { configPath: join(dir, "config.jsonc") });
    expect(hasLine(lines, "ok", "owner-only modes")).toBe(true);
    expect(linesAt(lines, "error")).toEqual([]);

    const linkRoot = join(dir, "logs-link");
    symlinkSync(realLogs, linkRoot);
    const linkCfg = await loadRaw(baseRaw({ logging: { enabled: true, dir: linkRoot } }), {});
    const linkLines = doctorConfigDiagnostics(
      linkCfg,
      {},
      {
        configPath: join(dir, "config.jsonc"),
      },
    );
    expect(hasLine(linkLines, "info", "symlink (skipped)")).toBe(true);
  });

  test("a logging.dir that is a regular file is an error", async () => {
    const filePath = writeFileMode(join(dir, "not-a-dir"), "x", 0o600);
    const cfg = await loadRaw(baseRaw({ logging: { enabled: true, dir: filePath } }), {});
    const lines = doctorConfigDiagnostics(cfg, {}, { configPath: join(dir, "config.jsonc") });
    expect(hasLine(lines, "error", "is not a directory")).toBe(true);
  });

  test("filesystem failures are reported as errors and non-file entries are ignored", async () => {
    const cfg = await loadRaw(
      baseRaw({ logging: { enabled: true, dir: "/fake/logs" } }),
      {},
      join(dir, "config.jsonc"),
    );
    const inspectError = doctorConfigDiagnostics(
      cfg,
      {},
      {
        configPath: join(dir, "config.jsonc"),
        fs: {
          lstatSync: () => {
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          },
          readdirSync: () => [],
        },
      },
    );
    expect(hasLine(inspectError, "error", "cannot inspect /fake/logs")).toBe(true);

    const readdirError = doctorConfigDiagnostics(
      cfg,
      {},
      {
        configPath: join(dir, "config.jsonc"),
        fs: {
          lstatSync: () => statLike("dir", 0o700),
          readdirSync: () => {
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          },
        },
      },
    );
    expect(hasLine(readdirError, "error", "cannot read directory /fake/logs")).toBe(true);

    const childError = doctorConfigDiagnostics(
      cfg,
      {},
      {
        configPath: join(dir, "config.jsonc"),
        fs: {
          lstatSync: (p: string) => {
            if (p === "/fake/logs") return statLike("dir", 0o700);
            throw Object.assign(new Error("vanished"), { code: "ENOENT" });
          },
          readdirSync: () => ["gone"],
        },
      },
    );
    expect(hasLine(childError, "error", "cannot inspect")).toBe(true);

    // The root pre-check succeeds, then the recursive walk's lstat fails.
    let rootCalls = 0;
    const walkError = doctorConfigDiagnostics(
      cfg,
      {},
      {
        configPath: join(dir, "config.jsonc"),
        fs: {
          lstatSync: () => {
            rootCalls++;
            if (rootCalls === 1) return statLike("dir", 0o700);
            throw new Error("vanished mid-walk");
          },
          readdirSync: () => [],
        },
      },
    );
    expect(hasLine(walkError, "error", "cannot inspect /fake/logs")).toBe(true);

    const otherEntry = doctorConfigDiagnostics(
      cfg,
      {},
      {
        configPath: join(dir, "config.jsonc"),
        fs: {
          lstatSync: (p: string) =>
            p === "/fake/logs" ? statLike("dir", 0o700) : statLike("other", 0o777),
          readdirSync: () => ["socket"],
        },
      },
    );
    expect(hasLine(otherEntry, "ok", "owner-only modes")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Pure diagnostics: listeners
// ---------------------------------------------------------------------------

describe("doctorConfigDiagnostics — listeners", () => {
  test("errors when inference and admin ports conflict (config and env override)", async () => {
    const cfg = await loadRaw(
      baseRaw({
        server: { host: "127.0.0.1", port: 8787 },
        admin: { port: 8787, keys: [{ label: "owner", key: "k" }] },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {});
    expect(hasLine(lines, "error", "conflicts with admin port 8787")).toBe(true);

    const cfg2 = await loadRaw(
      baseRaw({
        server: { host: "127.0.0.1", port: 9000 },
        admin: { port: 8788, keys: [{ label: "owner", key: "k" }] },
      }),
      {},
    );
    const envLines = doctorConfigDiagnostics(cfg2, { PORT: "8788" });
    expect(hasLine(envLines, "error", "conflicts with admin port 8788")).toBe(true);

    const okLines = doctorConfigDiagnostics(cfg2, { PORT: "9999" });
    expect(hasLine(okLines, "ok", "Listeners: inference port 9999, admin port 8788")).toBe(true);
  });

  test("errors on invalid env port overrides", async () => {
    const cfg = await loadRaw(
      baseRaw({
        admin: { port: 8788, keys: [{ label: "owner", key: "k" }] },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, { PORT: "abc", ADMIN_PORT: "0" });
    expect(hasLine(lines, "error", "invalid PORT env value")).toBe(true);
    expect(hasLine(lines, "error", "invalid ADMIN_PORT env value")).toBe(true);
    expect(hasLine(lines, "ok", "Listeners:")).toBe(false);

    const noAdminCfg = await loadRaw(baseRaw(), {});
    const noAdminLines = doctorConfigDiagnostics(noAdminCfg, { PORT: "70000" });
    expect(hasLine(noAdminLines, "error", "invalid PORT env value")).toBe(true);
    expect(hasLine(noAdminLines, "ok", "Listeners:")).toBe(false);
  });

  test("errors on invalid config hosts and ports (crafted config)", async () => {
    const cfg = validateConfig(
      baseRaw({
        admin: { port: 8788, keys: [{ label: "owner", key: "k" }] },
      }),
    );
    const broken = {
      ...cfg,
      server: { ...cfg.server, host: "bad host", port: 0 },
      admin: { ...(cfg.admin as NonNullable<typeof cfg.admin>), host: "bad admin", port: 70000 },
    } as ProxyConfig;
    const lines = doctorConfigDiagnostics(broken, {});
    expect(hasLine(lines, "error", "config.server.port 0 is invalid")).toBe(true);
    expect(hasLine(lines, "error", "config.server.host")).toBe(true);
    expect(hasLine(lines, "error", "config.admin.port 70000 is invalid")).toBe(true);
    expect(hasLine(lines, "error", "config.admin.host")).toBe(true);
    expect(hasLine(lines, "ok", "Listeners:")).toBe(false);
  });
});

describe("doctorConfigDiagnostics — dual HTTP/HTTPS inference listeners (server.tlsPort)", () => {
  test("warns (never errors) that plain HTTP inference is explicitly enabled on loopback", async () => {
    const certPath = writeFileMode(join(dir, "dual-cert.pem"), "CERT", 0o644);
    const keyPath = writeFileMode(join(dir, "dual-key.pem"), "KEY", 0o600);
    const cfg = await loadRaw(
      baseRaw({
        server: {
          host: "127.0.0.1",
          port: 8787,
          tlsPort: 8789,
          tls: { certFile: certPath, keyFile: keyPath },
        },
        admin: { port: 8788, keys: [{ label: "owner", key: "k" }] },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {}, { configPath: join(dir, "config.jsonc") });
    expect(hasLine(lines, "warn", "plain HTTP inference")).toBe(true);
    expect(hasLine(lines, "warn", "127.0.0.1:8787")).toBe(true);
    expect(hasLine(lines, "warn", "https://127.0.0.1:8789")).toBe(true);
    expect(lines.some((l) => l.level === "error")).toBe(false);
    expect(hasLine(lines, "ok", "TLS: server.tls")).toBe(true);
    expect(hasLine(lines, "ok", "Admin TLS: using server.tls")).toBe(true);
    expect(
      hasLine(
        lines,
        "ok",
        "Listeners: inference port 8787, HTTPS inference port 8789, admin port 8788",
      ),
    ).toBe(true);
  });

  test("non-loopback dual mode warns of the LAN plaintext exception and points TLS clients at tlsPort", async () => {
    const certPath = writeFileMode(join(dir, "dual-cert2.pem"), "CERT", 0o644);
    const keyPath = writeFileMode(join(dir, "dual-key2.pem"), "KEY", 0o600);
    const cfg = await loadRaw(
      baseRaw({
        server: {
          host: "192.168.1.90",
          port: 8787,
          tlsPort: 8789,
          tls: { certFile: certPath, keyFile: keyPath },
        },
        admin: { port: 8788, host: "192.168.1.90", keys: [{ label: "owner", key: "k" }] },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, {}, { configPath: join(dir, "config.jsonc") });
    expect(hasLine(lines, "warn", "plain HTTP inference")).toBe(true);
    expect(hasLine(lines, "warn", "192.168.1.90:8787")).toBe(true);
    expect(hasLine(lines, "warn", "https://192.168.1.90:8789")).toBe(true);
    expect(hasLine(lines, "warn", "LAN plaintext")).toBe(true);
    expect(lines.some((l) => l.level === "error")).toBe(false);
  });

  test("uses HOST/PORT env overrides in the dual-mode warning", async () => {
    const certPath = writeFileMode(join(dir, "dual-cert3.pem"), "CERT", 0o644);
    const keyPath = writeFileMode(join(dir, "dual-key3.pem"), "KEY", 0o600);
    const cfg = await loadRaw(
      baseRaw({
        server: {
          host: "127.0.0.1",
          port: 8787,
          tlsPort: 8789,
          tls: { certFile: certPath, keyFile: keyPath },
        },
      }),
      {},
    );
    const lines = doctorConfigDiagnostics(cfg, { HOST: "10.0.0.5", PORT: "9000" });
    expect(hasLine(lines, "warn", "plain HTTP inference")).toBe(true);
    expect(hasLine(lines, "warn", "10.0.0.5:9000")).toBe(true);
    expect(hasLine(lines, "warn", "https://10.0.0.5:8789")).toBe(true);
    expect(hasLine(lines, "warn", "LAN plaintext")).toBe(true);
  });

  test("errors on invalid / conflicting tlsPort or tlsPort without server.tls (crafted configs)", () => {
    const cfg = validateConfig(
      baseRaw({
        server: {
          host: "127.0.0.1",
          port: 8787,
          tlsPort: 8789,
          tls: { certFile: "/c", keyFile: "/k" },
        },
        admin: { port: 8788, keys: [{ label: "owner", key: "k" }] },
      }),
    );
    const adminConflict = {
      ...cfg,
      server: { ...cfg.server, tlsPort: 8788 },
    } as ProxyConfig;
    expect(
      hasLine(
        doctorConfigDiagnostics(adminConflict, {}),
        "error",
        "tlsPort 8788 conflicts with admin port 8788",
      ),
    ).toBe(true);
    expect(
      hasLine(
        doctorConfigDiagnostics(cfg, { PORT: "8789" }),
        "error",
        "tlsPort 8789 conflicts with inference port 8789",
      ),
    ).toBe(true);
    const invalid = { ...cfg, server: { ...cfg.server, tlsPort: 70000 } } as ProxyConfig;
    expect(
      hasLine(
        doctorConfigDiagnostics(invalid, {}),
        "error",
        "config.server.tlsPort 70000 is invalid",
      ),
    ).toBe(true);
    const noTls = {
      ...cfg,
      server: { host: "127.0.0.1", port: 8787, tlsPort: 8789 },
    } as ProxyConfig;
    expect(
      hasLine(
        doctorConfigDiagnostics(noTls, {}),
        "error",
        "config.server.tlsPort requires server.tls",
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// parseArgs: --config flag
// ---------------------------------------------------------------------------

describe("parseArgs --config", () => {
  test("accepts --config <path> and --config=<path>; missing value yields ''", () => {
    expect(parseArgs(["doctor", "--config", "/tmp/declaration.jsonc"]).configPath).toBe(
      "/tmp/declaration.jsonc",
    );
    expect(parseArgs(["doctor", "--config=/tmp/declaration.jsonc"]).configPath).toBe(
      "/tmp/declaration.jsonc",
    );
    expect(parseArgs(["doctor", "--config"]).configPath).toBe("");
    expect(parseArgs(["doctor", "--config", "--local"]).configPath).toBe("");
    // Consumed, not mistaken for a positional; last occurrence wins.
    const parsed = parseArgs(["doctor", "--config", "a.jsonc", "--config=b.jsonc", "extra"]);
    expect(parsed.configPath).toBe("b.jsonc");
    expect(parsed.arg).toBe("extra");
  });
});

// ---------------------------------------------------------------------------
// CLI: doctor --config + admin reachability probe
// ---------------------------------------------------------------------------

interface StubIo extends CliEnv {
  polls: Array<{ url: string; init?: { headers?: Record<string, string> } }>;
}

function makeDoctorIo(over: Partial<CliEnv> = {}): StubIo {
  const polls: StubIo["polls"] = [];
  const base: StubIo = {
    commandExists: (c) => c === "bun",
    runCapture: () => null,
    runInherit: () => 0,
    currentPlatform: () => "linux",
    spawnDetached: () => undefined,
    kill: () => {},
    networkInterfaces: () => ({}),
    pollStatus: async (url, _signal, init) => {
      polls.push({ url, ...(init !== undefined ? { init } : {}) });
      return { servingAccount: null };
    },
    sleep: async () => {},
    pidAlive: () => false,
    processCommandLine: () => null,
    sleepSync: () => {},
    polls,
  };
  return Object.assign(base, over);
}

async function capture<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const errs: string[] = [];
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  (process.stdout as unknown as { write: (c: string) => boolean }).write = (c: string) => {
    out.push(String(c));
    return true;
  };
  (process.stderr as unknown as { write: (c: string) => boolean }).write = (c: string) => {
    errs.push(String(c));
    return true;
  };
  try {
    const result = await fn();
    return { result, stdout: out.join(""), stderr: errs.join("") };
  } finally {
    (process.stdout as unknown as { write: unknown }).write = originalOut;
    (process.stderr as unknown as { write: unknown }).write = originalErr;
  }
}

interface CliConfigTree {
  readonly root: string;
  readonly configPath: string;
  readonly secretSentinel: string;
}

function buildCliConfigTree(
  options: {
    looseLog?: boolean;
    blockedTier?: boolean;
    bedrock?: "missing" | "loose";
    adminHost?: string;
    omitTls?: boolean;
    dual?: boolean;
  } = {},
): CliConfigTree {
  const root = join(dir, "project");
  mkdirSync(join(root, "declaration"), { recursive: true });
  const secretSentinel = "CLI-SECRET-SENTINEL-42";
  const certPath = writeFileMode(join(root, "cert.pem"), "CERT", 0o644);
  const keyPath = writeFileMode(join(root, "tls.key"), "KEY", 0o600);
  const adminPath = writeFileMode(join(root, "admin.key"), secretSentinel, 0o600);
  const inboundPath = writeFileMode(join(root, "inbound.key"), secretSentinel, 0o600);
  const deepseekPath = writeFileMode(join(root, "deepseek.key"), secretSentinel, 0o600);
  const bedrockPath = writeFileMode(
    join(root, "bedrock.key"),
    secretSentinel,
    options.bedrock === "loose" ? 0o640 : 0o600,
  );
  const logDir = join(root, "logs");
  mkdirSync(join(logDir, "sessions"), { recursive: true });
  chmodSync(logDir, options.looseLog === true ? 0o755 : 0o700);
  chmodSync(join(logDir, "sessions"), 0o700);
  writeFileMode(join(logDir, "index.db"), "x", options.looseLog === true ? 0o644 : 0o600);

  const configPath = join(root, "declaration", "config.jsonc");
  const raw = baseRaw({
    server: {
      host: "127.0.0.1",
      port: 8787,
      ...(options.dual === true && options.omitTls !== true ? { tlsPort: 8789 } : {}),
      ...(options.omitTls === true
        ? {}
        : { tls: { certFile: "${TLS_CERT_PATH}", keyFile: "${TLS_KEY_PATH}" } }),
    },
    admin: {
      port: 8788,
      ...(options.adminHost !== undefined ? { host: options.adminHost } : {}),
      keys: [{ label: "owner", keyFile: "${CCPP_ADMIN_KEY_PATH}" }],
    },
    inboundAuth: { keys: [{ label: "owner", keyFile: "${CCPP_KEY_OWNER_PATH}" }] },
    providers: {
      bedrock:
        options.bedrock === undefined
          ? undefined
          : {
              credential: "${BEDROCK_API_KEY_FILE}",
              hosts: {
                converse: "bedrock-runtime.{region}.amazonaws.com",
                mantle: "bedrock-mantle.{region}.api.aws",
                control: "bedrock.{region}.amazonaws.com",
              },
            },
      deepseek: providerRaw({
        credential: "${DEEPSEEK_API_KEY_FILE}",
        contextWindows: [{ pattern: "^deepseek-", tokens: 600000 }],
      }),
    },
    blockedModels: options.blockedTier === true ? ["badprov.*"] : ["meta.*"],
    virtualModels: {
      "sonnet-like": [
        options.blockedTier === true
          ? "badprov.anthropic.global.some-model"
          : "deepseek.anthropic.global.deepseek-flash",
      ],
    },
    logging: { enabled: true, dir: logDir },
  });
  writeFileSync(configPath, JSON.stringify(raw, null, 2));
  writeFileSync(
    join(root, ".env"),
    [
      `TLS_CERT_PATH=${certPath}`,
      `TLS_KEY_PATH=${keyPath}`,
      `CCPP_ADMIN_KEY_PATH=${adminPath}`,
      `CCPP_KEY_OWNER_PATH=${inboundPath}`,
      `DEEPSEEK_API_KEY_FILE=${deepseekPath}`,
      ...(options.bedrock === "missing" ? [] : [`BEDROCK_API_KEY_FILE=${bedrockPath}`]),
      "CCPP_COMMIT=deadbee",
      "",
    ].join("\n"),
  );
  return { root, configPath, secretSentinel };
}

describe("cli doctor --config", () => {
  test("valid declaration exits 0, shows version/commit, config path, diagnostics; no secret leak", async () => {
    const { root, configPath, secretSentinel } = buildCliConfigTree();
    const { result, stdout, stderr } = await capture(() =>
      main(["doctor", "--config", configPath], makeDoctorIo(), root),
    );
    expect(result).toBe(0);
    expect(stdout).toContain(`ccpp ${VERSION} (${commitSha({ CCPP_COMMIT: "deadbee" })})`);
    expect(stdout).toContain("Environment check:");
    expect(stdout).toContain("Env file:");
    expect(stdout).toContain(configPath);
    expect(stdout).toContain("Config check:");
    expect(stdout).toContain("parses and validates");
    expect(stdout).toContain("Secrets: all 3 file references readable.");
    expect(stdout).toContain("Admin: listener configured (port 8788, 1 key)");
    expect(stdout).toContain("Admin reachability: skipped in --config offline mode.");
    expect(stdout).not.toContain(secretSentinel);
    expect(stderr).not.toContain(secretSentinel);
    expect(stderr).not.toContain("ERROR");
  });

  test("dual-listener declaration warns informationally about plain HTTP and exits 0", async () => {
    const { root, configPath, secretSentinel } = buildCliConfigTree({ dual: true });
    const { result, stdout, stderr } = await capture(() =>
      main(["doctor", "--config", configPath], makeDoctorIo(), root),
    );
    expect(result).toBe(0);
    expect(stdout).toContain("plain HTTP inference");
    expect(stdout).toContain("HTTPS inference port 8789");
    expect(stderr).not.toContain("ERROR");
    expect(stdout + stderr).not.toContain(secretSentinel);
  });

  test("missing bedrock env var is a warning and still exits 0", async () => {
    const { root, configPath, secretSentinel } = buildCliConfigTree({ bedrock: "missing" });
    const { result, stdout, stderr } = await capture(() =>
      main(["doctor", "--config", configPath], makeDoctorIo(), root),
    );
    expect(result).toBe(0);
    expect(stdout).toContain("providers.bedrock bedrock disabled");
    expect(stdout).toContain("BEDROCK_API_KEY_FILE");
    expect(stderr).not.toContain("providers.bedrock");
    expect(stdout + stderr).not.toContain(secretSentinel);
  });

  test("loose bedrock credential file is a security error and exits non-zero", async () => {
    const { root, configPath, secretSentinel } = buildCliConfigTree({ bedrock: "loose" });
    const { result, stdout, stderr } = await capture(() =>
      main(["doctor", "--config", configPath], makeDoctorIo(), root),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("providers.bedrock permissions are too open");
    expect(stdout + stderr).not.toContain(secretSentinel);
  });

  test("non-loopback admin without TLS exits non-zero; loopback without TLS stays exit 0", async () => {
    const remote = buildCliConfigTree({ omitTls: true, adminHost: "192.168.1.90" });
    const remoteRun = await capture(() =>
      main(["doctor", "--config", remote.configPath], makeDoctorIo(), remote.root),
    );
    expect(remoteRun.result).toBe(1);
    expect(remoteRun.stderr).toContain("non-loopback admin host 192.168.1.90");
    expect(remoteRun.stdout + remoteRun.stderr).not.toContain(remote.secretSentinel);

    const loop = buildCliConfigTree({ omitTls: true });
    const loopRun = await capture(() =>
      main(["doctor", "--config", loop.configPath], makeDoctorIo(), loop.root),
    );
    expect(loopRun.result).toBe(0);
    expect(loopRun.stdout).toContain("admin listener on loopback 127.0.0.1");
    expect(loopRun.stdout + loopRun.stderr).not.toContain(loop.secretSentinel);
  });

  test("blocked virtualModels candidate exits non-zero", async () => {
    const { root, configPath, secretSentinel } = buildCliConfigTree({ blockedTier: true });
    const { result, stdout, stderr } = await capture(() =>
      main(["doctor", "--config", configPath], makeDoctorIo(), root),
    );
    expect(result).toBe(1);
    expect(stderr).toContain('virtualModels["sonnet-like"] references blocked');
    expect(stderr).toContain("badprov.anthropic.global.some-model");
    expect(stdout + stderr).not.toContain(secretSentinel);
  });

  test("loose log directory/file modes exit non-zero", async () => {
    const { root, configPath, secretSentinel } = buildCliConfigTree({ looseLog: true });
    const { result, stdout, stderr } = await capture(() =>
      main(["doctor", "--config", configPath], makeDoctorIo(), root),
    );
    expect(result).toBe(1);
    expect(stderr).toContain("expected 0700");
    expect(stderr).toContain("expected 0600");
    expect(stdout + stderr).not.toContain(secretSentinel);
  });

  test("missing --config file exits non-zero", async () => {
    const missing = join(dir, "nope.jsonc");
    const { result, stdout, stderr } = await capture(() =>
      main(["doctor", "--config", missing], makeDoctorIo(), dir),
    );
    expect(result).toBe(1);
    expect(stdout + stderr).toContain("Config file not found");
    expect(stdout + stderr).toContain(missing);
  });

  test("--config without a value exits non-zero", async () => {
    const { result, stdout } = await capture(() =>
      main(["doctor", "--config"], makeDoctorIo(), dir),
    );
    expect(result).toBe(1);
    expect(stdout).toContain("--config requires a file path");
  });
});

describe("cli doctor — admin reachability probe (soft)", () => {
  function seedRootWithAdminKey(extraEnv: string[] = []): string {
    const root = join(dir, "root");
    mkdirSync(root, { recursive: true });
    writeFileMode(join(root, "admin.key"), "ccpp-admin-probe-sentinel", 0o600);
    const caPath = writeFileMode(join(root, "ca.pem"), "CA-PEM-SENTINEL", 0o644);
    writeFileSync(
      join(root, ".env"),
      [
        "PROXY_INBOUND_KEY=ccpp_doctor_probe",
        "ADMIN_KEY_FILE=admin.key",
        ...extraEnv.map((line) => line.replace("$CA", caPath)),
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "config.local.jsonc"),
      JSON.stringify(
        baseRaw({
          inboundAuth: { keys: ["${PROXY_INBOUND_KEY}"] },
        }),
        null,
        2,
      ),
    );
    return root;
  }

  test("reachable admin listener reports ok and sends the admin bearer key", async () => {
    const root = seedRootWithAdminKey();
    const io = makeDoctorIo();
    const { result, stdout } = await capture(() => cmdDoctor(root, "local", io));
    expect(result).toBe(0);
    expect(stdout).toContain("Admin reachable at http://127.0.0.1:8788/.");
    expect(io.polls).toHaveLength(1);
    expect(io.polls[0]?.url).toBe("http://127.0.0.1:8788/status.json");
    expect(io.polls[0]?.init?.headers?.authorization).toBe("Bearer ccpp-admin-probe-sentinel");
    expect(stdout).not.toContain("ccpp-admin-probe-sentinel");
  });

  test("uses https and the CA bundle when CCPP_TLS_CA_FILE is configured", async () => {
    const root = seedRootWithAdminKey(["CCPP_TLS_CA_FILE=$CA"]);
    const io = makeDoctorIo();
    const { result, stdout } = await capture(() => cmdDoctor(root, "local", io));
    expect(result).toBe(0);
    expect(stdout).toContain("Admin reachable at https://127.0.0.1:8788/.");
    expect(io.polls[0]?.url).toBe("https://127.0.0.1:8788/status.json");
  });

  test("unreachable and failing probes are soft warnings, exit stays 0", async () => {
    const root = seedRootWithAdminKey();
    const unreachable = makeDoctorIo({ pollStatus: async () => undefined });
    const first = await capture(() => cmdDoctor(root, "local", unreachable));
    expect(first.result).toBe(0);
    expect(first.stdout).toContain("Admin not reachable at http://127.0.0.1:8788/");

    const failing = makeDoctorIo({
      pollStatus: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const second = await capture(() => cmdDoctor(root, "local", failing));
    expect(second.result).toBe(0);
    expect(second.stdout).toContain("Admin not reachable at http://127.0.0.1:8788/");
  });

  test("probe is skipped when the admin key or endpoint is unavailable", async () => {
    const root = join(dir, "root");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, ".env"), "PROXY_INBOUND_KEY=ccpp_doctor_probe\n");
    writeFileSync(
      join(root, "config.local.jsonc"),
      JSON.stringify(baseRaw({ inboundAuth: { keys: ["${PROXY_INBOUND_KEY}"] } }), null, 2),
    );
    const io = makeDoctorIo();
    const { result, stdout } = await capture(() => cmdDoctor(root, "local", io));
    expect(result).toBe(0);
    expect(stdout).toContain("Admin reachability: skipped (admin endpoint/key unavailable).");
    expect(io.polls).toHaveLength(0);
  });
});
