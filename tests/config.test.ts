import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeExternalOrigin,
  awsRegionForPrefix,
  DEFAULT_LOG_CAPTURE,
  DEFAULT_TOKEN_OPTIMIZATION,
  hostForRegion,
  loadConfig,
  MAX_REGEX_PATTERN_LENGTH,
  type ProxyConfig,
  preserveSecretRefsFrom,
  serializeConfig,
  validateConfig,
} from "../src/config.ts";
import type { ReasoningEffort } from "../src/effort.ts";
import { ConfigError } from "../src/errors.ts";
import { estimateInputTokensFromBytes } from "../src/failover.ts";

describe("request limits config (SEC-4)", () => {
  test("applies defaults when the limits block is absent", () => {
    const cfg = validateConfig(VALID_RAW);
    expect(cfg.limits.maxMessages).toBe(100_000);
    expect(cfg.limits.maxContentBlocksPerMessage).toBe(10_000);
    expect(cfg.limits.maxTools).toBe(1_000);
  });

  test("honors explicit limits and fills missing fields with defaults", () => {
    const cfg = validateConfig({ ...VALID_RAW, limits: { maxMessages: 5 } });
    expect(cfg.limits.maxMessages).toBe(5);
    expect(cfg.limits.maxTools).toBe(1_000); // default preserved
  });

  test("rejects a non-positive limit", () => {
    expect(() => validateConfig({ ...VALID_RAW, limits: { maxTools: 0 } })).toThrow(ConfigError);
    expect(() => validateConfig({ ...VALID_RAW, limits: { maxMessages: -1 } })).toThrow(
      ConfigError,
    );
  });
});

describe("logging captureTimeoutMs config (PC8)", () => {
  test("defaults to 120000ms when absent", () => {
    const cfg = validateConfig(VALID_RAW);
    expect(cfg.logging.captureTimeoutMs).toBe(120_000);
  });

  test("honors an explicit positive integer", () => {
    const cfg = validateConfig({
      ...VALID_RAW,
      logging: { enabled: false, captureTimeoutMs: 30_000 },
    });
    expect(cfg.logging.captureTimeoutMs).toBe(30_000);
  });

  test("falls back to the default for non-positive / non-integer values", () => {
    for (const bad of [0, -1, 1.5, "60000"]) {
      const cfg = validateConfig({
        ...VALID_RAW,
        logging: { enabled: false, captureTimeoutMs: bad },
      });
      expect(cfg.logging.captureTimeoutMs).toBe(120_000);
    }
  });
});

describe("logging capture + compression config", () => {
  test("defaults: all capture modules off, compression on", () => {
    expect(DEFAULT_LOG_CAPTURE).toEqual({
      systemPrompts: false,
      chatTurns: false,
      upstreamErrors: false,
    });
    const cfg = validateConfig(VALID_RAW);
    expect(cfg.logging.capture).toEqual({
      systemPrompts: false,
      chatTurns: false,
      upstreamErrors: false,
    });
    expect(cfg.logging.compression.enabled).toBe(true);
  });

  test("honors explicit capture switches", () => {
    const cfg = validateConfig({
      ...VALID_RAW,
      logging: {
        enabled: true,
        capture: { systemPrompts: false, chatTurns: true, upstreamErrors: false },
      },
    });
    expect(cfg.logging.capture).toEqual({
      systemPrompts: false,
      chatTurns: true,
      upstreamErrors: false,
    });
  });

  test("non-boolean capture values fall back to the defaults", () => {
    const cfg = validateConfig({
      ...VALID_RAW,
      logging: { enabled: false, capture: { systemPrompts: "no", chatTurns: "yes" } },
    });
    expect(cfg.logging.capture).toEqual({
      systemPrompts: false,
      chatTurns: false,
      upstreamErrors: false,
    });
  });

  test("upstreamErrors defaults OFF and is honored when explicitly enabled", () => {
    const cfg = validateConfig(VALID_RAW);
    expect(cfg.logging.capture.upstreamErrors).toBe(false);
    const on = validateConfig({
      ...VALID_RAW,
      logging: { enabled: true, capture: { upstreamErrors: true } },
    });
    expect(on.logging.capture.upstreamErrors).toBe(true);
  });

  test("compression can be switched off at write", () => {
    const cfg = validateConfig({
      ...VALID_RAW,
      logging: { enabled: false, compression: { enabled: false } },
    });
    expect(cfg.logging.compression.enabled).toBe(false);
  });

  test("a config save round-trips capture and compression verbatim", () => {
    const cfg = validateConfig({
      ...VALID_RAW,
      logging: {
        enabled: true,
        compression: { enabled: false, minAgeMinutes: 3 },
        capture: { systemPrompts: false, chatTurns: true, upstreamErrors: false },
      },
    });
    const logging = serializeConfig(cfg).logging as Record<string, unknown>;
    expect(logging.capture).toEqual({
      systemPrompts: false,
      chatTurns: true,
      upstreamErrors: false,
    });
    expect(logging.compression).toEqual({ enabled: false, minAgeMinutes: 3 });
  });
});

describe("assertSafeExternalOrigin (SEC-9 SSRF guard)", () => {
  test("allows public https origins", () => {
    expect(() => assertSafeExternalOrigin("https://api.openai.com/v1")).not.toThrow();
    expect(() =>
      assertSafeExternalOrigin("https://generativelanguage.googleapis.com"),
    ).not.toThrow();
    // Explicit localhost is permitted for local dev.
    expect(() => assertSafeExternalOrigin("http://localhost:1234")).not.toThrow();
  });

  test("blocks cloud-metadata + link-local (169.254.0.0/16, incl IPv4-mapped)", () => {
    expect(() => assertSafeExternalOrigin("https://169.254.169.254/latest/meta-data")).toThrow(
      ConfigError,
    );
    expect(() => assertSafeExternalOrigin("https://[::ffff:169.254.169.254]")).toThrow(ConfigError);
  });

  test("permits loopback (same forms isSecureExternalUrl allows) and blocks RFC-1918", () => {
    // Alignment with isSecureExternalUrl: localhost + loopback literals are the
    // explicit local-dev allowance; internal/metadata IPs stay blocked.
    expect(() => assertSafeExternalOrigin("https://127.0.0.1")).not.toThrow();
    expect(() => assertSafeExternalOrigin("https://127.0.0.2")).not.toThrow();
    expect(() => assertSafeExternalOrigin("https://[::1]")).not.toThrow();
    expect(() => assertSafeExternalOrigin("http://127.0.0.1:9000")).not.toThrow();
    expect(() => assertSafeExternalOrigin("https://10.0.0.7")).toThrow(ConfigError);
    expect(() => assertSafeExternalOrigin("https://172.16.5.5")).toThrow(ConfigError);
    expect(() => assertSafeExternalOrigin("https://192.168.1.50")).toThrow(ConfigError);
    expect(() => assertSafeExternalOrigin("https://0.0.0.0")).toThrow(ConfigError);
  });

  test("allows public IPs adjacent to private ranges", () => {
    expect(() => assertSafeExternalOrigin("https://172.15.0.1")).not.toThrow();
    expect(() => assertSafeExternalOrigin("https://172.32.0.1")).not.toThrow();
    expect(() => assertSafeExternalOrigin("https://11.0.0.1")).not.toThrow();
  });

  test("throws on a malformed URL", () => {
    expect(() => assertSafeExternalOrigin("not a url")).toThrow(ConfigError);
  });
});

const VALID_RAW = {
  server: { host: "127.0.0.1", port: 8787 },
  inboundAuth: { keys: ["secret-key"] },
  primaryRegion: "us",
  profilePreference: "global",
  refreshIntervalMinutes: 60,
  claudeFallbackToMantle: false,
  regions: [
    { key: "us", awsRegion: "us-east-1" },
    { key: "eu", awsRegion: "eu-west-1" },
  ],
  providers: {
    bedrock: {
      credential: "bedrock-api-key-xxx",
      hosts: {
        converse: "bedrock-runtime.{region}.amazonaws.com",
        mantle: "bedrock-mantle.{region}.api.aws",
      },
    },
  },
};

