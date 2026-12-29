/**
 * ${ENV} interpolation + secret-ref tests (hermetic; real temp files through
 * loadConfig/validateConfig and real call-time secret reads).
 *
 * Covers the reference forms:
 *   - bare ${VAR}        — tracked env marker: secret positions become an env
 *                          SecretRef resolved at call time (legacy warning);
 *                          non-secret fields decode to the resolved value;
 *                          unset/empty resolves "" + a load warning.
 *   - ${NAME_FILE}       — tracked file marker: secret positions become a file
 *                          SecretRef resolved at call time (name ends _FILE).
 *   - ${VAR:-default}    — bash-like default resolved at load; empty default is
 *                          the "provider configured but inactive" form.
 * Plus inbound-key objects (label/key/keyFile/limits/defaultEffort) and
 * provider credentialFile fields.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBedrockMode } from "../src/auth/bedrock-mode.ts";
import { authenticateInbound } from "../src/auth/inbound.ts";
import {
  decodeMarkers,
  interpolateEnvTracked,
  loadConfig,
  type MarkerEntry,
  parseSecretField,
  serializeConfig,
  validateConfig,
} from "../src/config.ts";
import { ConfigError, ProviderDisabledError } from "../src/errors.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog } from "../src/model/catalog.ts";
import { route } from "../src/router.ts";
import { FILE_REF_SENTINEL, resolveSecret } from "../src/secrets.ts";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ccpp-interp-"));
  path = join(dir, "config.local.jsonc");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write a minimal valid config whose bedrock credential is `credential`. */
function writeConfig(credential: string): void {
  writeFileSync(
    path,
    `{
      "server": { "host": "127.0.0.1", "port": 8787 },
      "inboundAuth": { "keys": ["k"] },
      "primaryRegion": "us",
      "profilePreference": "global",
      "refreshIntervalMinutes": 60,
      "claudeFallbackToMantle": false,
      "regions": [{ "key": "us", "awsRegion": "us-east-1" }],
      "providers": {
        "bedrock": {
          "credential": "${credential}",
          "hosts": {
            "converse": "bedrock-runtime.{region}.amazonaws.com",
            "mantle": "bedrock-mantle.{region}.api.aws"
          }
        }
      }
    }`,
  );
}

/** Minimal raw config with a single external provider (credential JSON fragment). */
function writeExternalConfig(credentialFields: string, inboundKeys = '["k"]'): void {
  writeFileSync(
    path,
    `{
      "server": { "host": "127.0.0.1", "port": 8787 },
      "inboundAuth": { "keys": ${inboundKeys} },
      "primaryRegion": "us",
      "profilePreference": "global",
      "refreshIntervalMinutes": 60,
      "claudeFallbackToMantle": false,
      "regions": [{ "key": "us", "awsRegion": "us-east-1" }],
      "providers": {
        "zai": {
          "type": "anthropic",
          ${credentialFields}
          "auth": "bearer",
          "baseUrl": "https://api.z.ai/api/anthropic",
          "countTokens": true,
          "modelsUrl": "https://api.z.ai/api/paas/v4/models"
        }
      }
    }`,
  );
}

/** Write a secret file with exact mode and return its path. */
function writeSecretFile(name: string, content: string, mode = 0o600): string {
  const secretPath = join(dir, name);
  writeFileSync(secretPath, content);
  chmodSync(secretPath, mode);
  return secretPath;
}

const PLACEHOLDER = "change-me-to-a-strong-random-string";