describe("validateConfig", () => {
  test("accepts a valid config and freezes it", () => {
    const cfg = validateConfig(structuredClone(VALID_RAW));
    expect(cfg.primaryRegion).toBe("us");
    expect(cfg.regions).toHaveLength(2);
    expect(Object.isFrozen(cfg)).toBe(true);
  });

  test("rejects invalid port", () => {
    const bad = structuredClone(VALID_RAW);
    (bad.server as { port: number }).port = 0;
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });

  test("rejects non-string primaryRegion / profilePreference", () => {
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), primaryRegion: 1 })).toThrow(
      ConfigError,
    );
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), profilePreference: 1 })).toThrow(
      ConfigError,
    );
  });

  test("empty inbound keys mint an ephemeral key (marked, frozen)", () => {
    const raw = structuredClone(VALID_RAW);
    (raw.inboundAuth as { keys: string[] }).keys = [];
    const cfg = validateConfig(raw);
    expect(cfg.inboundAuth.keys).toHaveLength(1);
    expect(cfg.inboundAuth.keys[0]?.label).toBe("ephemeral");
    const secret = cfg.inboundAuth.keys[0]?.secret;
    expect(secret?.kind === "literal" ? secret.value : "").toMatch(/^ccpp-ephemeral-[0-9a-f]{32}$/);
    expect(cfg.inboundAuth.ephemeralKey).toBe(true);
    expect(Object.isFrozen(cfg)).toBe(true);
  });

  test("empty-string key entries are filtered; real keys survive alongside", () => {
    const raw = structuredClone(VALID_RAW);
    (raw.inboundAuth as { keys: string[] }).keys = ["", "secret-key", ""];
    const cfg = validateConfig(raw);
    expect(cfg.inboundAuth.keys).toHaveLength(1);
    expect(cfg.inboundAuth.keys[0]?.secret).toEqual({ kind: "literal", value: "secret-key" });
    expect(cfg.inboundAuth.keys[0]?.label).toMatch(/^key-[0-9a-f]{8}$/);
    expect(cfg.inboundAuth.ephemeralKey).toBeUndefined();
  });

  test("an ephemeral-prefixed entry is stripped and re-minted (stale artifact)", () => {
    const raw = structuredClone(VALID_RAW);
    (raw.inboundAuth as { keys: string[] }).keys = ["ccpp-ephemeral-deadbeef"];
    const cfg = validateConfig(raw);
    // A fresh key was minted (different random value), never the stale one.
    const secret = cfg.inboundAuth.keys[0]?.secret;
    const value = secret?.kind === "literal" ? secret.value : "";
    expect(value).toMatch(/^ccpp-ephemeral-[0-9a-f]{32}$/);
    expect(value === "ccpp-ephemeral-deadbeef").toBe(false);
    expect(cfg.inboundAuth.ephemeralKey).toBe(true);
  });

  test("the shipped .env.example placeholder key is filtered like an empty key", () => {
    const placeholder = "change-me-to-a-strong-random-string";
    const onlyPlaceholder = structuredClone(VALID_RAW);
    (onlyPlaceholder.inboundAuth as { keys: string[] }).keys = [placeholder];
    const minted = validateConfig(onlyPlaceholder);
    const mintedSecret = minted.inboundAuth.keys[0]?.secret;
    const mintedValue = mintedSecret?.kind === "literal" ? mintedSecret.value : "";
    expect(mintedValue).toMatch(/^ccpp-ephemeral-[0-9a-f]{32}$/);
    expect(mintedValue).not.toBe(placeholder);
    expect(minted.inboundAuth.ephemeralKey).toBe(true);

    // Alongside a real key the placeholder is dropped, the real key survives.
    const mixed = structuredClone(VALID_RAW);
    (mixed.inboundAuth as { keys: string[] }).keys = [placeholder, "real-key"];
    const kept = validateConfig(mixed);
    expect(kept.inboundAuth.keys[0]?.secret).toEqual({ kind: "literal", value: "real-key" });
    expect(kept.inboundAuth.keys).toHaveLength(1);
    expect(kept.inboundAuth.ephemeralKey).toBeUndefined();
  });

  test("two validations mint different ephemeral keys", () => {
    const raw = structuredClone(VALID_RAW);
    (raw.inboundAuth as { keys: string[] }).keys = [];
    const a = validateConfig(structuredClone(raw));
    const b = validateConfig(structuredClone(raw));
    const keyOf = (cfg: ProxyConfig): string => {
      const secret = cfg.inboundAuth.keys[0]?.secret;
      return secret?.kind === "literal" ? secret.value : "";
    };
    expect(keyOf(a)).not.toBe(keyOf(b));
  });

  test("rejects primaryRegion with no matching region entry", () => {
    const bad = structuredClone(VALID_RAW);
    bad.regions = [{ key: "eu", awsRegion: "eu-west-1" }];
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });

  test("rejects duplicate region keys", () => {
    const bad = structuredClone(VALID_RAW);
    bad.regions = [
      { key: "us", awsRegion: "us-east-1" },
      { key: "us", awsRegion: "us-west-2" },
    ];
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });

  test("rejects host template without {region}", () => {
    const bad = structuredClone(VALID_RAW);
    bad.providers.bedrock.hosts.converse = "bedrock-runtime.us-east-1.amazonaws.com";
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });

  test("rejects invalid profilePreference", () => {
    const bad = structuredClone(VALID_RAW);
    (bad as { profilePreference: string }).profilePreference = "sometimes";
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });

  test("rejects refreshIntervalMinutes out of [1,1440]", () => {
    const tooBig = structuredClone(VALID_RAW);
    tooBig.refreshIntervalMinutes = 600000;
    expect(() => validateConfig(tooBig)).toThrow(ConfigError);
    const zero = structuredClone(VALID_RAW);
    zero.refreshIntervalMinutes = 0;
    expect(() => validateConfig(zero)).toThrow(ConfigError);
  });

  test("rejects a credentialed external provider on http:// (non-localhost)", () => {
    const bad = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    bad.providers.insecure = {
      type: "openai",
      credential: "sk-secret",
      auth: "bearer",
      baseUrl: "http://api.example.com/v1",
      countTokens: false,
      modelsUrl: "http://api.example.com/v1/models",
    };
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });

  test("accepts an external provider on https://", () => {
    const ok = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    ok.providers.deepseek = {
      type: "anthropic",
      credential: "sk-secret",
      auth: "x-api-key",
      baseUrl: "https://api.deepseek.com/anthropic",
      countTokens: true,
      modelsUrl: "https://api.deepseek.com/v1/models",
    };
    const cfg = validateConfig(ok);
    expect(cfg.providers.external.deepseek?.baseUrl).toBe("https://api.deepseek.com/anthropic");
  });

  test("accepts a host-templated provider when all placeholders resolve (Task 34)", () => {
    const ok = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    ok.providers.alibaba = {
      type: "anthropic",
      credential: "sk-secret",
      auth: "x-api-key",
      hostTemplate: "{workspaceId}.{region}.maas.aliyuncs.com",
      workspaceId: "ws-123",
      region: "eu-central-1",
      basePath: "/apps/anthropic",
      countTokens: true,
      modelsUrl: "https://ws-123.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
    };
    const cfg = validateConfig(ok);
    expect(cfg.providers.external.alibaba?.hostTemplate).toBe(
      "{workspaceId}.{region}.maas.aliyuncs.com",
    );
  });

  test("rejects a hostTemplate whose {region} placeholder has no value (Task 34)", () => {
    const bad = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    bad.providers.alibaba = {
      type: "anthropic",
      credential: "sk-secret",
      auth: "x-api-key",
      hostTemplate: "{workspaceId}.{region}.maas.aliyuncs.com",
      workspaceId: "ws-123",
      // region intentionally omitted -> {region} would substitute to ""
      countTokens: true,
      modelsUrl: "https://ws-123.maas.aliyuncs.com/compatible-mode/v1/models",
    };
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });

  test("rejects a hostTemplate with an unknown placeholder (Task 34)", () => {
    const bad = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    bad.providers.alibaba = {
      type: "anthropic",
      credential: "sk-secret",
      auth: "x-api-key",
      hostTemplate: "{workspaceId}.{zone}.maas.aliyuncs.com",
      workspaceId: "ws-123",
      region: "eu-central-1",
      countTokens: true,
      modelsUrl: "https://ws-123.maas.aliyuncs.com/compatible-mode/v1/models",
    };
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });

  test("accepts a config with no bedrock provider (external-only)", () => {
    const raw = structuredClone(VALID_RAW);
    (raw.providers as { bedrock?: unknown }).bedrock = undefined;
    const cfg = validateConfig(raw);
    expect(cfg.providers.bedrock).toBeUndefined();
  });

  test("accepts an empty bedrock credential (bedrock disabled)", () => {
    const raw = structuredClone(VALID_RAW);
    raw.providers.bedrock.credential = "";
    const cfg = validateConfig(raw);
    expect(cfg.providers.bedrock?.credential).toBe("");
  });

  test("accepts an empty external credential (provider skipped until key set)", () => {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      credential: "",
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      countTokens: true,
      modelsUrl: "https://api.z.ai/api/paas/v4/models",
    };
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.zai?.credential).toBe("");
    expect(cfg.providers.external.zai?.credentials).toEqual([]);
    // Empty pool = missing info: the provider deactivates with a reason.
    expect(cfg.providers.external.zai?.inactiveReason).toContain("credential pool is empty");
  });

  test("flat credential normalizes to a one-entry pool labeled default", () => {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      credential: "zai-key",
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      countTokens: true,
      modelsUrl: "https://api.z.ai/api/paas/v4/models",
    };
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.zai?.credentials).toEqual([
      { credential: "zai-key", label: "default" },
    ]);
    expect(cfg.providers.external.zai?.credential).toBe("zai-key");
    expect(cfg.providers.external.zai?.inactiveReason).toBeUndefined();
  });

  test("a credentials array wins over a flat credential; empty entries filtered; labels + names kept", () => {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      credential: "flat-ignored",
      credentials: [
        { credential: "", label: "unset-env-ref" },
        { credential: "primary-key", label: "primary", name: "Chimera Developer 2" },
        { credential: "secondary-key", name: "" },
      ],
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      countTokens: true,
      modelsUrl: "https://api.z.ai/api/paas/v4/models",
    };
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.zai?.credentials).toEqual([
      { credential: "primary-key", label: "primary", name: "Chimera Developer 2" },
      { credential: "secondary-key" },
    ]);
    expect(cfg.providers.external.zai?.credential).toBe("primary-key");
  });

  test("non-string / malformed credential pool entries fail fast (structural)", () => {
    const providerWith = (credentials: unknown) => {
      const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
        providers: Record<string, unknown>;
      };
      raw.providers.zai = {
        type: "anthropic",
        credentials,
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/anthropic",
        countTokens: true,
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
      };
      return raw;
    };
    expect(() => validateConfig(providerWith("not-an-array"))).toThrow(
      /credentials must be an array/,
    );
    expect(() => validateConfig(providerWith([{ credential: 42 }]))).toThrow(
      /credentials\[0\]\.credential must be a string/,
    );
    expect(() => validateConfig(providerWith(["not-a-record"]))).toThrow(
      /credentials\[0\] must be an object/,
    );
    // Empty string stays missing-info (provider deactivated), not fatal.
    expect(
      validateConfig(providerWith([{ credential: "" }])).providers.external.zai?.credentials,
    ).toEqual([]);
  });

  test("a provider with NO credential field at all is inactive, not fatal (pool-only shape)", () => {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      countTokens: true,
      modelsUrl: "https://api.z.ai/api/paas/v4/models",
    };
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.zai?.credentials).toEqual([]);
    expect(cfg.providers.external.zai?.inactiveReason).toContain("credential pool is empty");
  });

  test("an entirely-empty credentials array deactivates the provider", () => {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      credentials: [{ credential: "" }, { credential: "" }],
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      countTokens: true,
      modelsUrl: "https://api.z.ai/api/paas/v4/models",
    };
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.zai?.credentials).toEqual([]);
    expect(cfg.providers.external.zai?.inactiveReason).toContain("credential pool is empty");
  });

  test("hostTemplate with an EMPTY workspaceId deactivates the provider (not fatal)", () => {
    // The fork-port scenario: ${DASHSCOPE_WORKSPACE_ID_INTL} resolved empty.
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.alibaba = {
      type: "anthropic",
      credential: "sk-secret",
      auth: "x-api-key",
      hostTemplate: "{workspaceId}.{region}.maas.aliyuncs.com",
      workspaceId: "",
      region: "ap-southeast-1",
      basePath: "/apps/anthropic",
      countTokens: true,
      modelsUrl: "https://.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models",
    };
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.alibaba?.inactiveReason).toContain("workspaceId is empty");
  });

  test("empty modelsUrl deactivates the provider (not fatal)", () => {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      credential: "sk-secret",
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      countTokens: true,
      modelsUrl: "",
    };
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.zai?.inactiveReason).toContain("modelsUrl is empty");
  });

  test("an incoming inactiveReason field is ignored (computed, never trusted)", () => {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      credential: "sk-secret",
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      countTokens: true,
      modelsUrl: "https://api.z.ai/api/paas/v4/models",
      inactiveReason: "attacker-supplied reason",
    };
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.zai?.inactiveReason).toBeUndefined();
  });
});

describe("validateConfig — multi-region providers", () => {
  const ALIBABA_REGIONS = {
    "ap-southeast-1": {
      hostTemplate: "dashscope-intl.aliyuncs.com",
      basePath: "/apps/anthropic",
      modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
      billingMode: "token-plan",
    },
    "eu-central-1": {
      hostTemplate: "{workspaceId}.eu-central-1.maas.aliyuncs.com",
      workspaceId: "ws-eu",
      credential: "sk-eu",
      modelsUrl: "https://ws-eu.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
      billingMode: "payg",
    },
  };

  /** Regions-only alibaba (no baseUrl, no provider-level modelsUrl). */
  function alibabaRaw(regions: unknown): Record<string, unknown> {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.alibaba = {
      type: "anthropic",
      credential: "sk-shared",
      auth: "x-api-key",
      countTokens: true,
      regions,
    };
    return raw;
  }

  test("regions map survives validateConfig with per-region fields intact", () => {
    // Regression: the return object used to drop `regions` entirely, making
    // the multi-region routing feature unreachable from a file-loaded config.
    const cfg = validateConfig(alibabaRaw(ALIBABA_REGIONS));
    const regions = cfg.providers.external.alibaba?.regions;
    expect(regions).toBeDefined();
    expect(Object.keys(regions ?? {})).toEqual(["ap-southeast-1", "eu-central-1"]);
    expect(regions?.["eu-central-1"]?.workspaceId).toBe("ws-eu");
    expect(regions?.["eu-central-1"]?.credential).toBe("sk-eu");
    expect(regions?.["ap-southeast-1"]?.billingMode).toBe("token-plan");
    expect(cfg.providers.external.alibaba?.inactiveReason).toBeUndefined();
  });

  test("regions-only provider (no baseUrl) validates — the documented multi-region shape", () => {
    const cfg = validateConfig(alibabaRaw(ALIBABA_REGIONS));
    expect(cfg.providers.external.alibaba?.baseUrl).toBe("");
    expect(cfg.providers.external.alibaba?.modelsUrl).toBe("");
    expect(cfg.providers.external.alibaba?.inactiveReason).toBeUndefined();
  });

  test("an inactive sibling region does not kill the active one", () => {
    const regions = {
      "ap-southeast-1": {
        hostTemplate: "dashscope-intl.aliyuncs.com",
        basePath: "/apps/anthropic",
        modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
      },
      // EU workspace vars unset: empty workspaceId deactivates only this region.
      "eu-central-1": {
        hostTemplate: "{workspaceId}.eu-central-1.maas.aliyuncs.com",
        workspaceId: "",
        credential: "sk-eu",
        modelsUrl: "https://.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
      },
    };
    const cfg = validateConfig(alibabaRaw(regions));
    const r = cfg.providers.external.alibaba?.regions;
    expect(r?.["ap-southeast-1"]?.inactiveReason).toBeUndefined();
    expect(r?.["eu-central-1"]?.inactiveReason).toContain("workspaceId is empty");
  });

  test("region with a bad billingMode stays fatal (structural)", () => {
    const regions = {
      "ap-southeast-1": {
        hostTemplate: "dashscope-intl.aliyuncs.com",
        modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
        billingMode: "subscription",
      },
    };
    expect(() => validateConfig(alibabaRaw(regions))).toThrow(ConfigError);
  });

  test("region with an empty modelsUrl deactivates only that region", () => {
    const regions = {
      "ap-southeast-1": {
        hostTemplate: "dashscope-intl.aliyuncs.com",
        modelsUrl: "",
      },
    };
    const cfg = validateConfig(alibabaRaw(regions));
    expect(cfg.providers.external.alibaba?.regions?.["ap-southeast-1"]?.inactiveReason).toContain(
      "modelsUrl is empty",
    );
  });

  test("region pool absent inherits the provider pool (no credentials field emitted)", () => {
    const cfg = validateConfig(alibabaRaw(ALIBABA_REGIONS));
    expect(
      cfg.providers.external.alibaba?.regions?.["ap-southeast-1"]?.credentials,
    ).toBeUndefined();
    expect(cfg.providers.external.alibaba?.regions?.["ap-southeast-1"]?.credential).toBeUndefined();
  });

  test("region-owned pool: flat normalizes, credentials array wins, empty deactivates region", () => {
    const regions = {
      "ap-southeast-1": {
        hostTemplate: "dashscope-intl.aliyuncs.com",
        modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
        credentials: [{ credential: "sg-key-1", label: "token-plan" }, { credential: "sg-key-2" }],
      },
      "eu-central-1": {
        hostTemplate: "{workspaceId}.eu-central-1.maas.aliyuncs.com",
        workspaceId: "ws-eu",
        modelsUrl: "https://ws-eu.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
        credential: "eu-flat-key",
      },
      "us-east-1": {
        hostTemplate: "{workspaceId}.us-east-1.maas.aliyuncs.com",
        workspaceId: "ws-us",
        modelsUrl: "https://ws-us.us-east-1.maas.aliyuncs.com/compatible-mode/v1/models",
        credentials: [{ credential: "" }],
      },
    };
    const cfg = validateConfig(alibabaRaw(regions));
    const r = cfg.providers.external.alibaba?.regions;
    expect(r?.["ap-southeast-1"]?.credentials).toEqual([
      { credential: "sg-key-1", label: "token-plan" },
      { credential: "sg-key-2" },
    ]);
    expect(r?.["ap-southeast-1"]?.credential).toBe("sg-key-1");
    expect(r?.["eu-central-1"]?.credentials).toEqual([
      { credential: "eu-flat-key", label: "default" },
    ]);
    expect(r?.["us-east-1"]?.inactiveReason).toContain("credential pool is empty");
  });
});

describe("validateConfig — virtualModels + maxFailoverAttempts", () => {
  const TIER_RAW = {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["k"] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {},
  };

  test("valid tier entries are preserved in config order", () => {
    const cfg = validateConfig({
      ...TIER_RAW,
      virtualModels: {
        "sonnet-like": ["zai.anthropic.global.glm-5.3", "bedrock.mantle.us.zai.glm-5"],
      },
    });
    expect(cfg.virtualModels).toEqual({
      "sonnet-like": ["zai.anthropic.global.glm-5.3", "bedrock.mantle.us.zai.glm-5"],
    });
  });

  test("unparseable / non-string / nested-virtual entries are dropped, not fatal", () => {
    const cfg = validateConfig({
      ...TIER_RAW,
      virtualModels: {
        "sonnet-like": [
          "zai.anthropic.global.glm-5.3",
          "not-a-canonical-id",
          42,
          "virtual.anthropic.global.haiku-like",
        ],
      },
    });
    expect(cfg.virtualModels).toEqual({ "sonnet-like": ["zai.anthropic.global.glm-5.3"] });
  });

  test("a tier left empty is dropped; an emptied block is omitted entirely", () => {
    expect(
      validateConfig({ ...TIER_RAW, virtualModels: { "sonnet-like": ["nope"] } }).virtualModels,
    ).toBeUndefined();
    expect(validateConfig({ ...TIER_RAW, virtualModels: {} }).virtualModels).toBeUndefined();
    expect(validateConfig(TIER_RAW).virtualModels).toBeUndefined();
  });

  test("maxFailoverAttempts defaults to 8 and validates [1, 16]", () => {
    expect(validateConfig(TIER_RAW).maxFailoverAttempts).toBe(8);
    expect(validateConfig({ ...TIER_RAW, maxFailoverAttempts: 2 }).maxFailoverAttempts).toBe(2);
    for (const bad of [0, -1, 1.5, "4", 17]) {
      expect(() => validateConfig({ ...TIER_RAW, maxFailoverAttempts: bad })).toThrow(ConfigError);
    }
  });
});

describe("region + host helpers", () => {
  const cfg = validateConfig(structuredClone(VALID_RAW));

  test("global prefix resolves to primary region", () => {
    expect(awsRegionForPrefix(cfg, "global")).toBe("us-east-1");
  });
  test("us/eu prefixes resolve to their region", () => {
    expect(awsRegionForPrefix(cfg, "us")).toBe("us-east-1");
    expect(awsRegionForPrefix(cfg, "eu")).toBe("eu-west-1");
  });
  test("unknown prefix throws", () => {
    expect(() => awsRegionForPrefix(cfg, "ap")).toThrow(ConfigError);
  });
  test("hostForRegion substitutes {region}", () => {
    expect(hostForRegion("bedrock-mantle.{region}.api.aws", "eu-west-1")).toBe(
      "bedrock-mantle.eu-west-1.api.aws",
    );
  });
});

describe("loadConfig (JSONC + env interpolation)", () => {
  test("loads example config with env vars set", async () => {
    const cfg = await loadConfig("config.example.jsonc", {
      PROXY_INBOUND_KEY_FILE: "secrets/proxy_inbound_key",
      BEDROCK_API_KEY: "bedrock-api-key-abc",
    });
    expect(cfg.inboundAuth.keys[0]?.secret).toEqual({
      kind: "file",
      path: "secrets/proxy_inbound_key",
    });
    expect(cfg.providers.bedrock?.credential).toBe("bedrock-api-key-abc");
    expect(cfg.primaryRegion).toBe("us");
  });

  test("example config loads with NO provider keys (bedrock + zai skipped, not fatal)", async () => {
    // The fresh-clone path: only the inbound key exists. ${VAR:-} defaults make
    // the unset provider keys resolve empty instead of failing the config.
    const cfg = await loadConfig("config.example.jsonc", {
      PROXY_INBOUND_KEY_FILE: "secrets/proxy_inbound_key",
    });
    expect(cfg.providers.bedrock?.credential).toBe("");
    expect(cfg.providers.external.zai?.credential).toBe("");
  });

  test("example config with NO env boots: ephemeral inbound key + warnings, no crash", async () => {
    // The zero-env scenario: the bare ${PROXY_INBOUND_KEY_FILE} ref is an env
    // ref whose env var is missing, so it cannot resolve -> an ephemeral key is
    // minted; ${VAR:-} provider creds resolve empty. No crash.
    const cfg = await loadConfig("config.example.jsonc", {});
    expect(cfg.inboundAuth.ephemeralKey).toBe(true);
    expect(cfg.inboundAuth.keys[0]?.label).toBe("ephemeral");
    const secret = cfg.inboundAuth.keys[0]?.secret;
    expect(secret?.kind === "literal" ? secret.value : "").toMatch(/^ccpp-ephemeral-[0-9a-f]{32}$/);
    expect(cfg.providers.bedrock?.credential).toBe("");
    expect(cfg.loadWarnings).toEqual([
      "secret_env_missing:PROXY_INBOUND_KEY_FILE",
      "secret_env_missing:ADMIN_KEY_FILE",
      "admin_keys_unusable:ADMIN_KEY_FILE",
    ]);
  });

  test("missing file throws ConfigError", async () => {
    await expect(loadConfig("nope.jsonc", {})).rejects.toThrow(ConfigError);
  });
});

// zaiWire (z.ai OpenAI-wire controls): model regex sources validated at load,
// preserved verbatim through serialization.
describe("validateConfig — zaiWire", () => {
  const ZAI_RAW = {
    ...structuredClone(VALID_RAW),
    providers: {
      bedrock: VALID_RAW.providers.bedrock,
      zai: {
        type: "openai",
        credential: "k",
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/paas/v4",
        countTokens: false,
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
        zaiWire: {
          forcedThinkingModels: ["^glm-4\\.7(?![\\d])", "^glm-5\\.3(?![\\d])"],
          reasoningEffortModels: ["^glm-5\\.[2-9]", "^glm-[6-9]"],
        },
      },
    },
  };

  test("parses the regex lists and round-trips them verbatim", () => {
    const cfg = validateConfig(structuredClone(ZAI_RAW));
    const zai = cfg.providers.external.zai;
    expect(zai?.zaiWire?.forcedThinkingModels).toEqual([
      "^glm-4\\.7(?![\\d])",
      "^glm-5\\.3(?![\\d])",
    ]);
    const round = serializeConfig(cfg);
    const zaiRound = (round.providers as Record<string, { zaiWire?: unknown }>).zai;
    expect(zaiRound?.zaiWire).toEqual(cfg.providers.external.zai?.zaiWire);
    // A re-validation of the serialized form accepts it unchanged.
    const cfg2 = validateConfig(structuredClone(round));
    expect(cfg2.providers.external.zai?.zaiWire ?? null).toEqual(zai?.zaiWire ?? null);
  });

  test("an empty zaiWire block defaults both lists to []", () => {
    const raw = structuredClone(ZAI_RAW);
    (raw.providers as { zai: { zaiWire: unknown } }).zai.zaiWire = {};
    const cfg = validateConfig(raw);
    expect(cfg.providers.external.zai?.zaiWire).toEqual({
      forcedThinkingModels: [],
      reasoningEffortModels: [],
    });
  });

  test("an invalid regex fails fast (ConfigError names the path)", () => {
    const raw = structuredClone(ZAI_RAW);
    (
      raw.providers as { zai: { zaiWire: { forcedThinkingModels: string[] } } }
    ).zai.zaiWire.forcedThinkingModels = ["([unclosed"];
    expect(() => validateConfig(raw)).toThrow(/zaiWire\.forcedThinkingModels/);
  });

  test("a non-array list is a structural error", () => {
    const raw = structuredClone(ZAI_RAW);
    (
      raw.providers as unknown as { zai: { zaiWire: { reasoningEffortModels: number } } }
    ).zai.zaiWire.reasoningEffortModels = 7;
    expect(() => validateConfig(raw)).toThrow(ConfigError);
  });
});

// Per-type provider switches (countTokens / strictTools): asserted as booleans
// the same way accountScoped is, so a quoted "true" fails fast instead of
// validating and silently disabling the feature.
describe("validateConfig — boolean provider flags fail fast on a non-boolean type", () => {
  function providerRaw(extra: Record<string, unknown>) {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      credential: "k",
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      modelsUrl: "https://api.z.ai/api/paas/v4/models",
      ...extra,
    };
    return raw;
  }

  test('a quoted countTokens ("true") is a structural error, not a silent disable', () => {
    expect(() => validateConfig(providerRaw({ countTokens: "true" }))).toThrow(
      /countTokens must be a boolean/,
    );
  });

  test('a quoted strictTools ("true") is a structural error', () => {
    expect(() => validateConfig(providerRaw({ strictTools: "true" }))).toThrow(
      /strictTools must be a boolean/,
    );
  });

  test("passthrough flags fail fast on non-boolean; true is kept, false omitted", () => {
    expect(() => validateConfig(providerRaw({ passthroughOutputConfig: "true" }))).toThrow(
      /passthroughOutputConfig must be a boolean/,
    );
    expect(() => validateConfig(providerRaw({ mapThinkingDisabledToLow: 1 }))).toThrow(
      /mapThinkingDisabledToLow must be a boolean/,
    );
    const real = validateConfig(
      providerRaw({ passthroughOutputConfig: true, mapThinkingDisabledToLow: true }),
    );
    expect(real.providers.external.zai?.passthroughOutputConfig).toBe(true);
    expect(real.providers.external.zai?.mapThinkingDisabledToLow).toBe(true);
    const falsy = validateConfig(
      providerRaw({ passthroughOutputConfig: false, mapThinkingDisabledToLow: false }),
    );
    expect(falsy.providers.external.zai?.passthroughOutputConfig).toBeUndefined();
    expect(falsy.providers.external.zai?.mapThinkingDisabledToLow).toBeUndefined();
    expect(() => validateConfig(providerRaw({ sanitizeUnsupportedServerTools: "yes" }))).toThrow(
      /sanitizeUnsupportedServerTools must be a boolean/,
    );
    const sanitized = validateConfig(providerRaw({ sanitizeUnsupportedServerTools: true }));
    expect(sanitized.providers.external.zai?.sanitizeUnsupportedServerTools).toBe(true);
    const sanitizedFalsy = validateConfig(providerRaw({ sanitizeUnsupportedServerTools: false }));
    expect(sanitizedFalsy.providers.external.zai?.sanitizeUnsupportedServerTools).toBeUndefined();
  });

  test("absent and real booleans still validate (strictTools omitted when falsy)", () => {
    const absent = validateConfig(providerRaw({}));
    expect(absent.providers.external.zai?.countTokens).toBe(false);
    expect(absent.providers.external.zai?.strictTools).toBeUndefined();

    const real = validateConfig(providerRaw({ countTokens: true, strictTools: true }));
    expect(real.providers.external.zai?.countTokens).toBe(true);
    expect(real.providers.external.zai?.strictTools).toBe(true);

    // A false strictTools validates but is OMITTED from the result (optional
    // field, omit-if-absent shape preserved).
    const falsy = validateConfig(providerRaw({ countTokens: false, strictTools: false }));
    expect(falsy.providers.external.zai?.strictTools).toBeUndefined();
  });
});