describe("tracked interpolation helpers", () => {
  test("interpolateEnvTracked records env/file markers and still tracks unset vars", () => {
    const missing = new Set<string>();
    const { text, table } = interpolateEnvTracked(
      '{"a":"${SET}","b":"${PATH_FILE}","c":"${UNSET}"}',
      { SET: "value", PATH_FILE: "/tmp/path" },
      missing,
    );
    const parsed = JSON.parse(text) as { a: string; b: string; c: string };
    expect(parsed.a).not.toBe("value");
    expect(parsed.a).toBe("\u0000ccpp-env:0\u0000");
    expect(parsed.b).toBe(`${FILE_REF_SENTINEL}PATH_FILE\u0000`);
    expect(parsed.c).toBe("\u0000ccpp-env:2\u0000");
    expect(table).toEqual([
      { name: "SET", resolved: "value", isFile: false },
      { name: "PATH_FILE", resolved: "/tmp/path", isFile: true },
      { name: "UNSET", resolved: "", isFile: false },
    ]);
    expect(missing.has("UNSET")).toBe(true);
    expect(decodeMarkers(parsed.a, table)).toBe("value");
    expect(decodeMarkers(parsed.b, table)).toBe("/tmp/path");
    expect(decodeMarkers(parsed.c, table)).toBe("");
    // Multiple markers in one field resolve in sequence.
    expect(decodeMarkers(`${parsed.a}-${parsed.a}`, table)).toBe("value-value");
    // A malformed (unterminated) marker is left literal rather than throwing.
    expect(decodeMarkers("bad\u0000ccpp-env:0", table)).toBe("bad\u0000ccpp-env:0");
    expect(decodeMarkers("\u0000ccpp-env:99\u0000", table)).toBe("");
  });

  test("parseSecretField turns a single marker into a ref, plain text into a literal, rejects mixes", () => {
    const table: MarkerEntry[] = [
      { name: "MY_VAR", resolved: "v", isFile: false },
      { name: "MY_KEY_FILE", resolved: "/p", isFile: true },
    ];
    expect(parseSecretField("plain-value", table)).toBe("plain-value");
    expect(parseSecretField("\u0000ccpp-env:0\u0000", table)).toEqual({
      kind: "env",
      envVar: "MY_VAR",
    });
    expect(parseSecretField("\u0000ccpp-file:MY_KEY_FILE\u0000", table)).toEqual({
      kind: "file",
      envVar: "MY_KEY_FILE",
    });
    expect(() => parseSecretField("prefix-\u0000ccpp-env:0\u0000", table)).toThrow(ConfigError);
    expect(() => parseSecretField("\u0000ccpp-file:MY_KEY_FILE\u0000-suffix", table)).toThrow(
      ConfigError,
    );
    expect(() => parseSecretField("\u0000ccpp-env:99\u0000", table)).toThrow(ConfigError);
  });
});

describe("bare ${VAR} (lenient: missing info degrades)", () => {
  test("becomes an env ref resolved at call time and emits a legacy warning", async () => {
    writeConfig("${TEST_BEDROCK_KEY}");
    const env = { TEST_BEDROCK_KEY: "bedrock-api-key-abc" };
    const cfg = await loadConfig(path, env);
    expect(cfg.providers.bedrock?.credential).toEqual({
      kind: "env",
      envVar: "TEST_BEDROCK_KEY",
    });
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", env)).toBe("bedrock-api-key-abc");
    expect(cfg.loadWarnings).toEqual(["legacy_env_secret:TEST_BEDROCK_KEY"]);
  });

  test("unset env var resolves empty at call time and records load warnings", async () => {
    writeConfig("${TEST_BEDROCK_KEY}");
    const cfg = await loadConfig(path, {});
    expect(cfg.providers.bedrock?.credential).toEqual({
      kind: "env",
      envVar: "TEST_BEDROCK_KEY",
    });
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", {})).toBe("");
    expect(cfg.loadWarnings).toEqual(["TEST_BEDROCK_KEY", "legacy_env_secret:TEST_BEDROCK_KEY"]);
  });

  test("env var set but EMPTY also resolves empty with a load warning", async () => {
    writeConfig("${TEST_BEDROCK_KEY}");
    const cfg = await loadConfig(path, { TEST_BEDROCK_KEY: "" });
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", {})).toBe("");
    expect(cfg.loadWarnings).toEqual(["TEST_BEDROCK_KEY", "legacy_env_secret:TEST_BEDROCK_KEY"]);
  });

  test("escapes quote and backslash in env values", async () => {
    writeConfig("${TEST_QUOTED_KEY}");
    const env = { TEST_QUOTED_KEY: 'be"d\\rock' };
    const cfg = await loadConfig(path, env);
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", env)).toBe('be"d\\rock');
  });

  test("escapes control characters in env values", async () => {
    writeConfig("${TEST_CTRL_KEY}");
    const value = "line1\nline2\r\ttab\u0001end";
    const env = { TEST_CTRL_KEY: value };
    const cfg = await loadConfig(path, env);
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", env)).toBe(value);
  });
});