// A field read by only one provider `type` (router.ts wires each per-type)
// validates on the wrong type but is NEVER read. loadConfig reports it as a
// non-fatal load warning (surfaced in /status.json, /api/config/status, doctor)
// so an operator does not believe a feature is on when it never runs.
describe("loadConfig — misplaced per-type provider fields warn (non-fatal)", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccpp-misplaced-"));
    path = join(dir, "config.local.jsonc");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeProviders(providersJson: string): void {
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
        "providers": { ${providersJson} }
      }`,
    );
  }

  test('zaiWire on a type "anthropic" provider warns (names field + provider)', async () => {
    writeProviders(`"anthropicp": {
      "type": "anthropic",
      "credential": "k",
      "auth": "bearer",
      "baseUrl": "https://api.example.com/anthropic",
      "countTokens": true,
      "modelsUrl": "https://api.example.com/v1/models",
      "zaiWire": { "forcedThinkingModels": ["^glm-5"], "reasoningEffortModels": ["^glm-5"] }
    }`);
    const cfg = await loadConfig(path, {});
    const warnings = cfg.loadWarnings ?? [];
    const zaiWireWarning = warnings.find((w) => w.includes("providers.anthropicp.zaiWire"));
    expect(zaiWireWarning).toBeDefined();
    expect(zaiWireWarning).toContain('type "anthropic"');
    expect(zaiWireWarning).toContain('only read for type "openai"');
  });

  test('zaiWire on a type "openai" provider does NOT warn', async () => {
    writeProviders(`"zai": {
      "type": "openai",
      "credential": "k",
      "auth": "bearer",
      "baseUrl": "https://api.z.ai/api/paas/v4",
      "countTokens": false,
      "modelsUrl": "https://api.z.ai/api/paas/v4/models",
      "zaiWire": { "forcedThinkingModels": ["^glm-5"], "reasoningEffortModels": ["^glm-5"] }
    }`);
    const cfg = await loadConfig(path, {});
    expect(cfg.loadWarnings).toBeUndefined();
  });

  test('countTokens: true on a type "openai" provider warns', async () => {
    writeProviders(`"oa": {
      "type": "openai",
      "credential": "k",
      "auth": "bearer",
      "baseUrl": "https://api.example.com/v1",
      "countTokens": true,
      "modelsUrl": "https://api.example.com/v1/models"
    }`);
    const cfg = await loadConfig(path, {});
    expect((cfg.loadWarnings ?? []).some((w) => w.includes("providers.oa.countTokens"))).toBe(true);
  });

  test('strictTools on a type "anthropic" provider warns', async () => {
    writeProviders(`"anthropicp": {
      "type": "anthropic",
      "credential": "k",
      "auth": "bearer",
      "baseUrl": "https://api.example.com/anthropic",
      "countTokens": true,
      "modelsUrl": "https://api.example.com/v1/models",
      "strictTools": true
    }`);
    const cfg = await loadConfig(path, {});
    expect(
      (cfg.loadWarnings ?? []).some((w) => w.includes("providers.anthropicp.strictTools")),
    ).toBe(true);
  });

  test('passthroughOutputConfig / mapThinkingDisabledToLow on type "openai" warn', async () => {
    writeProviders(`"oa": {
      "type": "openai",
      "credential": "k",
      "auth": "bearer",
      "baseUrl": "https://api.example.com/v1",
      "modelsUrl": "https://api.example.com/v1/models",
      "passthroughOutputConfig": true,
      "mapThinkingDisabledToLow": true,
      "sanitizeUnsupportedServerTools": true
    }`);
    const cfg = await loadConfig(path, {});
    const warnings = cfg.loadWarnings ?? [];
    expect(warnings.some((w) => w.includes("providers.oa.passthroughOutputConfig"))).toBe(true);
    expect(warnings.some((w) => w.includes("providers.oa.mapThinkingDisabledToLow"))).toBe(true);
    expect(warnings.some((w) => w.includes("providers.oa.sanitizeUnsupportedServerTools"))).toBe(
      true,
    );
  });

  test('both passthrough flags on type "anthropic" produce no warning', async () => {
    writeProviders(`"meta": {
      "type": "anthropic",
      "credential": "k",
      "auth": "x-api-key",
      "baseUrl": "https://api.meta.ai",
      "countTokens": true,
      "passthroughOutputConfig": true,
      "mapThinkingDisabledToLow": true,
      "modelsUrl": "https://api.meta.ai/v1/models"
    }`);
    const cfg = await loadConfig(path, {});
    expect(cfg.loadWarnings).toBeUndefined();
  });

  test("mapThinkingDisabledToLow without passthroughOutputConfig on anthropic warns", async () => {
    writeProviders(`"meta": {
      "type": "anthropic",
      "credential": "k",
      "auth": "x-api-key",
      "baseUrl": "https://api.meta.ai",
      "countTokens": true,
      "mapThinkingDisabledToLow": true,
      "modelsUrl": "https://api.meta.ai/v1/models"
    }`);
    const cfg = await loadConfig(path, {});
    const warnings = cfg.loadWarnings ?? [];
    const warning = warnings.find((w) => w.includes("providers.meta.mapThinkingDisabledToLow"));
    expect(warning).toBeDefined();
    expect(warning).toContain("passthroughOutputConfig");
    // The field still validates (non-fatal) but is visibly ignored.
    expect(cfg.providers.external.meta?.mapThinkingDisabledToLow).toBe(true);
  });

  test("a well-typed provider produces no warning (loadWarnings undefined)", async () => {
    writeProviders(`"zai": {
      "type": "anthropic",
      "credential": "k",
      "auth": "bearer",
      "baseUrl": "https://api.z.ai/api/anthropic",
      "countTokens": true,
      "modelsUrl": "https://api.z.ai/api/paas/v4/models"
    }`);
    const cfg = await loadConfig(path, {});
    expect(cfg.loadWarnings).toBeUndefined();
  });

  test("defaultOutputConfigEffort without passthroughOutputConfig warns", async () => {
    writeProviders(`"meta": {
      "type": "anthropic",
      "credential": "k",
      "auth": "x-api-key",
      "baseUrl": "https://api.meta.ai",
      "countTokens": true,
      "defaultOutputConfigEffort": "high",
      "modelsUrl": "https://api.meta.ai/v1/models"
    }`);
    const cfg = await loadConfig(path, {});
    const warnings = cfg.loadWarnings ?? [];
    expect(warnings.some((w) => w.includes("providers.meta.defaultOutputConfigEffort"))).toBe(true);
    expect(warnings.some((w) => w.includes("passthroughOutputConfig"))).toBe(true);
  });

  test('defaultOutputConfigEffort on a type "openai" provider warns', async () => {
    writeProviders(`"oa": {
      "type": "openai",
      "credential": "k",
      "auth": "bearer",
      "baseUrl": "https://api.example.com/v1",
      "passthroughOutputConfig": true,
      "defaultOutputConfigEffort": "low",
      "modelsUrl": "https://api.example.com/v1/models"
    }`);
    const cfg = await loadConfig(path, {});
    expect(
      (cfg.loadWarnings ?? []).some((w) => w.includes("providers.oa.defaultOutputConfigEffort")),
    ).toBe(true);
  });

  test("defaultOutputConfigEffort with passthroughOutputConfig on anthropic produces no warning", async () => {
    writeProviders(`"meta": {
      "type": "anthropic",
      "credential": "k",
      "auth": "x-api-key",
      "baseUrl": "https://api.meta.ai",
      "countTokens": true,
      "passthroughOutputConfig": true,
      "defaultOutputConfigEffort": "xhigh",
      "modelsUrl": "https://api.meta.ai/v1/models"
    }`);
    const cfg = await loadConfig(path, {});
    expect(cfg.loadWarnings).toBeUndefined();
    expect(cfg.providers.external.meta?.defaultOutputConfigEffort).toBe("xhigh");
  });
});

function rawWithProvider(provider: Record<string, unknown>): Record<string, unknown> {
  const raw = structuredClone(VALID_RAW) as { providers: Record<string, unknown> };
  raw.providers = { p: provider };
  return raw;
}

const META_LIKE_PROVIDER = {
  type: "anthropic",
  credential: "k",
  auth: "x-api-key",
  baseUrl: "https://api.meta.ai",
  countTokens: true,
  passthroughOutputConfig: true,
  modelsUrl: "https://api.meta.ai/v1/models",
};

describe("validateConfig — defaultOutputConfigEffort", () => {
  test("accepts each ladder value and preserves it", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
      const cfg = validateConfig(
        rawWithProvider({ ...META_LIKE_PROVIDER, defaultOutputConfigEffort: effort }),
      );
      expect(cfg.providers.external.p?.defaultOutputConfigEffort).toBe(effort);
    }
  });

  test("absent field stays absent on the validated provider", () => {
    const cfg = validateConfig(rawWithProvider({ ...META_LIKE_PROVIDER }));
    expect(cfg.providers.external.p?.defaultOutputConfigEffort).toBeUndefined();
  });

  test("rejects values outside the ladder (incl. minimal) and non-strings", () => {
    for (const bad of ["minimal", "ultra", "", 3, true, null]) {
      expect(() =>
        validateConfig(rawWithProvider({ ...META_LIKE_PROVIDER, defaultOutputConfigEffort: bad })),
      ).toThrow(ConfigError);
    }
  });
});

describe("validateConfig — prototype-pollution hardening", () => {
  function setOwn(target: object, key: string, value: unknown): void {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  test("dangerous provider/region/tier/candidate keys are rejected", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const providersRaw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
        providers: Record<string, unknown>;
      };
      setOwn(providersRaw.providers, key, {
        type: "anthropic",
        credential: "k",
        auth: "bearer",
        baseUrl: "https://api.example.com",
        countTokens: false,
        modelsUrl: "https://api.example.com/models",
      });
      expect(() => validateConfig(providersRaw)).toThrow(/reserved prototype property name/);

      const regionsRaw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
        providers: Record<string, unknown>;
      };
      const regions = { "eu-central-1": { modelsUrl: "https://eu.example.com/v1/models" } };
      setOwn(regions, key, { modelsUrl: "https://eu.example.com/v1/models" });
      regionsRaw.providers.alibaba = {
        type: "anthropic",
        credential: "k",
        auth: "bearer",
        countTokens: false,
        regions,
      };
      expect(() => validateConfig(regionsRaw)).toThrow(/reserved prototype property name/);

      const virtualRaw: Record<string, unknown> = {
        ...structuredClone(VALID_RAW),
        virtualModels: {},
      };
      setOwn(virtualRaw.virtualModels as object, key, ["zai.anthropic.global.glm-5.3"]);
      expect(() => validateConfig(virtualRaw)).toThrow(/reserved prototype property name/);

      const expTierRaw: Record<string, unknown> = {
        ...structuredClone(VALID_RAW),
        virtualModels: { "sonnet-like": ["zai.anthropic.global.glm-5.3"] },
        experiments: {},
      };
      setOwn(expTierRaw.experiments as object, key, { "zai.anthropic.global.glm-5.3": 1 });
      expect(() => validateConfig(expTierRaw)).toThrow(/reserved prototype property name/);

      const expCandidateRaw: Record<string, unknown> = {
        ...structuredClone(VALID_RAW),
        virtualModels: { "sonnet-like": ["zai.anthropic.global.glm-5.3"] },
        experiments: { "sonnet-like": {} },
      };
      setOwn(
        (expCandidateRaw.experiments as Record<string, object>)["sonnet-like"] as object,
        key,
        1,
      );
      expect(() => validateConfig(expCandidateRaw)).toThrow(/reserved prototype property name/);
    }
  });

  test("validated provider/region/tier maps use null prototypes", () => {
    const raw = structuredClone(VALID_RAW) as typeof VALID_RAW & {
      providers: Record<string, unknown>;
    };
    raw.providers.zai = {
      type: "anthropic",
      credential: "k",
      auth: "bearer",
      baseUrl: "https://api.z.ai/api/anthropic",
      countTokens: true,
      modelsUrl: "https://api.z.ai/api/paas/v4/models",
      regions: {
        "eu-central-1": { modelsUrl: "https://eu.example.com/v1/models" },
      },
    };
    const cfg = validateConfig({
      ...raw,
      virtualModels: { "sonnet-like": ["zai.anthropic.global.glm-5.3"] },
      experiments: { "sonnet-like": { "zai.anthropic.global.glm-5.3": 1 } },
    });
    expect(Object.getPrototypeOf(cfg.providers.external)).toBeNull();
    expect(Object.getPrototypeOf(cfg.providers.external.zai?.regions)).toBeNull();
    expect(Object.getPrototypeOf(cfg.virtualModels)).toBeNull();
    expect(Object.getPrototypeOf(cfg.experiments)).toBeNull();
    expect(Object.getPrototypeOf(cfg.experiments?.["sonnet-like"])).toBeNull();
  });

  test("hostTemplate placeholders named like Object.prototype members are unknown", () => {
    for (const placeholder of ["constructor", "toString", "__proto__"]) {
      const raw = rawWithProvider({
        ...META_LIKE_PROVIDER,
        hostTemplate: `{${placeholder}}.example.com`,
        workspaceId: "ws",
      });
      expect(() => validateConfig(raw)).toThrow(/unknown placeholder/);
    }
  });
});

describe("validateConfig — regex safety bounds", () => {
  test("zaiWire and contextWindows reject over-long patterns", () => {
    const long = `^${"a".repeat(MAX_REGEX_PATTERN_LENGTH)}$`;
    const zaiRaw = rawWithProvider({
      ...META_LIKE_PROVIDER,
      type: "openai",
      passthroughOutputConfig: undefined,
      zaiWire: { forcedThinkingModels: [long], reasoningEffortModels: [] },
    });
    expect(() => validateConfig(zaiRaw)).toThrow(/too long/);
    const cwRaw = rawWithProvider({
      ...META_LIKE_PROVIDER,
      contextWindows: [{ pattern: long, tokens: 10 }],
    });
    expect(() => validateConfig(cwRaw)).toThrow(/too long/);
  });

  test("nested-quantifier patterns are rejected; safe nested shapes pass", () => {
    for (const unsafe of ["(a+)+$", "(?:a*)*", "(a{1,2})+", "(?:[a-z]+)+"]) {
      const zaiRaw = rawWithProvider({
        ...META_LIKE_PROVIDER,
        type: "openai",
        passthroughOutputConfig: undefined,
        zaiWire: { forcedThinkingModels: [unsafe], reasoningEffortModels: [] },
      });
      expect(() => validateConfig(zaiRaw)).toThrow(/nested quantifiers/);
      const cwRaw = rawWithProvider({
        ...META_LIKE_PROVIDER,
        contextWindows: [{ pattern: unsafe, tokens: 10 }],
      });
      expect(() => validateConfig(cwRaw)).toThrow(/nested quantifiers/);
    }
    for (const safe of ["^glm-5\\.[2-9]", "^(?:ab)+$", "^[a-z+]+$", "^\\(a+\\)$", "^(a|b)+$"]) {
      const cwRaw = rawWithProvider({
        ...META_LIKE_PROVIDER,
        contextWindows: [{ pattern: safe, tokens: 10 }],
      });
      expect(validateConfig(cwRaw).providers.external.p?.contextWindows).toEqual([
        { pattern: safe, tokens: 10 },
      ]);
    }
  });
});

describe("validateConfig — optional structural strings fail fast", () => {
  test("provider-level hostTemplate/basePath/workspaceId/region non-strings throw", () => {
    for (const [field, value] of [
      ["hostTemplate", 42],
      ["basePath", 7],
      ["workspaceId", true],
      ["region", []],
    ] as const) {
      expect(() =>
        validateConfig(rawWithProvider({ ...META_LIKE_PROVIDER, [field]: value })),
      ).toThrow(new RegExp(`${field} must be a string`));
    }
  });

  test("region-level hostTemplate/basePath/workspaceId/region non-strings throw", () => {
    for (const [field, value] of [
      ["hostTemplate", 42],
      ["basePath", 7],
      ["workspaceId", true],
      ["region", []],
    ] as const) {
      const raw = rawWithProvider({
        type: "anthropic",
        credential: "k",
        auth: "bearer",
        countTokens: false,
        regions: {
          "eu-central-1": {
            modelsUrl: "https://eu.example.com/v1/models",
            [field]: value,
          },
        },
      });
      expect(() => validateConfig(raw)).toThrow(new RegExp(`${field} must be a string`));
    }
  });
});

describe("validateConfig — boolean / object type asserts", () => {
  test("servingChangePing: absent/false/true pass, non-boolean throws", () => {
    expect(validateConfig(structuredClone(VALID_RAW)).servingChangePing).toBe(false);
    expect(
      validateConfig({ ...structuredClone(VALID_RAW), servingChangePing: true }).servingChangePing,
    ).toBe(true);
    expect(
      validateConfig({ ...structuredClone(VALID_RAW), servingChangePing: false }).servingChangePing,
    ).toBe(false);
    expect(() =>
      validateConfig({ ...structuredClone(VALID_RAW), servingChangePing: "yes" }),
    ).toThrow(/servingChangePing must be a boolean/);
  });

  test("chatPage.enabled: absent/boolean pass, wrong type or non-object throws", () => {
    expect(validateConfig(structuredClone(VALID_RAW)).chatPage).toEqual({ enabled: false });
    expect(
      validateConfig({ ...structuredClone(VALID_RAW), chatPage: { enabled: true } }).chatPage,
    ).toEqual({ enabled: true });
    expect(
      validateConfig({ ...structuredClone(VALID_RAW), chatPage: { enabled: false } }).chatPage,
    ).toEqual({ enabled: false });
    expect(() =>
      validateConfig({ ...structuredClone(VALID_RAW), chatPage: { enabled: "yes" } }),
    ).toThrow(/chatPage\.enabled must be a boolean/);
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), chatPage: "yes" })).toThrow(
      /chatPage must be an object/,
    );
  });

  test("logging.enabled: boolean passes, wrong type or non-object throws", () => {
    expect(
      validateConfig({ ...structuredClone(VALID_RAW), logging: { enabled: true } }).logging.enabled,
    ).toBe(true);
    expect(
      validateConfig({ ...structuredClone(VALID_RAW), logging: { enabled: false } }).logging
        .enabled,
    ).toBe(false);
    expect(() =>
      validateConfig({ ...structuredClone(VALID_RAW), logging: { enabled: "true" } }),
    ).toThrow(/logging\.enabled must be a boolean/);
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), logging: "on" })).toThrow(
      /logging must be an object/,
    );
  });
});

describe("validateConfig — external URL scheme/loopback alignment", () => {
  test("malformed URLs and non-https/non-loopback-http schemes fail fast", () => {
    for (const bad of ["ftp://api.example.com", "not a url", "http://api.example.com"]) {
      expect(() =>
        validateConfig(rawWithProvider({ ...META_LIKE_PROVIDER, baseUrl: bad })),
      ).toThrow(ConfigError);
      expect(() =>
        validateConfig(rawWithProvider({ ...META_LIKE_PROVIDER, modelsUrl: bad })),
      ).toThrow(ConfigError);
    }
  });

  test("explicit loopback forms accepted by validation are accepted by the runtime guard", () => {
    for (const url of ["http://localhost:9000", "http://127.0.0.1:9000", "http://[::1]:9000"]) {
      const cfg = validateConfig(
        rawWithProvider({ ...META_LIKE_PROVIDER, baseUrl: url, modelsUrl: `${url}/models` }),
      );
      expect(cfg.providers.external.p?.baseUrl).toBe(url);
      // The runtime SSRF guard agrees with validation on every accepted form.
      expect(() => assertSafeExternalOrigin(url)).not.toThrow();
    }
  });

  test("leading-dot degraded modelsUrl still loads while the provider is inactive", () => {
    const degraded = validateConfig(
      rawWithProvider({
        ...META_LIKE_PROVIDER,
        hostTemplate: "{workspaceId}.{region}.maas.aliyuncs.com",
        workspaceId: "",
        region: "eu-central-1",
        modelsUrl: "https://.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
      }),
    );
    expect(degraded.providers.external.p?.inactiveReason).toContain("workspaceId is empty");
  });
});

describe("validateConfig — tokenOptimization", () => {
  test("absent block stays absent (disabled by omission)", () => {
    const cfg = validateConfig(structuredClone(VALID_RAW));
    expect(cfg.tokenOptimization).toBeUndefined();
  });

  test("enabled block fills unspecified fields with the documented defaults", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      tokenOptimization: { enabled: true },
    });
    expect(cfg.tokenOptimization).toEqual({
      enabled: true,
      compactAboveTokens: 150_000,
      keepRecentAssistantTurns: 2,
      pruneOldToolResults: true,
      maxOldToolResultChars: 2_000,
      stripOldThinking: true,
    });
  });

  test("honors explicit values (including zero keep / zero cap)", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      tokenOptimization: {
        enabled: true,
        compactAboveTokens: 10,
        keepRecentAssistantTurns: 0,
        pruneOldToolResults: false,
        maxOldToolResultChars: 0,
        stripOldThinking: false,
      },
    });
    expect(cfg.tokenOptimization).toEqual({
      enabled: true,
      compactAboveTokens: 10,
      keepRecentAssistantTurns: 0,
      pruneOldToolResults: false,
      maxOldToolResultChars: 0,
      stripOldThinking: false,
    });
  });

  test("rejects wrong types, non-integers, and out-of-range numbers", () => {
    const badBlocks: unknown[] = [
      "yes",
      { enabled: "true" },
      { compactAboveTokens: 0 },
      { compactAboveTokens: -5 },
      { compactAboveTokens: 1.5 },
      { compactAboveTokens: "150000" },
      { keepRecentAssistantTurns: -1 },
      { keepRecentAssistantTurns: 2.5 },
      { maxOldToolResultChars: -1 },
      { pruneOldToolResults: 1 },
      { stripOldThinking: "no" },
    ];
    for (const block of badBlocks) {
      expect(() =>
        validateConfig({ ...structuredClone(VALID_RAW), tokenOptimization: block }),
      ).toThrow(ConfigError);
    }
  });

  test("serialize round-trips the block and the provider effort default", () => {
    const cfg = validateConfig({
      ...rawWithProvider({ ...META_LIKE_PROVIDER, defaultOutputConfigEffort: "high" }),
      tokenOptimization: { enabled: true, compactAboveTokens: 42 },
    });
    const out = serializeConfig(cfg);
    expect(out.tokenOptimization).toEqual({
      enabled: true,
      compactAboveTokens: 42,
      keepRecentAssistantTurns: 2,
      pruneOldToolResults: true,
      maxOldToolResultChars: 2_000,
      stripOldThinking: true,
    });
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers.p?.defaultOutputConfigEffort).toBe("high");
    // And the serialized form re-validates to the same values.
    const again = validateConfig(out);
    expect(again.tokenOptimization).toEqual(cfg.tokenOptimization);
    expect(again.providers.external.p?.defaultOutputConfigEffort).toBe("high");
  });

  test("serialize omits both fields when unset", () => {
    const cfg = validateConfig(rawWithProvider({ ...META_LIKE_PROVIDER }));
    const out = serializeConfig(cfg);
    expect("tokenOptimization" in out).toBe(false);
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect("defaultOutputConfigEffort" in (providers.p ?? {})).toBe(false);
  });

  test("A/B experiment weights: absent stays absent (no experiment, no serialize churn)", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      tokenOptimization: { enabled: true },
    });
    expect("experimentActiveWeight" in (cfg.tokenOptimization ?? {})).toBe(false);
    expect("experimentControlWeight" in (cfg.tokenOptimization ?? {})).toBe(false);
    const out = serializeConfig(cfg).tokenOptimization as Record<string, unknown>;
    expect("experimentActiveWeight" in out).toBe(false);
    expect("experimentControlWeight" in out).toBe(false);
  });

  test("A/B experiment weights: non-negative integers kept (zero included) and round-trip", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      tokenOptimization: { enabled: true, experimentActiveWeight: 3, experimentControlWeight: 1 },
    });
    expect(cfg.tokenOptimization?.experimentActiveWeight).toBe(3);
    expect(cfg.tokenOptimization?.experimentControlWeight).toBe(1);
    const out = serializeConfig(cfg).tokenOptimization;
    expect(out).toEqual({
      enabled: true,
      compactAboveTokens: 150_000,
      keepRecentAssistantTurns: 2,
      pruneOldToolResults: true,
      maxOldToolResultChars: 2_000,
      stripOldThinking: true,
      experimentActiveWeight: 3,
      experimentControlWeight: 1,
    });
    expect(validateConfig({ ...structuredClone(VALID_RAW), tokenOptimization: out })).toEqual(cfg);
    // A zero weight is data (never arms, but serializes round-trip), and one
    // weight may be set without the other — the unset one stays ABSENT.
    const zero = validateConfig({
      ...structuredClone(VALID_RAW),
      tokenOptimization: { enabled: true, experimentControlWeight: 0 },
    });
    expect(zero.tokenOptimization?.experimentControlWeight).toBe(0);
    expect(zero.tokenOptimization?.experimentActiveWeight).toBeUndefined();
    const zeroOut = serializeConfig(zero).tokenOptimization as Record<string, unknown>;
    expect(zeroOut).toEqual({
      enabled: true,
      compactAboveTokens: 150_000,
      keepRecentAssistantTurns: 2,
      pruneOldToolResults: true,
      maxOldToolResultChars: 2_000,
      stripOldThinking: true,
      experimentControlWeight: 0,
    });
    expect("experimentActiveWeight" in zeroOut).toBe(false);
  });

  test("A/B experiment weights: wrong type / negative / non-integer fail fast", () => {
    const bad: unknown[] = [
      { experimentActiveWeight: -1 },
      { experimentActiveWeight: 1.5 },
      { experimentActiveWeight: "1" },
      { experimentActiveWeight: null },
      { experimentControlWeight: -3 },
      { experimentControlWeight: 0.5 },
      { experimentControlWeight: true },
    ];
    for (const block of bad) {
      expect(() =>
        validateConfig({
          ...structuredClone(VALID_RAW),
          tokenOptimization: { ...(block as Record<string, unknown>) },
        }),
      ).toThrow(ConfigError);
    }
    expect(() =>
      validateConfig({
        ...structuredClone(VALID_RAW),
        tokenOptimization: { experimentControlWeight: -1 },
      }),
    ).toThrow(/experimentControlWeight must be a non-negative integer/);
  });

  test("the documented default threshold is calibrated in BYTES: 150k tokens ≈ 273 KB of JSON", () => {
    // ceil(bytes / 2 x 1.1) > 150_000 first holds at 272,728 bytes (~266 KiB),
    // i.e. ~136-148k REAL tokens at the measured 1.85-2.2 bytes/token — not
    // the ~330k real tokens the former bytes/4 ruler let through.
    const threshold = DEFAULT_TOKEN_OPTIMIZATION.compactAboveTokens;
    expect(threshold).toBe(150_000);
    expect(estimateInputTokensFromBytes(272_727)).toBe(threshold);
    expect(estimateInputTokensFromBytes(272_728)).toBe(threshold + 1);
  });
});

describe("loadConfig — token-optimizer A/B knobs warn (non-fatal)", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccpp-opt-warn-"));
    path = join(dir, "config.local.jsonc");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(tokenOptimization: string): Promise<ProxyConfig> {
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
        "providers": {},
        "tokenOptimization": ${tokenOptimization}
      }`,
    );
    return loadConfig(path, {});
  }

  test("weights set while enabled: no warning at all", async () => {
    const cfg = await writeConfig(
      '{ "enabled": true, "experimentActiveWeight": 1, "experimentControlWeight": 1 }',
    );
    expect(cfg.loadWarnings).toBeUndefined();
    expect(cfg.tokenOptimization?.experimentControlWeight).toBe(1);
  });

  test("no experiment configured (block without weights): no warning", async () => {
    const cfg = await writeConfig('{ "enabled": false }');
    expect(cfg.loadWarnings).toBeUndefined();
  });

  test("weights set but enabled: false -> one load warning naming the knobs", async () => {
    const cfg = await writeConfig(
      '{ "enabled": false, "experimentActiveWeight": 1, "experimentControlWeight": 1 }',
    );
    const warnings = cfg.loadWarnings ?? [];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "tokenOptimization.experimentActiveWeight/experimentControlWeight is set but ignored",
    );
    expect(warnings[0]).toContain("enabled is false");
    // Names only the knob that was actually set.
    const one = await writeConfig('{ "enabled": false, "experimentControlWeight": 1 }');
    expect(one.loadWarnings?.[0]).toContain("tokenOptimization.experimentControlWeight is set");
    expect(one.loadWarnings?.[0]).not.toContain("experimentActiveWeight");
  });

  test("all-zero weights -> load warning (every session runs active)", async () => {
    const cfg = await writeConfig(
      '{ "enabled": true, "experimentActiveWeight": 0, "experimentControlWeight": 0 }',
    );
    expect(cfg.loadWarnings).toEqual([
      "tokenOptimization experiment weights are all zero — no arm can be selected; the optimizer runs active for every session",
    ]);
  });

  test("set-but-disabled AND all-zero -> both warnings, disabled first", async () => {
    const cfg = await writeConfig(
      '{ "enabled": false, "experimentActiveWeight": 0, "experimentControlWeight": 0 }',
    );
    expect(cfg.loadWarnings).toHaveLength(2);
    expect(cfg.loadWarnings?.[0]).toContain("is set but ignored");
    expect(cfg.loadWarnings?.[1]).toContain("all zero");
  });
});

// blockedModels (R2): config validation + load warnings.
describe("validateConfig — blockedModels", () => {
  test("accepts a glob list, freezes it, and round-trips through serializeConfig", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      blockedModels: ["meta.*", "*muse-ember*"],
    });
    expect(cfg.blockedModels).toEqual(["meta.*", "*muse-ember*"]);
    expect(Object.isFrozen(cfg.blockedModels)).toBe(true);
    const round = serializeConfig(cfg);
    expect(round.blockedModels).toEqual(["meta.*", "*muse-ember*"]);
    const again = validateConfig(structuredClone(round));
    expect(again.blockedModels).toEqual(["meta.*", "*muse-ember*"]);
  });

  test("an empty array is allowed and stays distinct from absent", () => {
    const empty = validateConfig({ ...structuredClone(VALID_RAW), blockedModels: [] });
    expect(empty.blockedModels).toEqual([]);
    expect(serializeConfig(empty).blockedModels).toEqual([]);
    const absent = validateConfig(structuredClone(VALID_RAW));
    expect(absent.blockedModels).toBeUndefined();
    expect("blockedModels" in serializeConfig(absent)).toBe(false);
  });

  test("invalid type or element fails fast with a config.blockedModels[i] message", () => {
    expect(() =>
      validateConfig({ ...structuredClone(VALID_RAW), blockedModels: "meta.*" }),
    ).toThrow(ConfigError);
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), blockedModels: [42] })).toThrow(
      /config\.blockedModels\[0\]/,
    );
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), blockedModels: [""] })).toThrow(
      /config\.blockedModels\[0\]/,
    );
    expect(() =>
      validateConfig({
        ...structuredClone(VALID_RAW),
        blockedModels: ["a".repeat(257)],
      }),
    ).toThrow(/config\.blockedModels\[0\]/);
  });
});