describe("${VAR:-default} (bash-like default)", () => {
  test("unset env var resolves to the default", async () => {
    writeConfig("${TEST_BEDROCK_KEY:-bedrock-api-key-fallback}");
    const cfg = await loadConfig(path, {});
    expect(cfg.providers.bedrock?.credential).toBe("bedrock-api-key-fallback");
  });

  test("empty env var also resolves to the default", async () => {
    writeConfig("${TEST_BEDROCK_KEY:-bedrock-api-key-fallback}");
    const cfg = await loadConfig(path, { TEST_BEDROCK_KEY: "" });
    expect(cfg.providers.bedrock?.credential).toBe("bedrock-api-key-fallback");
  });

  test("a set env var wins over the default", async () => {
    writeConfig("${TEST_BEDROCK_KEY:-bedrock-api-key-fallback}");
    const cfg = await loadConfig(path, { TEST_BEDROCK_KEY: "bedrock-api-key-real" });
    expect(cfg.providers.bedrock?.credential).toBe("bedrock-api-key-real");
  });

  test("an EMPTY default is allowed (the disabled-provider form)", async () => {
    writeConfig("${TEST_BEDROCK_KEY:-}");
    const cfg = await loadConfig(path, {});
    expect(cfg.providers.bedrock?.credential).toBe("");
  });

  test("a default containing // (URL) survives JSONC comment stripping", async () => {
    // In-string content must not be treated as a comment — verified against a
    // real https:// URL default inside a quoted JSON string.
    writeFileSync(
      path,
      `{
        "server": { "host": "127.0.0.1", "port": 8787 },
        "inboundAuth": { "keys": ["k"] },
        "primaryRegion": "us",
        "profilePreference": "global",
        "refreshIntervalMinutes": 60,
        "claudeFallbackToMantle": false,
        "regions": [{ "key": "us", "awsRegion": "us-east-1" }],
        "providers": {
          "zai": {
            "type": "anthropic",
            "credential": "key",
            "auth": "bearer",
            "baseUrl": "\${TEST_BASE:-https://api.z.ai/api/anthropic}",
            "countTokens": true,
            "modelsUrl": "\${TEST_MODELS:-https://api.z.ai/api/paas/v4/models}"
          }
        }
      }`,
    );
    const cfg = await loadConfig(path, {});
    expect(cfg.providers.external.zai?.baseUrl).toBe("https://api.z.ai/api/anthropic");
    expect(cfg.providers.external.zai?.modelsUrl).toBe("https://api.z.ai/api/paas/v4/models");
  });
});

describe("file secret references (${NAME_FILE})", () => {
  test("produces a file ref and reads/rotates the file at call time", async () => {
    writeConfig("${TEST_KEY_FILE}");
    const secretPath = writeSecretFile("bedrock.key", "bedrock-secret-1\n");
    const env = { TEST_KEY_FILE: secretPath };
    const cfg = await loadConfig(path, env);
    expect(cfg.providers.bedrock?.credential).toEqual({
      kind: "file",
      envVar: "TEST_KEY_FILE",
    });
    // The env var is set, so no missing warning; file refs are not "legacy".
    expect(cfg.loadWarnings).toBeUndefined();
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", env)).toBe("bedrock-secret-1");
    // Rotation is picked up without reloading.
    writeFileSync(secretPath, "bedrock-secret-2\n");
    chmodSync(secretPath, 0o600);
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", env)).toBe("bedrock-secret-2");
    // Loose permissions refuse the read.
    chmodSync(secretPath, 0o644);
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", env)).toBe("");
  });

  test("unset ${NAME_FILE} env var warns secret_env_missing and stays a file ref", async () => {
    writeConfig("${TEST_KEY_FILE}");
    const cfg = await loadConfig(path, {});
    expect(cfg.providers.bedrock?.credential).toEqual({
      kind: "file",
      envVar: "TEST_KEY_FILE",
    });
    expect(cfg.loadWarnings).toEqual(["secret_env_missing:TEST_KEY_FILE"]);
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", {})).toBe("");
  });

  test("plain ${PROVIDER_KEY} on an external provider resolves at call time + warns", async () => {
    writeExternalConfig('"credential": "${PROVIDER_KEY}",');
    const env = { PROVIDER_KEY: "sk-original" };
    const cfg = await loadConfig(path, env);
    expect(cfg.providers.external.zai?.credential).toEqual({
      kind: "env",
      envVar: "PROVIDER_KEY",
    });
    expect(cfg.loadWarnings).toEqual(["legacy_env_secret:PROVIDER_KEY"]);
    // Call-time read: a different env value is observed without re-loading.
    expect(
      resolveSecret(cfg.providers.external.zai?.credential ?? "", { PROVIDER_KEY: "rotated" }),
    ).toBe("rotated");
  });

  test("credentialFile path interpolation resolves ${VAR_PATH} at load", async () => {
    const secretPath = writeSecretFile("zai-path.key", "zai-path-secret\n");
    writeExternalConfig('"credentialFile": "${ZAI_KEY_PATH}",');
    const cfg = await loadConfig(path, { ZAI_KEY_PATH: secretPath });
    expect(cfg.providers.external.zai?.credential).toEqual({
      kind: "file",
      path: secretPath,
    });
    expect(resolveSecret(cfg.providers.external.zai?.credential ?? "", {})).toBe("zai-path-secret");
  });

  test("bedrock credential file ref resolves at call time (rotation + failure disable)", async () => {
    const secretPath = writeSecretFile("bedrock.key", "bedrock-api-key-one\n");
    const env = { TEST_BEDROCK_FILE: secretPath };
    writeConfig("${TEST_BEDROCK_FILE}");
    const cfg = await loadConfig(path, env);
    const mode = resolveBedrockMode(cfg.providers.bedrock?.credential, env);
    expect(mode.enabled).toBe(true);
    if (mode.enabled) {
      expect(await mode.tokenProvider("us-east-1")).toBe("bedrock-api-key-one");
      writeFileSync(secretPath, "bedrock-api-key-two\n");
      chmodSync(secretPath, 0o600);
      expect(await mode.tokenProvider("us-east-1")).toBe("bedrock-api-key-two");
    }
    chmodSync(secretPath, 0o644);
    expect(resolveBedrockMode(cfg.providers.bedrock?.credential, env).enabled).toBe(false);
  });

  test("credentialFile field produces a file ref (external + bedrock)", async () => {
    const secretPath = writeSecretFile("zai.key", "zai-secret\n");
    const cfg = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        bedrock: {
          credentialFile: secretPath,
          hosts: {
            converse: "bedrock-runtime.{region}.amazonaws.com",
            mantle: "bedrock-mantle.{region}.api.aws",
          },
        },
        zai: {
          type: "anthropic",
          credentialFile: secretPath,
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
      },
    });
    const fileRef = { kind: "file", path: secretPath } as const;
    expect(cfg.providers.bedrock?.credential).toEqual(fileRef);
    expect(cfg.providers.external.zai?.credential).toEqual(fileRef);
    expect(cfg.providers.external.zai?.credentials).toEqual([
      { credential: fileRef, label: "default" },
    ]);
    expect(resolveSecret(cfg.providers.external.zai?.credential ?? "", {})).toBe("zai-secret");
  });

  test("pool entries accept credentialFile; setting both credential and credentialFile fails", () => {
    const cfg = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        zai: {
          type: "anthropic",
          credentials: [
            { credentialFile: "/run/secrets/primary", label: "primary" },
            { credential: "literal-key", label: "secondary" },
          ],
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: false,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
      },
    });
    expect(cfg.providers.external.zai?.credentials).toEqual([
      { credential: { kind: "file", path: "/run/secrets/primary" }, label: "primary" },
      { credential: "literal-key", label: "secondary" },
    ]);
    const base = {
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
    };
    expect(() =>
      validateConfig({
        ...base,
        providers: {
          zai: {
            type: "anthropic",
            credential: "both-key",
            credentialFile: "/run/secrets/also",
            auth: "bearer",
            baseUrl: "https://api.z.ai/api/anthropic",
            countTokens: false,
            modelsUrl: "https://api.z.ai/api/paas/v4/models",
          },
        },
      }),
    ).toThrow(/only one of credential or credentialFile/);
    expect(() =>
      validateConfig({
        ...base,
        providers: {
          zai: {
            type: "anthropic",
            credentials: [{ credential: "k", credentialFile: "/p" }],
            auth: "bearer",
            baseUrl: "https://api.z.ai/api/anthropic",
            countTokens: false,
            modelsUrl: "https://api.z.ai/api/paas/v4/models",
          },
        },
      }),
    ).toThrow(/only one of credential or credentialFile/);
  });

  test("a provider credential file is resolved at route time (missing/bad-mode disables; rotation works)", async () => {
    const secretPath = writeSecretFile("zai.key", "sk-one\n");
    process.env.ZAI_KEY_FILE = secretPath;
    try {
      writeExternalConfig('"credential": "${ZAI_KEY_FILE}",');
      const env = { ZAI_KEY_FILE: secretPath };
      const cfg = await loadConfig(path, env);
      const catalog = new Catalog([], []);
      const id = parseCanonicalId("zai.anthropic.global.glm-5");
      const target = route(cfg, catalog, id);
      expect(target.credentials?.[0]?.credential).toEqual({
        kind: "file",
        envVar: "ZAI_KEY_FILE",
      });
      expect(resolveSecret(target.credentials?.[0]?.credential ?? "", env)).toBe("sk-one");
      writeFileSync(secretPath, "sk-two\n");
      chmodSync(secretPath, 0o600);
      // route resolves the file credential at call time -> rotated content works.
      expect(route(cfg, catalog, id).credentials?.[0]?.credential).toBeDefined();
      // Loose bits make the entry unusable -> clean ProviderDisabledError (no fetch).
      chmodSync(secretPath, 0o644);
      expect(() => route(cfg, catalog, id)).toThrow(ProviderDisabledError);
      // Missing file is likewise unusable.
      chmodSync(secretPath, 0o600);
      rmSync(secretPath);
      expect(() => route(cfg, catalog, id)).toThrow(ProviderDisabledError);
    } finally {
      delete process.env.ZAI_KEY_FILE;
    }
  });
});