describe("loadConfig — blockedModels load warnings", () => {
  test("warns when a virtualModels candidate is blocked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-blocklist-"));
    try {
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          blockedModels: ["meta.*"],
          virtualModels: {
            "sonnet-like": [
              "meta.anthropic.global.muse-ember-1.1",
              "deepseek.anthropic.global.deepseek-chat",
            ],
          },
        }),
      );
      const cfg = await loadConfig(path, {});
      const warnings = cfg.loadWarnings ?? [];
      expect(warnings).toContain(
        'blockedModels: virtualModels["sonnet-like"] references blocked "meta.anthropic.global.muse-ember-1.1"',
      );
      expect(warnings.some((w) => w.includes("deepseek.anthropic.global.deepseek-chat"))).toBe(
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("warns when a blocked pattern matches a configured provider prefix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-blocklist-"));
    try {
      const path = join(dir, "config.local.jsonc");
      const raw = structuredClone(VALID_RAW);
      (raw.providers as Record<string, unknown>).meta = {
        type: "anthropic",
        credential: "meta-key",
        auth: "x-api-key",
        baseUrl: "https://api.meta.ai",
        modelsUrl: "https://api.meta.ai/v1/models",
      };
      writeFileSync(path, JSON.stringify({ ...raw, blockedModels: ["meta.*"] }));
      const cfg = await loadConfig(path, {});
      expect(cfg.loadWarnings ?? []).toContain('blockedModels matches provider "meta"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("warns when a blocked pattern matches the bedrock provider prefix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-blocklist-"));
    try {
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          blockedModels: ["bedrock.converse.us.*"],
        }),
      );
      const cfg = await loadConfig(path, {});
      expect(cfg.loadWarnings ?? []).toContain('blockedModels matches provider "bedrock"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no blockedModels warning when nothing matches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-blocklist-"));
    try {
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          blockedModels: ["other.*"],
          virtualModels: { "sonnet-like": ["deepseek.anthropic.global.deepseek-chat"] },
        }),
      );
      const cfg = await loadConfig(path, {});
      expect((cfg.loadWarnings ?? []).some((w) => w.includes("blockedModels"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("invalid blockedModels in a config file fails loadConfig fast", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-blocklist-"));
    try {
      const path = join(dir, "config.local.jsonc");
      writeFileSync(path, JSON.stringify({ ...structuredClone(VALID_RAW), blockedModels: [1] }));
      await expect(loadConfig(path, {})).rejects.toThrow(ConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("validateConfig — server.tls + admin listener config (R23/R25)", () => {
  const TLS_RAW = { certFile: "/run/tls/cert.pem", keyFile: "/run/tls/key.pem" };
  const ADMIN_KEYS_RAW = [{ label: "owner", key: "admin-secret-123" }];

  test("accepts server.tls + admin block; admin.port defaults to 8788", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      server: { ...structuredClone(VALID_RAW.server), tls: TLS_RAW },
      admin: { keys: ADMIN_KEYS_RAW },
    });
    expect(cfg.server.tls).toEqual(TLS_RAW);
    expect(cfg.admin).toEqual({
      port: 8788,
      keys: [{ label: "owner", secret: { kind: "literal", value: "admin-secret-123" } }],
    });
  });

  test("omits server.tls and admin when absent", () => {
    const cfg = validateConfig(structuredClone(VALID_RAW));
    expect(cfg.server.tls).toBeUndefined();
    expect(cfg.admin).toBeUndefined();
  });

  test("honors explicit admin port/host/tls and key/keyFile entries", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      admin: {
        port: 9000,
        host: "127.0.0.1",
        tls: { certFile: "/admin/cert.pem", keyFile: "/admin/key.pem" },
        keys: [
          { label: "owner", key: "admin-secret-123" },
          { label: "file-admin", keyFile: "/run/secrets/admin.key" },
        ],
      },
    });
    expect(cfg.admin).toEqual({
      port: 9000,
      host: "127.0.0.1",
      tls: { certFile: "/admin/cert.pem", keyFile: "/admin/key.pem" },
      keys: [
        { label: "owner", secret: { kind: "literal", value: "admin-secret-123" } },
        { label: "file-admin", secret: { kind: "file", path: "/run/secrets/admin.key" } },
      ],
    });
  });

  test("rejects out-of-range / malformed admin port and missing keys array", () => {
    for (const port of [0, 65536, -1, 1.5, "8788"]) {
      expect(() =>
        validateConfig({
          ...structuredClone(VALID_RAW),
          admin: { port, keys: ADMIN_KEYS_RAW },
        }),
      ).toThrow(ConfigError);
    }
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), admin: "nope" })).toThrow(
      ConfigError,
    );
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), admin: { port: 8788 } })).toThrow(
      /keys must be an array/,
    );
  });

  test("rejects empty/non-string admin host", () => {
    expect(() =>
      validateConfig({ ...structuredClone(VALID_RAW), admin: { host: "", keys: ADMIN_KEYS_RAW } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateConfig({ ...structuredClone(VALID_RAW), admin: { host: 1, keys: ADMIN_KEYS_RAW } }),
    ).toThrow(ConfigError);
  });

  test("tls requires non-empty certFile and keyFile (on server and admin)", () => {
    const badTls = [
      null,
      "tls",
      {},
      { certFile: "/c" },
      { keyFile: "/k" },
      { certFile: "", keyFile: "/k" },
      { certFile: "/c", keyFile: "" },
      { certFile: 1, keyFile: "/k" },
    ];
    for (const tls of badTls) {
      expect(() =>
        validateConfig({
          ...structuredClone(VALID_RAW),
          server: { ...structuredClone(VALID_RAW.server), tls },
        }),
      ).toThrow(ConfigError);
      expect(() =>
        validateConfig({
          ...structuredClone(VALID_RAW),
          admin: { keys: ADMIN_KEYS_RAW, tls },
        }),
      ).toThrow(ConfigError);
    }
  });

  test("admin requires at least one usable key entry", () => {
    for (const keys of [
      [],
      [{ label: "empty", key: "" }],
      [{ label: "placeholder", key: "change-me-to-a-strong-random-string" }],
      [{ label: "ephemeral", key: "ccpp-ephemeral-deadbeef" }],
      [{ label: "nopath", keyFile: "" }],
    ]) {
      expect(() => validateConfig({ ...structuredClone(VALID_RAW), admin: { keys } })).toThrow(
        /at least one usable key entry/,
      );
    }
  });

  test("admin keys filter unusable entries while keeping usable ones", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      admin: {
        keys: [
          { label: "empty", key: "" },
          { label: "placeholder", key: "change-me-to-a-strong-random-string" },
          { label: "ephemeral", key: "ccpp-ephemeral-deadbeef" },
          { label: "nopath", keyFile: "" },
          { label: "good", key: "admin-secret" },
        ],
      },
    });
    expect(cfg.admin?.keys).toEqual([
      { label: "good", secret: { kind: "literal", value: "admin-secret" } },
    ]);
  });

  test("admin key entries require objects with unique labels and exactly one of key/keyFile", () => {
    const badEntries = [
      "legacy-string",
      { key: "x" },
      { label: "", key: "x" },
      { label: 123, key: "x" },
      { label: "a" },
      { label: "a", key: "x", keyFile: "/p" },
      { label: "a", key: 5 },
      { label: "a", keyFile: 5 },
    ];
    for (const entry of badEntries) {
      expect(() =>
        validateConfig({ ...structuredClone(VALID_RAW), admin: { keys: [entry] } }),
      ).toThrow(ConfigError);
    }
    expect(() =>
      validateConfig({
        ...structuredClone(VALID_RAW),
        admin: {
          keys: [
            { label: "dup", key: "a" },
            { label: "dup", key: "b" },
          ],
        },
      }),
    ).toThrow(/not unique/);
  });

  test("loadConfig decodes ${ENV} TLS paths and admin host; unset tls paths fail validation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-admin-cfg-"));
    try {
      const env = {
        TLS_CERT_PATH: "/etc/ccpp/tls/cert.pem",
        TLS_KEY_PATH: "/etc/ccpp/tls/key.pem",
        ADMIN_HOST: "127.0.0.1",
        ADMIN_KEY: "admin-env-secret",
      };
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          server: {
            ...structuredClone(VALID_RAW.server),
            tls: { certFile: "${TLS_CERT_PATH}", keyFile: "${TLS_KEY_PATH}" },
          },
          admin: {
            host: "${ADMIN_HOST}",
            tls: { certFile: "${TLS_CERT_PATH}", keyFile: "${TLS_KEY_PATH}" },
            keys: [{ label: "owner", key: "${ADMIN_KEY}" }],
          },
        }),
      );
      const cfg = await loadConfig(path, env);
      expect(cfg.server.tls).toEqual({
        certFile: "/etc/ccpp/tls/cert.pem",
        keyFile: "/etc/ccpp/tls/key.pem",
      });
      expect(cfg.admin?.host).toBe("127.0.0.1");
      expect(cfg.admin?.tls).toEqual({
        certFile: "/etc/ccpp/tls/cert.pem",
        keyFile: "/etc/ccpp/tls/key.pem",
      });
      expect(cfg.admin?.keys).toEqual([
        { label: "owner", secret: { kind: "env", envVar: "ADMIN_KEY" } },
      ]);
      expect(cfg.loadWarnings).toEqual(["legacy_env_secret:ADMIN_KEY"]);
      // Unset env resolves the tls paths empty -> structural validation error.
      await expect(loadConfig(path, {})).rejects.toThrow(/certFile must be a non-empty string/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadConfig drops admin keys with unset env refs and errors when none remain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-admin-cfg-"));
    try {
      const onlyEnvPath = join(dir, "only-env.json");
      writeFileSync(
        onlyEnvPath,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          admin: { keys: [{ label: "env", key: "${ADMIN_KEY}" }] },
        }),
      );
      const degraded = await loadConfig(onlyEnvPath, {});
      expect(degraded.admin).toBeUndefined();
      expect(degraded.loadWarnings).toContain("admin_keys_unusable:ADMIN_KEY");

      const mixedPath = join(dir, "mixed.json");
      writeFileSync(
        mixedPath,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          admin: {
            keys: [
              { label: "env", key: "${ADMIN_KEY}" },
              { label: "lit", key: "admin-secret" },
            ],
          },
        }),
      );
      const cfg = await loadConfig(mixedPath, {});
      expect(cfg.admin?.keys).toEqual([
        { label: "lit", secret: { kind: "literal", value: "admin-secret" } },
      ]);
      expect(cfg.loadWarnings).toContain("ADMIN_KEY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadConfig accepts admin keyFile path interpolation and ${NAME_FILE} refs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-admin-cfg-"));
    try {
      const env = { KEY_PATH: "/run/secrets/admin.key", ADMIN_KEY_FILE: "/run/secrets/admin-file" };
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          admin: {
            keys: [
              { label: "path", keyFile: "${KEY_PATH}" },
              { label: "envfile", key: "${ADMIN_KEY_FILE}" },
            ],
          },
        }),
      );
      const cfg = await loadConfig(path, env);
      expect(cfg.admin?.keys).toEqual([
        { label: "path", secret: { kind: "file", path: "/run/secrets/admin.key" } },
        { label: "envfile", secret: { kind: "file", envVar: "ADMIN_KEY_FILE" } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadConfig degrades an all-missing-info admin keyFile block to no admin listener", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-admin-degrade-"));
    try {
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          admin: { port: 8788, keys: [{ label: "admin", keyFile: "${ADMIN_KEY_FILE}" }] },
        }),
      );
      const cfg = await loadConfig(path, {});
      expect(cfg.admin).toBeUndefined();
      expect(cfg.loadWarnings).toContain("admin_keys_unusable:ADMIN_KEY_FILE");

      // With the env var set the same block yields the admin listener.
      const live = await loadConfig(path, { ADMIN_KEY_FILE: "secrets/admin_key" });
      expect(live.admin?.keys).toEqual([
        { label: "admin", secret: { kind: "file", path: "secrets/admin_key" } },
      ]);
      expect(live.loadWarnings).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("admin keyFile env-style and fallback markers degrade with the env var name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-admin-degrade2-"));
    try {
      const envStyle = join(dir, "env-style.json");
      writeFileSync(
        envStyle,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          admin: { keys: [{ label: "path", keyFile: "${MY_KEY_PATH}" }] },
        }),
      );
      const one = await loadConfig(envStyle, {});
      expect(one.admin).toBeUndefined();
      expect(one.loadWarnings).toContain("admin_keys_unusable:MY_KEY_PATH");

      const fallbackStyle = join(dir, "fallback-style.json");
      writeFileSync(
        fallbackStyle,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          admin: { keys: [{ label: "path", keyFile: "${ADMIN_KEY_FILE:-}" }] },
        }),
      );
      const two = await loadConfig(fallbackStyle, {});
      expect(two.admin).toBeUndefined();
      expect(two.loadWarnings).toContain("admin_keys_unusable:ADMIN_KEY_FILE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("admin env-ref key resolving to a placeholder fails fast", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-admin-placeholder-"));
    try {
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          admin: { keys: [{ label: "env", key: "${ADMIN_KEY}" }] },
        }),
      );
      await expect(
        loadConfig(path, { ADMIN_KEY: "change-me-to-a-strong-random-string" }),
      ).rejects.toThrow(/at least one usable key entry/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("admin block keeps fail-fast for malformed entries even beside a missing-info entry", () => {
    expect(() =>
      validateConfig({
        ...structuredClone(VALID_RAW),
        admin: {
          keys: [
            { label: "missing", keyFile: "" },
            { label: "bad", key: "" },
          ],
        },
      }),
    ).toThrow(/at least one usable key entry/);
    expect(() => validateConfig({ ...structuredClone(VALID_RAW), admin: { keys: [] } })).toThrow(
      /at least one usable key entry/,
    );
  });
});