describe("inboundAuth key objects", () => {
  test("validateConfig accepts label/key/keyFile/limits/defaultEffort", () => {
    const cfg = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: {
        keys: [
          {
            label: "swarm-a",
            key: "key-a",
            contextWindowTokens: 200_000,
            maxOutputTokens: 8192,
            defaultEffort: "high",
          },
          { label: "swarm-b", keyFile: "/run/secrets/key-b" },
        ],
      },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {},
    });
    expect(cfg.inboundAuth.keys).toEqual([
      {
        label: "swarm-a",
        secret: { kind: "literal", value: "key-a" },
        contextWindowTokens: 200_000,
        maxOutputTokens: 8192,
        defaultEffort: "high",
      },
      { label: "swarm-b", secret: { kind: "file", path: "/run/secrets/key-b" } },
    ]);
    expect(cfg.inboundAuth.ephemeralKey).toBeUndefined();
  });

  test("keyFile path interpolation decodes ${PATH_VAR} at load; key ${VAR} becomes an env ref", async () => {
    const keyPath = writeSecretFile("inbound.key", "swarm-secret\n");
    writeExternalConfig(
      '"credential": "k",',
      `[{"label":"path-key","keyFile":"\${SWARM_KEY_PATH}","contextWindowTokens":1000},` +
        `{"label":"env-key","key":"\${PROVIDER_KEY}"}]`,
    );
    const env = { SWARM_KEY_PATH: keyPath, PROVIDER_KEY: "env-secret" };
    // The external provider fields above are for reuse; the inbound keys are
    // what this test inspects.
    const cfg = await loadConfig(path, env);
    expect(cfg.inboundAuth.keys).toEqual([
      {
        label: "path-key",
        secret: { kind: "file", path: keyPath },
        contextWindowTokens: 1000,
      },
      { label: "env-key", secret: { kind: "env", envVar: "PROVIDER_KEY" } },
    ]);
    expect(cfg.loadWarnings).toContain("legacy_env_secret:PROVIDER_KEY");
    expect(resolveSecret(cfg.inboundAuth.keys[1]?.secret ?? "", { PROVIDER_KEY: "rotated" })).toBe(
      "rotated",
    );
  });

  test("duplicate/missing labels and invalid key shapes fail fast", () => {
    const base = {
      server: { host: "127.0.0.1", port: 8787 },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {},
    };
    const withKeys = (keys: unknown[]) => ({
      ...base,
      inboundAuth: { keys },
    });
    expect(() =>
      validateConfig(
        withKeys([
          { label: "dup", key: "a" },
          { label: "dup", key: "b" },
        ]),
      ),
    ).toThrow(ConfigError);
    expect(() => validateConfig(withKeys([{ key: "a" }]))).toThrow(ConfigError);
    expect(() => validateConfig(withKeys([{ label: "", key: "a" }]))).toThrow(ConfigError);
    expect(() => validateConfig(withKeys([{ label: "x", key: "a", keyFile: "/p" }]))).toThrow(
      ConfigError,
    );
    expect(() => validateConfig(withKeys([{ label: "x" }]))).toThrow(ConfigError);
    expect(() =>
      validateConfig(withKeys([{ label: "x", key: "a", contextWindowTokens: 0 }])),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig(withKeys([{ label: "x", key: "a", maxOutputTokens: 1.5 }])),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig(withKeys([{ label: "x", key: "a", defaultEffort: "extreme" }])),
    ).toThrow(ConfigError);
  });

  test("legacy strings normalize with a derived label; empty/placeholder/ephemeral are filtered", () => {
    const base = {
      server: { host: "127.0.0.1", port: 8787 },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {},
    };
    const derived = `key-${createHash("sha256").update("secret-key").digest("hex").slice(0, 8)}`;
    const cfg = validateConfig({ ...base, inboundAuth: { keys: ["secret-key"] } });
    expect(cfg.inboundAuth.keys).toEqual([
      { label: derived, secret: { kind: "literal", value: "secret-key" } },
    ]);
    const filtered = validateConfig({
      ...base,
      inboundAuth: {
        keys: ["", PLACEHOLDER, "ccpp-ephemeral-deadbeef", "real-key"],
      },
    });
    expect(filtered.inboundAuth.keys).toEqual([
      {
        label: `key-${createHash("sha256").update("real-key").digest("hex").slice(0, 8)}`,
        secret: { kind: "literal", value: "real-key" },
      },
    ]);
    const ephemeral = validateConfig({ ...base, inboundAuth: { keys: [] } });
    expect(ephemeral.inboundAuth.ephemeralKey).toBe(true);
    expect(ephemeral.inboundAuth.keys).toHaveLength(1);
    expect(ephemeral.inboundAuth.keys[0]?.label).toBe("ephemeral");
    const ephSecret = ephemeral.inboundAuth.keys[0]?.secret;
    expect(ephSecret?.kind).toBe("literal");
    if (ephSecret?.kind === "literal") {
      expect(ephSecret.value).toMatch(/^ccpp-ephemeral-[0-9a-f]{32}$/);
    }
  });

  test("an env-ref legacy key whose env var is set stays (call-time resolved)", async () => {
    writeExternalConfig('"credential": "k",', '["${MISSING_KEY}"]');
    const cfg = await loadConfig(path, { MISSING_KEY: "present-secret" });
    expect(cfg.inboundAuth.keys).toHaveLength(1);
    expect(cfg.inboundAuth.keys[0]?.secret).toEqual({ kind: "env", envVar: "MISSING_KEY" });
    expect(cfg.inboundAuth.keys[0]?.label).toMatch(/^key-[0-9a-f]{8}$/);
    expect(cfg.inboundAuth.ephemeralKey).toBeUndefined();
    expect(cfg.loadWarnings).toEqual(["legacy_env_secret:MISSING_KEY"]);
  });

  test("missing-env legacy key is unusable -> ephemeral key minted, warns, and authenticates", async () => {
    writeExternalConfig('"credential": "k",', '["${MISSING_KEY}"]');
    const cfg = await loadConfig(path, {});
    expect(cfg.inboundAuth.ephemeralKey).toBe(true);
    expect(cfg.inboundAuth.keys).toHaveLength(1);
    expect(cfg.inboundAuth.keys[0]?.label).toBe("ephemeral");
    const secret = cfg.inboundAuth.keys[0]?.secret;
    const value = secret?.kind === "literal" ? secret.value : "";
    expect(value).toMatch(/^ccpp-ephemeral-[0-9a-f]{32}$/);
    expect(cfg.loadWarnings).toContain("MISSING_KEY");
    expect(cfg.loadWarnings).toContain("legacy_env_secret:MISSING_KEY");
    const headers = new Request("http://localhost/v1/messages", {
      headers: { authorization: `Bearer ${value}` },
    }).headers;
    const entry = cfg.inboundAuth.keys[0];
    if (entry === undefined) throw new Error("expected ephemeral entry");
    expect(authenticateInbound(headers, cfg.inboundAuth.keys)).toBe(entry);
  });

  test("missing-env object key and ${NAME_FILE} env ref do not suppress ephemeral minting", async () => {
    writeExternalConfig(
      '"credential": "k",',
      `[{"label":"obj-env","key":"\${MISSING_KEY}"},{"label":"file-env","key":"\${MISSING_FILE}"}]`,
    );
    const cfg = await loadConfig(path, {});
    expect(cfg.inboundAuth.ephemeralKey).toBe(true);
    expect(cfg.inboundAuth.keys).toHaveLength(1);
    expect(cfg.inboundAuth.keys[0]?.label).toBe("ephemeral");
    expect(cfg.loadWarnings).toContain("legacy_env_secret:MISSING_KEY");
    expect(cfg.loadWarnings).toContain("secret_env_missing:MISSING_FILE");
  });

  test("env ref resolving to placeholder or stale ephemeral is filtered; ephemeral minted", async () => {
    for (const badValue of [PLACEHOLDER, "ccpp-ephemeral-deadbeef"]) {
      writeExternalConfig('"credential": "k",', '["${BAD_KEY}"]');
      const cfg = await loadConfig(path, { BAD_KEY: badValue });
      expect(cfg.inboundAuth.ephemeralKey).toBe(true);
      expect(cfg.inboundAuth.keys).toHaveLength(1);
      expect(cfg.inboundAuth.keys[0]?.label).toBe("ephemeral");
      expect(cfg.loadWarnings).toEqual(["legacy_env_secret:BAD_KEY"]);
    }
    // Object-form key env ref resolving to the placeholder is filtered too.
    writeExternalConfig(
      '"credential": "k",',
      '[{"label":"env-key","key":"${BAD_KEY}","defaultEffort":"high"}]',
    );
    const objCfg = await loadConfig(path, { BAD_KEY: PLACEHOLDER });
    expect(objCfg.inboundAuth.ephemeralKey).toBe(true);
    expect(objCfg.inboundAuth.keys).toHaveLength(1);
    expect(objCfg.inboundAuth.keys[0]?.label).toBe("ephemeral");
    expect(objCfg.loadWarnings).toEqual(["legacy_env_secret:BAD_KEY"]);
  });

  test("file ref whose env var is set but file is missing still stays (fail-closed, no ephemeral)", async () => {
    const missingPath = join(dir, "absent.key");
    writeExternalConfig('"credential": "k",', `[{"label":"file-ref","key":"\${KEY_FILE}"}]`);
    const cfg = await loadConfig(path, { KEY_FILE: missingPath });
    expect(cfg.inboundAuth.ephemeralKey).toBeUndefined();
    expect(cfg.inboundAuth.keys).toEqual([
      { label: "file-ref", secret: { kind: "file", envVar: "KEY_FILE" } },
    ]);
    expect(cfg.loadWarnings).toBeUndefined();
  });
});