describe("validateConfig — server.tlsPort dual HTTP/HTTPS inference listeners", () => {
  const TLS_RAW = { certFile: "/run/tls/cert.pem", keyFile: "/run/tls/key.pem" };
  const ADMIN_KEYS_RAW = [{ label: "owner", key: "admin-secret-123" }];

  test("accepts tlsPort with server.tls; distinct from server.port and admin.port", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      server: { ...structuredClone(VALID_RAW.server), tls: TLS_RAW, tlsPort: 8789 },
      admin: { port: 8788, keys: ADMIN_KEYS_RAW },
    });
    expect(cfg.server.tlsPort).toBe(8789);
    expect(cfg.server.tls).toEqual(TLS_RAW);
  });

  test("rejects tlsPort without server.tls", () => {
    expect(() =>
      validateConfig({
        ...structuredClone(VALID_RAW),
        server: { ...structuredClone(VALID_RAW.server), tlsPort: 8789 },
      }),
    ).toThrow(/config\.server\.tlsPort requires config\.server\.tls/);
  });

  test("rejects out-of-range / non-integer tlsPort", () => {
    for (const tlsPort of [0, 65536, -1, 1.5, "8789", null]) {
      expect(() =>
        validateConfig({
          ...structuredClone(VALID_RAW),
          server: { ...structuredClone(VALID_RAW.server), tls: TLS_RAW, tlsPort },
        }),
      ).toThrow(/config\.server\.tlsPort must be an integer in \(0, 65536\)/);
    }
  });

  test("rejects tlsPort equal to server.port or admin.port", () => {
    expect(() =>
      validateConfig({
        ...structuredClone(VALID_RAW),
        server: { ...structuredClone(VALID_RAW.server), tls: TLS_RAW, tlsPort: 8787 },
      }),
    ).toThrow(/tlsPort must differ from config\.server\.port/);
    expect(() =>
      validateConfig({
        ...structuredClone(VALID_RAW),
        server: { ...structuredClone(VALID_RAW.server), tls: TLS_RAW, tlsPort: 8788 },
        admin: { port: 8788, keys: ADMIN_KEYS_RAW },
      }),
    ).toThrow(/tlsPort must differ from config\.admin\.port/);
    // The default admin port 8788 also conflicts.
    expect(() =>
      validateConfig({
        ...structuredClone(VALID_RAW),
        server: { ...structuredClone(VALID_RAW.server), tls: TLS_RAW, tlsPort: 8788 },
        admin: { keys: ADMIN_KEYS_RAW },
      }),
    ).toThrow(/tlsPort must differ from config\.admin\.port/);
  });

  test("keeps the old single-listener TLS shape when tlsPort is absent", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      server: { ...structuredClone(VALID_RAW.server), tls: TLS_RAW },
    });
    expect("tlsPort" in cfg.server).toBe(false);
    expect(cfg.server.tlsPort).toBeUndefined();
  });
});