describe("${NAME_FILE:-default} path fallback", () => {
  test("unset env resolves to the default path ref, reads at call time, and serializes the fallback form", async () => {
    const secretPath = writeSecretFile("fallback.key", "fallback-secret-1\n");
    writeConfig(`\${TEST_KEY_FILE:-${secretPath}}`);
    const cfg = await loadConfig(path, {});
    expect(cfg.providers.bedrock?.credential).toEqual({ kind: "file", path: secretPath });
    expect(cfg.loadWarnings).toBeUndefined();
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", {})).toBe("fallback-secret-1");
    // Call-time read: rotating the default file is observed without reload.
    writeFileSync(secretPath, "fallback-secret-2\n");
    chmodSync(secretPath, 0o600);
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", {})).toBe("fallback-secret-2");
    // Display mode resolves the file content; save mode preserves the original form.
    const display = serializeConfig(cfg, {}, { resolveSecrets: true }) as {
      providers: Record<string, Record<string, unknown>>;
    };
    expect(display.providers.bedrock?.credential).toBe("fallback-secret-2");
    const saved = serializeConfig(cfg, {});
    const providers = saved.providers as Record<string, Record<string, unknown>>;
    expect(providers.bedrock?.credential).toBe(`\${TEST_KEY_FILE:-${secretPath}}`);
    const roundPath = join(dir, "round-fallback.json");
    writeFileSync(roundPath, JSON.stringify(saved));
    const reloaded = await loadConfig(roundPath, {});
    expect(reloaded.providers.bedrock?.credential).toEqual({ kind: "file", path: secretPath });
    expect(resolveSecret(reloaded.providers.bedrock?.credential ?? "", {})).toBe(
      "fallback-secret-2",
    );
  });

  test("set env uses the env path at call time and serialization keeps the fallback form", async () => {
    const defaultPath = writeSecretFile("fallback-default.key", "default-secret\n");
    const envPath = writeSecretFile("fallback-env.key", "env-secret-1\n");
    writeConfig(`\${TEST_KEY_FILE:-${defaultPath}}`);
    const env = { TEST_KEY_FILE: envPath };
    const cfg = await loadConfig(path, env);
    expect(cfg.providers.bedrock?.credential).toEqual({
      kind: "file",
      envVar: "TEST_KEY_FILE",
    });
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", env)).toBe("env-secret-1");
    writeFileSync(envPath, "env-secret-2\n");
    chmodSync(envPath, 0o600);
    expect(resolveSecret(cfg.providers.bedrock?.credential ?? "", env)).toBe("env-secret-2");
    const saved = serializeConfig(cfg, env);
    const providers = saved.providers as Record<string, Record<string, unknown>>;
    expect(providers.bedrock?.credential).toBe(`\${TEST_KEY_FILE:-${defaultPath}}`);
    const roundPath = join(dir, "round-env-fallback.json");
    writeFileSync(roundPath, JSON.stringify(saved));
    const reloaded = await loadConfig(roundPath, env);
    expect(reloaded.providers.bedrock?.credential).toEqual({
      kind: "file",
      envVar: "TEST_KEY_FILE",
    });
  });

  test("inbound key fallback forms preserve origin on serialization (object key + legacy string)", async () => {
    const defPath = writeSecretFile("inbound-fallback.key", "inbound-fallback-secret\n");
    writeExternalConfig(
      '"credential": "k",',
      `[{"label":"fb","key":"\${INBOUND_FILE:-${defPath}}"}]`,
    );
    const objCfg = await loadConfig(path, {});
    expect(objCfg.inboundAuth.keys[0]?.secret).toEqual({ kind: "file", path: defPath });
    const objSaved = serializeConfig(objCfg, {}) as { inboundAuth: { keys: unknown[] } };
    expect(objSaved.inboundAuth.keys).toEqual([
      { label: "fb", key: `\${INBOUND_FILE:-${defPath}}` },
    ]);
    const objDisplay = serializeConfig(objCfg, {}, { resolveSecrets: true }) as {
      inboundAuth: { keys: unknown[] };
    };
    expect(objDisplay.inboundAuth.keys).toEqual([{ label: "fb", key: "inbound-fallback-secret" }]);

    writeExternalConfig('"credential": "k",', `["\${INBOUND_FILE:-${defPath}}"]`);
    const legacyCfg = await loadConfig(path, {});
    const legacySaved = serializeConfig(legacyCfg, {}) as { inboundAuth: { keys: unknown[] } };
    expect(legacySaved.inboundAuth.keys).toEqual([`\${INBOUND_FILE:-${defPath}}`]);
    const legacyDisplay = serializeConfig(legacyCfg, {}, { resolveSecrets: true }) as {
      inboundAuth: { keys: unknown[] };
    };
    expect(legacyDisplay.inboundAuth.keys).toEqual(["inbound-fallback-secret"]);
  });

  test("tracked markers decode a _FILE fallback in non-secret fields and parse to a path ref", () => {
    const missing = new Set<string>();
    const { text, table } = interpolateEnvTracked('{"x":"${P_FILE:-/deflt}"}', {}, missing);
    const parsed = JSON.parse(text) as { x: string };
    expect(table[0]).toMatchObject({ name: "P_FILE", isFile: true, fallback: "/deflt" });
    expect(decodeMarkers(parsed.x, table)).toBe("/deflt");
    expect(parseSecretField(parsed.x, table)).toEqual({ kind: "file", path: "/deflt" });
    expect(missing.size).toBe(0);
  });
});