describe("serializeConfig — server.tls / admin round-trip (R23/R25)", () => {
  test("serializes server.tlsPort and round-trips; absent tlsPort stays omitted", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      server: {
        ...structuredClone(VALID_RAW.server),
        tls: { certFile: "/tls/cert.pem", keyFile: "/tls/key.pem" },
        tlsPort: 8789,
      },
    });
    const out = serializeConfig(cfg, {});
    expect(out.server).toEqual({
      host: "127.0.0.1",
      port: 8787,
      tlsPort: 8789,
      tls: { certFile: "/tls/cert.pem", keyFile: "/tls/key.pem" },
    });
    expect(validateConfig(out)).toEqual(cfg);
    const plain = serializeConfig(validateConfig(structuredClone(VALID_RAW)), {});
    expect((plain.server as Record<string, unknown>).tlsPort).toBeUndefined();
  });

  test("serializes server.tls + admin and re-validates to the same config", () => {
    const cfg = validateConfig({
      ...structuredClone(VALID_RAW),
      server: {
        ...structuredClone(VALID_RAW.server),
        tls: { certFile: "/tls/cert.pem", keyFile: "/tls/key.pem" },
      },
      admin: {
        port: 9443,
        host: "127.0.0.1",
        tls: { certFile: "/admin/cert.pem", keyFile: "/admin/key.pem" },
        keys: [
          { label: "owner", key: "admin-secret" },
          { label: "file", keyFile: "/run/secrets/admin.key" },
        ],
      },
    });
    const out = serializeConfig(cfg, {});
    expect(out.server).toEqual({
      host: "127.0.0.1",
      port: 8787,
      tls: { certFile: "/tls/cert.pem", keyFile: "/tls/key.pem" },
    });
    expect(out.admin).toEqual({
      port: 9443,
      host: "127.0.0.1",
      tls: { certFile: "/admin/cert.pem", keyFile: "/admin/key.pem" },
      keys: [
        { label: "owner", key: "admin-secret" },
        { label: "file", keyFile: "/run/secrets/admin.key" },
      ],
    });
    expect(validateConfig(out)).toEqual(cfg);
  });

  test("omits server.tls and admin when absent", () => {
    const out = serializeConfig(validateConfig(structuredClone(VALID_RAW)), {});
    expect((out.server as Record<string, unknown>).tls).toBeUndefined();
    expect(out.admin).toBeUndefined();
  });

  test("preserves TLS path refs and admin key refs across load -> save; display resolves keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-admin-save-"));
    try {
      const env = {
        TLS_CERT_PATH: "/etc/ccpp/tls/cert.pem",
        TLS_KEY_PATH: "/etc/ccpp/tls/key.pem",
        ADMIN_KEY: "admin-env-secret",
        KEY_PATH: "/run/secrets/admin.key",
        ADMIN_KEY_FILE: "/run/secrets/admin-file",
      };
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          server: {
            ...structuredClone(VALID_RAW.server),
            tls: { certFile: "${TLS_CERT_PATH}", keyFile: "${TLS_KEY_PATH}" },
          },
          admin: {
            tls: { certFile: "${TLS_CERT_PATH}", keyFile: "${TLS_KEY_PATH}" },
            keys: [
              { label: "env", key: "${ADMIN_KEY}" },
              { label: "path", keyFile: "${KEY_PATH}" },
              { label: "envfile", key: "${ADMIN_KEY_FILE}" },
              { label: "fallback", key: "${ADMIN_KEY_FILE:-/run/secrets/default.key}" },
            ],
          },
        }),
      );
      const cfg = await loadConfig(path, env);
      const saved = serializeConfig(cfg, env);
      expect(saved.server).toEqual({
        host: "127.0.0.1",
        port: 8787,
        tls: { certFile: "${TLS_CERT_PATH}", keyFile: "${TLS_KEY_PATH}" },
      });
      expect(saved.admin).toEqual({
        port: 8788,
        tls: { certFile: "${TLS_CERT_PATH}", keyFile: "${TLS_KEY_PATH}" },
        keys: [
          { label: "env", key: "${ADMIN_KEY}" },
          { label: "path", keyFile: "${KEY_PATH}" },
          { label: "envfile", key: "${ADMIN_KEY_FILE}" },
          { label: "fallback", key: "${ADMIN_KEY_FILE:-/run/secrets/default.key}" },
        ],
      });
      const savedText = JSON.stringify(saved);
      expect(savedText).not.toContain("admin-env-secret");
      expect(savedText).not.toContain("/etc/ccpp/tls/cert.pem");
      expect(savedText).not.toContain("/run/secrets/admin.key");

      // Display mode resolves secret keys; keyFile and TLS paths stay paths.
      const display = serializeConfig(cfg, env, { resolveSecrets: true });
      expect(display.admin).toEqual({
        port: 8788,
        tls: { certFile: "/etc/ccpp/tls/cert.pem", keyFile: "/etc/ccpp/tls/key.pem" },
        keys: [
          { label: "env", key: "admin-env-secret" },
          { label: "path", keyFile: "/run/secrets/admin.key" },
          { label: "envfile", key: "" },
          { label: "fallback", key: "" },
        ],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserveSecretRefsFrom restores admin key refs after a display -> save hop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-admin-preserve-"));
    try {
      const env = {
        ADMIN_KEY: "admin-env-secret",
        KEY_PATH: "/run/secrets/admin.key",
      };
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify({
          ...structuredClone(VALID_RAW),
          admin: {
            keys: [
              { label: "env", key: "${ADMIN_KEY}" },
              { label: "path", keyFile: "${KEY_PATH}" },
              { label: "literal", key: "literal-admin" },
            ],
          },
        }),
      );
      const current = await loadConfig(path, env);
      const display = serializeConfig(current, env, { resolveSecrets: true });
      // Simulate a UI edit: changed literal key + a brand-new label, ref-backed
      // entries posted back as resolved literals.
      const edited = structuredClone(display) as {
        admin: { keys: Array<Record<string, unknown>> };
      };
      edited.admin.keys.push({ label: "new", key: "new-admin" });
      const next = validateConfig(edited);
      const restored = preserveSecretRefsFrom(current, next, env);
      expect(restored.admin?.keys).toEqual([
        { label: "env", secret: { kind: "env", envVar: "ADMIN_KEY" } },
        { label: "path", secret: { kind: "file", path: "/run/secrets/admin.key" } },
        { label: "literal", secret: { kind: "literal", value: "literal-admin" } },
        { label: "new", secret: { kind: "literal", value: "new-admin" } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserveSecretRefsFrom handles admin appearing or disappearing", () => {
    const withoutAdmin = validateConfig(structuredClone(VALID_RAW));
    const withAdmin = validateConfig({
      ...structuredClone(VALID_RAW),
      admin: { keys: [{ label: "owner", key: "admin-secret" }] },
    });
    expect(preserveSecretRefsFrom(withoutAdmin, withAdmin, {}).admin?.keys).toEqual([
      { label: "owner", secret: { kind: "literal", value: "admin-secret" } },
    ]);
    expect(preserveSecretRefsFrom(withAdmin, withoutAdmin, {}).admin).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ *
 * Provider `reasoning` capability block (design §1.4, R4–R7)
 * ------------------------------------------------------------------ */

const REASONING_ANTHROPIC_PROVIDER = {
  type: "anthropic",
  credential: "k",
  auth: "x-api-key",
  baseUrl: "https://api.example.com",
  modelsUrl: "https://api.example.com/v1/models",
};

const REASONING_OPENAI_PROVIDER = {
  type: "openai",
  credential: "k",
  auth: "bearer",
  baseUrl: "https://api.example.com/v1",
  modelsUrl: "https://api.example.com/v1/models",
};

const ANTHROPIC_WIRE_MAP: Record<ReasoningEffort, ReasoningEffort> = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "max",
  max: "max",
};

const OUTPUT_CONFIG_DEFAULT_MAP: Record<ReasoningEffort, ReasoningEffort> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const IDENTITY_EFFORT_MAP: Record<ReasoningEffort, ReasoningEffort> = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const ZAI_WIRE_STUB = { forcedThinkingModels: [], reasoningEffortModels: [] };

describe("validateConfig — provider reasoning block", () => {
  test("explicit anthropic_reasoning_effort resolves the complete DeepSeek map", () => {
    const cfg = validateConfig(
      rawWithProvider({
        ...REASONING_ANTHROPIC_PROVIDER,
        reasoning: { wire: "anthropic_reasoning_effort" },
      }),
    );
    expect(cfg.providers.external.p?.reasoning).toEqual({
      wire: "anthropic_reasoning_effort",
      effortMap: ANTHROPIC_WIRE_MAP,
      thinkingDisabled: "passthrough",
    });
  });

  test('explicit openai_reasoning_effort resolves the complete map on type "openai"', () => {
    const cfg = validateConfig(
      rawWithProvider({
        ...REASONING_OPENAI_PROVIDER,
        reasoning: { wire: "openai_reasoning_effort" },
      }),
    );
    expect(cfg.providers.external.p?.reasoning).toEqual({
      wire: "openai_reasoning_effort",
      effortMap: ANTHROPIC_WIRE_MAP,
      thinkingDisabled: "passthrough",
    });
  });

  test("explicit output_config merges a partial effortMap over the default map and keeps defaults", () => {
    const cfg = validateConfig(
      rawWithProvider({
        ...REASONING_ANTHROPIC_PROVIDER,
        reasoning: {
          wire: "output_config",
          effortMap: { minimal: "low", high: "xhigh" },
          defaultEffort: "medium",
          thinkingDisabled: "to-low",
        },
      }),
    );
    expect(cfg.providers.external.p?.reasoning).toEqual({
      wire: "output_config",
      effortMap: { ...OUTPUT_CONFIG_DEFAULT_MAP, high: "xhigh" },
      defaultEffort: "medium",
      thinkingDisabled: "to-low",
    });
  });

  test("explicit wire none is allowed on either type (thinkingDisabled reject allowed, default passthrough)", () => {
    const a = validateConfig(
      rawWithProvider({ ...REASONING_ANTHROPIC_PROVIDER, reasoning: { wire: "none" } }),
    );
    expect(a.providers.external.p?.reasoning).toEqual({
      wire: "none",
      effortMap: IDENTITY_EFFORT_MAP,
      thinkingDisabled: "passthrough",
    });
    const o = validateConfig(
      rawWithProvider({
        ...REASONING_OPENAI_PROVIDER,
        reasoning: { wire: "none", thinkingDisabled: "reject" },
      }),
    );
    expect(o.providers.external.p?.reasoning).toEqual({
      wire: "none",
      effortMap: IDENTITY_EFFORT_MAP,
      thinkingDisabled: "reject",
    });
  });

  test("absent block with no legacy flags resolves to the wire none capability", () => {
    const a = validateConfig(rawWithProvider({ ...REASONING_ANTHROPIC_PROVIDER }));
    const o = validateConfig(rawWithProvider({ ...REASONING_OPENAI_PROVIDER }));
    expect(a.providers.external.p?.reasoning?.wire).toBe("none");
    expect(o.providers.external.p?.reasoning?.wire).toBe("none");
  });

  test("legacy passthroughOutputConfig flags map to the output_config capability", () => {
    const cfg = validateConfig(
      rawWithProvider({
        ...REASONING_ANTHROPIC_PROVIDER,
        passthroughOutputConfig: true,
        mapThinkingDisabledToLow: true,
        defaultOutputConfigEffort: "high",
      }),
    );
    expect(cfg.providers.external.p?.reasoning).toEqual({
      wire: "output_config",
      effortMap: OUTPUT_CONFIG_DEFAULT_MAP,
      defaultEffort: "high",
      thinkingDisabled: "to-low",
    });
  });

  test("legacy zaiWire on type openai maps to openai_reasoning_effort", () => {
    const cfg = validateConfig(
      rawWithProvider({ ...REASONING_OPENAI_PROVIDER, zaiWire: ZAI_WIRE_STUB }),
    );
    expect(cfg.providers.external.p?.reasoning).toEqual({
      wire: "openai_reasoning_effort",
      effortMap: ANTHROPIC_WIRE_MAP,
      thinkingDisabled: "passthrough",
    });
  });

  test("an explicit reasoning block overrides legacy flags and zaiWire", () => {
    const a = validateConfig(
      rawWithProvider({
        ...REASONING_ANTHROPIC_PROVIDER,
        passthroughOutputConfig: true,
        mapThinkingDisabledToLow: true,
        defaultOutputConfigEffort: "high",
        reasoning: { wire: "anthropic_reasoning_effort" },
      }),
    );
    expect(a.providers.external.p?.reasoning).toEqual({
      wire: "anthropic_reasoning_effort",
      effortMap: ANTHROPIC_WIRE_MAP,
      thinkingDisabled: "passthrough",
    });
    const o = validateConfig(
      rawWithProvider({
        ...REASONING_OPENAI_PROVIDER,
        zaiWire: ZAI_WIRE_STUB,
        reasoning: { wire: "none" },
      }),
    );
    expect(o.providers.external.p?.reasoning?.wire).toBe("none");
  });

  test("legacy flags placed on the other provider type are ignored in the resolved capability", () => {
    const a = validateConfig(
      rawWithProvider({ ...REASONING_ANTHROPIC_PROVIDER, zaiWire: ZAI_WIRE_STUB }),
    );
    expect(a.providers.external.p?.reasoning?.wire).toBe("none");
    const o = validateConfig(
      rawWithProvider({
        ...REASONING_OPENAI_PROVIDER,
        passthroughOutputConfig: true,
        mapThinkingDisabledToLow: true,
        defaultOutputConfigEffort: "high",
      }),
    );
    expect(o.providers.external.p?.reasoning?.wire).toBe("none");
  });

  test("structural errors fail fast with config.providers.<key>.reasoning paths", () => {
    const cases: Array<[unknown, RegExp]> = [
      ["bad", /config\.providers\.p\.reasoning must be an object/],
      [{}, /config\.providers\.p\.reasoning\.wire must be one of/],
      [{ wire: "bogus" }, /config\.providers\.p\.reasoning\.wire must be one of/],
      [{ wire: 42 }, /config\.providers\.p\.reasoning\.wire must be one of/],
      [
        { wire: "output_config", effortMap: "bad" },
        /config\.providers\.p\.reasoning\.effortMap must be an object/,
      ],
      [
        { wire: "output_config", effortMap: { bogus: "low" } },
        /config\.providers\.p\.reasoning\.effortMap has unknown level "bogus"/,
      ],
      [
        { wire: "output_config", effortMap: { low: "bogus" } },
        /config\.providers\.p\.reasoning\.effortMap\.low must be one of/,
      ],
      [
        { wire: "output_config", effortMap: { low: 7 } },
        /config\.providers\.p\.reasoning\.effortMap\.low must be one of/,
      ],
      [
        { wire: "none", effortMap: { low: "low" } },
        /config\.providers\.p\.reasoning\.effortMap is not allowed when wire is "none"/,
      ],
      [
        { wire: "output_config", defaultEffort: "bogus" },
        /config\.providers\.p\.reasoning\.defaultEffort must be one of/,
      ],
      [
        { wire: "none", defaultEffort: "low" },
        /config\.providers\.p\.reasoning\.defaultEffort is not allowed when wire is "none"/,
      ],
      [
        { wire: "output_config", thinkingDisabled: "bogus" },
        /config\.providers\.p\.reasoning\.thinkingDisabled must be one of/,
      ],
      [
        { wire: "none", thinkingDisabled: "to-low" },
        /config\.providers\.p\.reasoning\.thinkingDisabled "to-low" requires an effort wire/,
      ],
    ];
    for (const [reasoning, pattern] of cases) {
      expect(() =>
        validateConfig(rawWithProvider({ ...REASONING_ANTHROPIC_PROVIDER, reasoning })),
      ).toThrow(pattern);
    }
  });

  test("rejects wires incompatible with the provider type structurally", () => {
    const incompatible: Array<["anthropic" | "openai", string]> = [
      ["anthropic", "openai_reasoning_effort"],
      ["openai", "anthropic_reasoning_effort"],
      ["openai", "output_config"],
    ];
    for (const [type, wire] of incompatible) {
      const base = type === "anthropic" ? REASONING_ANTHROPIC_PROVIDER : REASONING_OPENAI_PROVIDER;
      expect(() => validateConfig(rawWithProvider({ ...base, reasoning: { wire } }))).toThrow(
        /config\.providers\.p\.reasoning\.wire .* requires provider type/,
      );
    }
  });

  test("serializeConfig writes the raw reasoning block back preserving user fields", () => {
    const reasoning = {
      wire: "anthropic_reasoning_effort",
      effortMap: { high: "max" },
      defaultEffort: "medium",
      thinkingDisabled: "to-low",
    };
    const cfg = validateConfig(rawWithProvider({ ...REASONING_ANTHROPIC_PROVIDER, reasoning }));
    const out = serializeConfig(cfg, {});
    const p = (out.providers as Record<string, Record<string, unknown>>).p;
    expect(p?.reasoning).toEqual(reasoning);
    // Round-trip: the serialized raw block re-validates to the same capability.
    const again = validateConfig(out);
    expect(again.providers.external.p?.reasoning).toEqual(cfg.providers.external.p?.reasoning);
  });

  test("serializeConfig omits reasoning when it came from legacy flags or an absent block", () => {
    const legacy = validateConfig(
      rawWithProvider({
        ...REASONING_ANTHROPIC_PROVIDER,
        passthroughOutputConfig: true,
        mapThinkingDisabledToLow: true,
      }),
    );
    const legacyOut = serializeConfig(legacy, {});
    const legacyP = (legacyOut.providers as Record<string, Record<string, unknown>>).p;
    expect("reasoning" in (legacyP ?? {})).toBe(false);
    expect(legacyP?.passthroughOutputConfig).toBe(true);

    const plain = validateConfig(rawWithProvider({ ...REASONING_OPENAI_PROVIDER }));
    const plainOut = serializeConfig(plain, {});
    const plainP = (plainOut.providers as Record<string, Record<string, unknown>>).p;
    expect("reasoning" in (plainP ?? {})).toBe(false);

    const zai = validateConfig(
      rawWithProvider({ ...REASONING_OPENAI_PROVIDER, zaiWire: ZAI_WIRE_STUB }),
    );
    const zaiOut = serializeConfig(zai, {});
    const zaiP = (zaiOut.providers as Record<string, Record<string, unknown>>).p;
    expect("reasoning" in (zaiP ?? {})).toBe(false);
    expect(zaiP?.zaiWire).toEqual(ZAI_WIRE_STUB);
  });
});
