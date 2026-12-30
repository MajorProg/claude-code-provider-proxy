/**
 * Config serialization tests — focus on preserving ${ENV} references on save
 * so a UI save never bakes an env-sourced secret into the file.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadConfig,
  preserveSecretRefsFrom,
  saveConfig,
  serializeConfig,
  validateConfig,
} from "../src/config.ts";
import { Catalog } from "../src/model/catalog.ts";
import {
  buildRuntime,
  createFetchHandler,
  performConfigReload,
  type Runtime,
} from "../src/server.ts";
import { installFetchMock } from "./helpers/fetch-mock.ts";

const ENV = {
  PROXY_INBOUND_KEY: "inbound-secret-abc123",
  BEDROCK_API_KEY: "dev",
  DEEPSEEK_API_KEY: "sk-deepseek-secret-xyz789",
  DASHSCOPE_API_KEY_EU: "sk-ws-eu-secret-longvalue-1234",
  DASHSCOPE_WORKSPACE_ID_EU: "ws-euworkspace9999",
};

function load() {
  // validateConfig receives already-interpolated values (as loadConfig would
  // produce). We simulate that by substituting ENV ourselves.
  const raw = {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [ENV.PROXY_INBOUND_KEY] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      bedrock: {
        credential: ENV.BEDROCK_API_KEY,
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
      deepseek: {
        type: "anthropic",
        credential: ENV.DEEPSEEK_API_KEY,
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        countTokens: true,
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
      alibaba: {
        type: "anthropic",
        credential: ENV.DASHSCOPE_API_KEY_EU,
        auth: "x-api-key",
        workspaceId: ENV.DASHSCOPE_WORKSPACE_ID_EU,
        hostTemplate: "{workspaceId}.{region}.maas.aliyuncs.com",
        region: "eu-central-1",
        basePath: "/apps/anthropic",
        countTokens: true,
        modelsUrl: `https://${ENV.DASHSCOPE_WORKSPACE_ID_EU}.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models`,
      },
    },
  };
  return validateConfig(raw);
}

describe("serializeConfig ${ENV} preservation", () => {
  test("with env: secrets are written back as ${VAR} references", () => {
    const out = serializeConfig(load(), ENV);
    const providers = out.providers as Record<string, Record<string, unknown> | undefined>;
    expect(providers.bedrock?.credential).toBe("${BEDROCK_API_KEY}");
    expect(providers.deepseek?.credential).toBe("${DEEPSEEK_API_KEY}");
    expect(providers.alibaba?.credential).toBe("${DASHSCOPE_API_KEY_EU}");
    expect(providers.alibaba?.workspaceId).toBe("${DASHSCOPE_WORKSPACE_ID_EU}");
    // Embedded ref inside a URL is restored too.
    expect(providers.alibaba?.modelsUrl).toBe(
      "https://${DASHSCOPE_WORKSPACE_ID_EU}.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
    );
    // Inbound key too.
    expect((out.inboundAuth as { keys: string[] }).keys[0]).toBe("${PROXY_INBOUND_KEY}");
    // No raw secret leaked into the serialized output.
    const json = JSON.stringify(out);
    expect(json.includes(ENV.DEEPSEEK_API_KEY)).toBe(false);
    expect(json.includes(ENV.DASHSCOPE_API_KEY_EU)).toBe(false);
    expect(json.includes(ENV.PROXY_INBOUND_KEY)).toBe(false);
  });

  test("without env: values are written literally (display path)", () => {
    const out = serializeConfig(load());
    const providers = out.providers as Record<string, Record<string, unknown> | undefined>;
    expect(providers.deepseek?.credential).toBe(ENV.DEEPSEEK_API_KEY);
    expect(providers.alibaba?.workspaceId).toBe(ENV.DASHSCOPE_WORKSPACE_ID_EU);
  });

  test("exact-match works even for short values (e.g. dev sentinel)", () => {
    // "dev" is short but an EXACT match for BEDROCK_API_KEY, so it's safely
    // reverse-mapped to the ref (exact-match can't cause substring collisions).
    const out = serializeConfig(load(), ENV);
    const providers = out.providers as Record<string, Record<string, unknown> | undefined>;
    expect(providers.bedrock?.credential).toBe("${BEDROCK_API_KEY}");
  });

  test("embedded restoration only replaces whole URL component tokens", () => {
    const cfg = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        a: {
          type: "anthropic",
          credential: "k",
          auth: "bearer",
          baseUrl: "https://api.example.com",
          countTokens: false,
          // Literal URL containing the env token INSIDE a longer path segment
          // and an env value with a dot appearing as a literal domain label.
          modelsUrl: "https://api.example.com/v1/sk-deepseek-secret-xyz789-suffix/models",
        },
        b: {
          type: "anthropic",
          credential: "k",
          auth: "bearer",
          baseUrl: "https://api.example.com",
          countTokens: false,
          modelsUrl: "https://api.example.com/v1/models",
        },
        c: {
          type: "anthropic",
          credential: "k",
          auth: "bearer",
          baseUrl: "https://api.example.com",
          countTokens: false,
          // Standalone component token: this one IS restored.
          modelsUrl: "https://api.example.com/v1/my-segment-token/models",
        },
      },
    });
    const out = serializeConfig(cfg, {
      ...ENV,
      SOME_DOMAIN: "api.example",
      SEGMENT_TOKEN: "my-segment-token",
    });
    const providers = out.providers as Record<string, Record<string, unknown>>;
    // Substring inside a longer token is untouched.
    expect(providers.a?.modelsUrl).toBe(
      "https://api.example.com/v1/sk-deepseek-secret-xyz789-suffix/models",
    );
    // Env value containing URL syntax (a dot) is never embedded.
    expect(providers.b?.modelsUrl).toBe("https://api.example.com/v1/models");
    // A standalone URL component still restores to its ref.
    expect(providers.c?.modelsUrl).toBe("https://api.example.com/v1/${SEGMENT_TOKEN}/models");
  });
});

describe("serializeConfig bedrock optionality", () => {
  function rawWithoutBedrock() {
    const raw = {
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
          credential: "zai-key",
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
      },
    };
    return validateConfig(raw);
  }

  test("a config with no bedrock block serializes with NO providers.bedrock key", () => {
    const out = serializeConfig(rawWithoutBedrock(), { ZAI_API_KEY: "zai-key" });
    const providers = out.providers as Record<string, unknown>;
    expect("bedrock" in providers).toBe(false);
    expect(providers.zai).toBeDefined();
  });

  test('an empty bedrock credential round-trips as "" (never a strict ${VAR} ref)', () => {
    // With BEDROCK_API_KEY unset in env, an empty credential must stay "" —
    // restoring "${BEDROCK_API_KEY}" would fail the NEXT boot (bare ref, unset
    // var). buildEnvRefMap skips empty env values, so this holds.
    const raw = {
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        bedrock: {
          credential: "",
          hosts: {
            converse: "bedrock-runtime.{region}.amazonaws.com",
            mantle: "bedrock-mantle.{region}.api.aws",
          },
        },
      },
    };
    const out = serializeConfig(validateConfig(raw), {});
    const providers = out.providers as Record<string, Record<string, unknown> | undefined>;
    expect(providers.bedrock?.credential).toBe("");
  });
});

describe("serializeConfig multi-region round-trip", () => {
  function regionsConfig() {
    return validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        alibaba: {
          type: "anthropic",
          credential: "sk-shared",
          auth: "x-api-key",
          countTokens: true,
          regions: {
            "ap-southeast-1": {
              hostTemplate: "dashscope-intl.aliyuncs.com",
              basePath: "/apps/anthropic",
              modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
              billingMode: "token-plan",
            },
            "eu-central-1": {
              hostTemplate: "{workspaceId}.eu-central-1.maas.aliyuncs.com",
              workspaceId: ENV.DASHSCOPE_WORKSPACE_ID_EU,
              credential: ENV.DASHSCOPE_API_KEY_EU,
              modelsUrl: `https://${ENV.DASHSCOPE_WORKSPACE_ID_EU}.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models`,
              billingMode: "payg",
            },
          },
        },
      },
    });
  }

  test("regions survive serialization (never dropped) and reload as an equal config", () => {
    // Regression: the provider loop used to omit `regions` entirely, so one UI
    // save wiped the multi-region map from config.local.jsonc.
    const out = serializeConfig(regionsConfig(), ENV);
    const providers = out.providers as Record<string, Record<string, unknown> | undefined>;
    const regions = providers.alibaba?.regions as Record<string, Record<string, unknown>>;
    expect(Object.keys(regions)).toEqual(["ap-southeast-1", "eu-central-1"]);
    // Region secrets restored to ${VAR} refs, embedded URL refs restored.
    expect(regions["eu-central-1"]?.credential).toBe("${DASHSCOPE_API_KEY_EU}");
    expect(regions["eu-central-1"]?.workspaceId).toBe("${DASHSCOPE_WORKSPACE_ID_EU}");
    expect(regions["eu-central-1"]?.modelsUrl).toBe(
      "https://${DASHSCOPE_WORKSPACE_ID_EU}.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
    );
    expect(regions["ap-southeast-1"]?.billingMode).toBe("token-plan");
    // No raw region secret leaked.
    expect(JSON.stringify(out).includes(ENV.DASHSCOPE_API_KEY_EU)).toBe(false);
    // The serialized shape reloads to an equivalent config.
    const reloaded = validateConfig(out);
    expect(Object.keys(reloaded.providers.external.alibaba?.regions ?? {})).toEqual([
      "ap-southeast-1",
      "eu-central-1",
    ]);
  });

  test("an inactive region's computed reason is never serialized", () => {
    const cfg = regionsConfig();
    // Degrade the EU region by emptying its workspaceId post-validation would
    // bypass the real path — instead serialize a config whose EU region was
    // validated inactive from raw input:
    const degraded = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        alibaba: {
          type: "anthropic",
          credential: "sk-shared",
          auth: "x-api-key",
          countTokens: true,
          regions: {
            "eu-central-1": {
              hostTemplate: "{workspaceId}.eu-central-1.maas.aliyuncs.com",
              workspaceId: "",
              modelsUrl: "https://.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
            },
          },
        },
      },
    });
    expect(
      degraded.providers.external.alibaba?.regions?.["eu-central-1"]?.inactiveReason,
    ).toContain("workspaceId is empty");
    const out = serializeConfig(degraded, {});
    expect(JSON.stringify(out)).not.toContain("inactiveReason");
    // `cfg` reference kept meaningful: same provider key round-trips.
    const providers = out.providers as Record<string, unknown>;
    expect(providers.alibaba).toBeDefined();
    expect(cfg.providers.external.alibaba?.regions).toBeDefined();
  });

  test("a DEGRADED provider display round-trips through validateConfig (inactive, not fatal)", () => {
    // The UI flow: GET /api/config (display serialize) -> operator saves ->
    // POST the same object back. A degraded provider (empty workspaceId after
    // an unset env ref) must serialize its empty-but-required fields — not
    // OMIT them — or the POST trips the absent-field structural assert and
    // the config becomes unsavable.
    const degraded = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        alibaba: {
          type: "anthropic",
          credential: "",
          auth: "x-api-key",
          hostTemplate: "{workspaceId}.{region}.maas.aliyuncs.com",
          workspaceId: "",
          region: "ap-southeast-1",
          basePath: "/apps/anthropic",
          countTokens: true,
          modelsUrl: "",
        },
      },
    });
    expect(degraded.providers.external.alibaba?.inactiveReason).toContain("workspaceId is empty");
    const displayed = serializeConfig(degraded); // what GET /api/config returns
    // Empty-but-required fields survive as "", not omitted.
    const shown = (displayed.providers as Record<string, Record<string, unknown>>).alibaba;
    expect(shown?.workspaceId).toBe("");
    expect(shown?.modelsUrl).toBe("");
    // And the POST side: revalidating the displayed object stays non-fatal,
    // still inactive with the same reason.
    const reposted = validateConfig(displayed);
    expect(reposted.providers.external.alibaba?.inactiveReason).toContain("workspaceId is empty");
  });

  test("a real env-backed bedrock key still restores the strict ref", () => {
    const raw = {
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["k"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        bedrock: {
          credential: "bedrock-api-key-realpayload",
          hosts: {
            converse: "bedrock-runtime.{region}.amazonaws.com",
            mantle: "bedrock-mantle.{region}.api.aws",
          },
        },
      },
    };
    const out = serializeConfig(validateConfig(raw), {
      BEDROCK_API_KEY: "bedrock-api-key-realpayload",
    });
    const providers = out.providers as Record<string, Record<string, unknown> | undefined>;
    expect(providers.bedrock?.credential).toBe("${BEDROCK_API_KEY}");
  });
});

describe("serializeConfig credential pools", () => {
  const BASE = {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["k"] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    logging: { enabled: false },
    chatPage: { enabled: false },
  };

  test("single-key config round-trips as a flat credential (no churn)", () => {
    const cfg = validateConfig({
      ...BASE,
      providers: {
        zai: {
          type: "anthropic",
          credential: ENV.DEEPSEEK_API_KEY,
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
      },
    });
    const out = serializeConfig(cfg, ENV);
    const zai = (out.providers as Record<string, Record<string, unknown>>).zai;
    expect(zai?.credential).toBe("${DEEPSEEK_API_KEY}");
    expect(zai?.credentials).toBeUndefined();
  });

  test("multi-entry pool round-trips with labels and per-entry ${ENV} restore", () => {
    const cfg = validateConfig({
      ...BASE,
      providers: {
        zai: {
          type: "anthropic",
          credentials: [
            { credential: ENV.PROXY_INBOUND_KEY, label: "primary" },
            { credential: ENV.DEEPSEEK_API_KEY, label: "secondary" },
          ],
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
      },
    });
    const out = serializeConfig(cfg, ENV);
    const zai = (out.providers as Record<string, Record<string, unknown>>).zai;
    expect(zai?.credentials).toEqual([
      { credential: "${PROXY_INBOUND_KEY}", label: "primary" },
      { credential: "${DEEPSEEK_API_KEY}", label: "secondary" },
    ]);
    expect(zai?.credential).toBeUndefined();
    // No pool secret leaked literally.
    expect(JSON.stringify(out).includes(ENV.DEEPSEEK_API_KEY)).toBe(false);
  });

  test("accountScoped round-trips; absent stays absent; a non-boolean fails validation", () => {
    const cfg = validateConfig({
      ...BASE,
      providers: {
        zai: {
          type: "anthropic",
          credentials: [
            { credential: ENV.DEEPSEEK_API_KEY, label: "primary" },
            { credential: ENV.PROXY_INBOUND_KEY, label: "secondary" },
          ],
          accountScoped: true,
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
      },
    });
    expect(cfg.providers.external.zai?.accountScoped).toBe(true);
    const out = serializeConfig(cfg, ENV);
    const zai = (out.providers as Record<string, Record<string, unknown>>).zai;
    expect(zai?.accountScoped).toBe(true);
    // Re-validating the serialized output round-trips the flag.
    expect(validateConfig(out).providers.external.zai?.accountScoped).toBe(true);

    expect(() =>
      validateConfig({
        ...BASE,
        providers: {
          zai: {
            type: "anthropic",
            credential: "k",
            auth: "bearer",
            baseUrl: "https://api.z.ai/api/anthropic",
            countTokens: true,
            modelsUrl: "https://api.z.ai/api/paas/v4/models",
            accountScoped: "yes",
          },
        },
      }),
    ).toThrow(/accountScoped must be a boolean/);
  });

  test("passthroughOutputConfig / mapThinkingDisabledToLow round-trip; absent stays absent", () => {
    const base = {
      ...BASE,
      providers: {
        meta: {
          type: "anthropic",
          credential: ENV.PROXY_INBOUND_KEY,
          auth: "x-api-key",
          baseUrl: "https://api.meta.ai",
          countTokens: true,
          passthroughOutputConfig: true,
          mapThinkingDisabledToLow: true,
          sanitizeUnsupportedServerTools: true,
          modelsUrl: "https://api.meta.ai/v1/models",
        },
      },
    };
    const cfg = validateConfig(base);
    expect(cfg.providers.external.meta?.passthroughOutputConfig).toBe(true);
    expect(cfg.providers.external.meta?.mapThinkingDisabledToLow).toBe(true);
    expect(cfg.providers.external.meta?.sanitizeUnsupportedServerTools).toBe(true);
    const out = serializeConfig(cfg, ENV);
    const meta = (out.providers as Record<string, Record<string, unknown>>).meta;
    expect(meta?.passthroughOutputConfig).toBe(true);
    expect(meta?.mapThinkingDisabledToLow).toBe(true);
    expect(meta?.sanitizeUnsupportedServerTools).toBe(true);
    // Re-validating the serialized output round-trips both flags.
    const again = validateConfig(out);
    expect(again.providers.external.meta?.passthroughOutputConfig).toBe(true);
    expect(again.providers.external.meta?.mapThinkingDisabledToLow).toBe(true);
    expect(again.providers.external.meta?.sanitizeUnsupportedServerTools).toBe(true);

    // Absent flags stay absent (omit-if-false shape).
    const absent = validateConfig({
      ...BASE,
      providers: {
        meta: {
          type: "anthropic",
          credential: "k",
          auth: "x-api-key",
          baseUrl: "https://api.meta.ai",
          countTokens: true,
          modelsUrl: "https://api.meta.ai/v1/models",
        },
      },
    });
    const outAbsent = serializeConfig(absent, ENV);
    const metaAbsent = (outAbsent.providers as Record<string, Record<string, unknown>>).meta;
    expect("passthroughOutputConfig" in (metaAbsent ?? {})).toBe(false);
    expect("mapThinkingDisabledToLow" in (metaAbsent ?? {})).toBe(false);
    expect("sanitizeUnsupportedServerTools" in (metaAbsent ?? {})).toBe(false);
  });

  test("a labeled or named singleton stays an array; an unlabeled one flattens", () => {
    const cfg = validateConfig({
      ...BASE,
      providers: {
        a: {
          type: "anthropic",
          credentials: [{ credential: "lone-key", label: "sponsor" }],
          auth: "bearer",
          baseUrl: "https://a.example.com",
          countTokens: false,
          modelsUrl: "https://a.example.com/models",
        },
        b: {
          type: "anthropic",
          credentials: [{ credential: "lone-key-2" }],
          auth: "bearer",
          baseUrl: "https://b.example.com",
          countTokens: false,
          modelsUrl: "https://b.example.com/models",
        },
        c: {
          type: "anthropic",
          credentials: [{ credential: "lone-key-3", name: "Chimera Developer 2" }],
          auth: "bearer",
          baseUrl: "https://c.example.com",
          countTokens: false,
          modelsUrl: "https://c.example.com/models",
        },
      },
    });
    const out = serializeConfig(cfg, {});
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers.a?.credentials).toEqual([{ credential: "lone-key", label: "sponsor" }]);
    expect(providers.b?.credential).toBe("lone-key-2");
    expect(providers.b?.credentials).toBeUndefined();
    // A display name alone also forces (and round-trips through) the array form.
    expect(providers.c?.credentials).toEqual([
      { credential: "lone-key-3", name: "Chimera Developer 2" },
    ]);
  });

  test('an empty pool round-trips as credential:"" (next boot still loads)', () => {
    const cfg = validateConfig({
      ...BASE,
      providers: {
        zai: {
          type: "anthropic",
          credential: "",
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
      },
    });
    const out = serializeConfig(cfg, {});
    const zai = (out.providers as Record<string, Record<string, unknown>>).zai;
    expect(zai?.credential).toBe("");
    // And it reloads to the same shape.
    expect(validateConfig(out).providers.external.zai?.credentials).toEqual([]);
  });

  test("region pool round-trips; an inherited region stays credential-less", () => {
    const cfg = validateConfig({
      ...BASE,
      providers: {
        alibaba: {
          type: "anthropic",
          credential: "provider-key",
          auth: "x-api-key",
          countTokens: true,
          regions: {
            "ap-southeast-1": {
              hostTemplate: "dashscope-intl.aliyuncs.com",
              modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
              credentials: [{ credential: ENV.DASHSCOPE_API_KEY_EU, label: "token-plan" }],
            },
            "eu-central-1": {
              hostTemplate: "{workspaceId}.eu-central-1.maas.aliyuncs.com",
              workspaceId: ENV.DASHSCOPE_WORKSPACE_ID_EU,
              modelsUrl: `https://${ENV.DASHSCOPE_WORKSPACE_ID_EU}.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models`,
            },
          },
        },
      },
    });
    const out = serializeConfig(cfg, ENV);
    const regions = (out.providers as Record<string, Record<string, unknown>>).alibaba
      ?.regions as Record<string, Record<string, unknown>>;
    expect(regions["ap-southeast-1"]?.credentials).toEqual([
      { credential: "${DASHSCOPE_API_KEY_EU}", label: "token-plan" },
    ]);
    expect("credentials" in (regions["eu-central-1"] ?? {})).toBe(false);
    expect("credential" in (regions["eu-central-1"] ?? {})).toBe(false);
  });
});

describe("serializeConfig virtualModels + maxFailoverAttempts", () => {
  const BASE = {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["k"] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {},
    logging: { enabled: false },
    chatPage: { enabled: false },
    virtualModels: {
      "sonnet-like": ["zai.anthropic.global.glm-5.3", "bedrock.mantle.us.zai.glm-5"],
    },
    maxFailoverAttempts: 3,
  };

  test("round-trips verbatim (order and entries preserved)", () => {
    const cfg = validateConfig(structuredClone(BASE));
    const out = serializeConfig(cfg, {});
    expect(out.virtualModels).toEqual(BASE.virtualModels);
    expect(out.maxFailoverAttempts).toBe(3);
    // Reload equivalence.
    expect(validateConfig(out).virtualModels).toEqual(BASE.virtualModels);
  });

  test("absent block stays absent; default attempts serialize as the default", () => {
    const { virtualModels: _vm, maxFailoverAttempts: _m, ...rest } = BASE;
    const cfg = validateConfig(rest);
    const out = serializeConfig(cfg, {});
    expect("virtualModels" in out).toBe(false);
    expect(out.maxFailoverAttempts).toBe(8);
  });
});

describe("serializeConfig secret refs + inbound key objects", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccpp-serialize-refs-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeRawConfig(extraInbound: string, credentialField: string): string {
    const path = join(dir, "config.local.jsonc");
    writeFileSync(
      path,
      `{
        "server": { "host": "127.0.0.1", "port": 8787 },
        "inboundAuth": { "keys": ${extraInbound} },
        "primaryRegion": "us",
        "profilePreference": "global",
        "refreshIntervalMinutes": 60,
        "claudeFallbackToMantle": false,
        "regions": [{ "key": "us", "awsRegion": "us-east-1" }],
        "providers": {
          "zai": {
            "type": "anthropic",
            ${credentialField}
            "auth": "bearer",
            "baseUrl": "https://api.z.ai/api/anthropic",
            "countTokens": true,
            "modelsUrl": "https://api.z.ai/api/paas/v4/models"
          }
        }
      }`,
    );
    return path;
  }

  test("${NAME_FILE} credential round-trips as a ref and never leaks the file content", async () => {
    const secretPath = join(dir, "zai.key");
    writeFileSync(secretPath, "sk-file-secret\n");
    chmodSync(secretPath, 0o600);
    const env = { ZAI_KEY_FILE: secretPath };
    const path = writeRawConfig('["k"]', '"credential": "${ZAI_KEY_FILE}",');
    const cfg = await loadConfig(path, env);
    const out = serializeConfig(cfg, env);
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers.zai?.credential).toBe("${ZAI_KEY_FILE}");
    expect(JSON.stringify(out).includes("sk-file-secret")).toBe(false);
    // Display form also preserves the ref (never resolves the secret into config text).
    const display = serializeConfig(cfg) as { providers: Record<string, Record<string, unknown>> };
    expect(display.providers.zai?.credential).toBe("${ZAI_KEY_FILE}");
    // Round-trip through loadConfig yields the same file ref.
    const roundPath = join(dir, "round.json");
    writeFileSync(roundPath, JSON.stringify(out));
    const reloaded = await loadConfig(roundPath, env);
    expect(reloaded.providers.external.zai?.credential).toEqual({
      kind: "file",
      envVar: "ZAI_KEY_FILE",
    });
  });

  test("plain ${VAR} credential serializes back as ${VAR} and resolves at call time", async () => {
    const env = { PROVIDER_KEY: "sk-env-value" };
    const path = writeRawConfig('["k"]', '"credential": "${PROVIDER_KEY}",');
    const cfg = await loadConfig(path, env);
    const out = serializeConfig(cfg, env);
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers.zai?.credential).toBe("${PROVIDER_KEY}");
    expect(JSON.stringify(out).includes("sk-env-value")).toBe(false);
    const roundPath = join(dir, "round.json");
    writeFileSync(roundPath, JSON.stringify(out));
    const reloaded = await loadConfig(roundPath, { PROVIDER_KEY: "sk-rotated" });
    expect(reloaded.providers.external.zai?.credential).toEqual({
      kind: "env",
      envVar: "PROVIDER_KEY",
    });
  });

  test("credentialFile round-trips as credentialFile (flat, pool entry, bedrock)", () => {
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
          credentialFile: "/run/secrets/bedrock",
          hosts: {
            converse: "bedrock-runtime.{region}.amazonaws.com",
            mantle: "bedrock-mantle.{region}.api.aws",
          },
        },
        zai: {
          type: "anthropic",
          credentialFile: "/run/secrets/zai",
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
        pooled: {
          type: "anthropic",
          credentials: [{ credentialFile: "/run/secrets/a", label: "primary" }],
          auth: "bearer",
          baseUrl: "https://api.example.com",
          countTokens: false,
          modelsUrl: "https://api.example.com/v1/models",
        },
      },
    });
    const out = serializeConfig(cfg, {});
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers.bedrock?.credentialFile).toBe("/run/secrets/bedrock");
    expect(providers.bedrock?.credential).toBeUndefined();
    expect(providers.zai?.credentialFile).toBe("/run/secrets/zai");
    expect(providers.zai?.credential).toBeUndefined();
    expect(providers.pooled?.credentials).toEqual([
      { credentialFile: "/run/secrets/a", label: "primary" },
    ]);
    const reloaded = validateConfig(out);
    expect(reloaded.providers.bedrock?.credential).toEqual({
      kind: "file",
      path: "/run/secrets/bedrock",
    });
    expect(reloaded.providers.external.zai?.credentials).toEqual([
      { credential: { kind: "file", path: "/run/secrets/zai" }, label: "default" },
    ]);
    expect(reloaded.providers.external.pooled?.credentials).toEqual([
      { credential: { kind: "file", path: "/run/secrets/a" }, label: "primary" },
    ]);
  });

  test("inbound key objects preserve labels, limits, defaultEffort and refs; legacy strings stay strings", () => {
    const cfg = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: {
        keys: [
          "legacy-key",
          {
            label: "obj",
            key: "k2",
            contextWindowTokens: 1000,
            maxOutputTokens: 500,
            defaultEffort: "medium",
          },
          { label: "file-key", keyFile: "/run/secrets/key" },
        ],
      },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {},
    });
    const out = serializeConfig(cfg, {});
    expect((out.inboundAuth as { keys: unknown[] }).keys).toEqual([
      "legacy-key",
      {
        label: "obj",
        key: "k2",
        contextWindowTokens: 1000,
        maxOutputTokens: 500,
        defaultEffort: "medium",
      },
      { label: "file-key", keyFile: "/run/secrets/key" },
    ]);
    expect(validateConfig(out).inboundAuth.keys).toEqual(cfg.inboundAuth.keys);
  });

  test("loadConfig key objects round-trip env-ref key + interpolated keyFile path", async () => {
    const keyPath = join(dir, "inbound.key");
    writeFileSync(keyPath, "swarm-key\n");
    chmodSync(keyPath, 0o600);
    const env = { KEY_PATH: keyPath, PROVIDER_KEY: "sk-env-key" };
    const path = writeRawConfig(
      `[{"label":"path-key","keyFile":"\${KEY_PATH}","contextWindowTokens":200000},` +
        `{"label":"env-key","key":"\${PROVIDER_KEY}","defaultEffort":"high"}]`,
      '"credential": "k",',
    );
    const cfg = await loadConfig(path, env);
    const out = serializeConfig(cfg, env);
    expect((out.inboundAuth as { keys: unknown[] }).keys).toEqual([
      { label: "path-key", keyFile: "${KEY_PATH}", contextWindowTokens: 200000 },
      { label: "env-key", key: "${PROVIDER_KEY}", defaultEffort: "high" },
    ]);
    expect(JSON.stringify(out).includes("sk-env-key")).toBe(false);
    expect(JSON.stringify(out).includes(keyPath)).toBe(false);
    // Display mode resolves the env-ref key to its value; keyFile keeps the path.
    const display = serializeConfig(cfg, env, { resolveSecrets: true });
    expect((display.inboundAuth as { keys: unknown[] }).keys).toEqual([
      { label: "path-key", keyFile: keyPath, contextWindowTokens: 200000 },
      { label: "env-key", key: "sk-env-key", defaultEffort: "high" },
    ]);
  });

  test("legacy-string env-ref inbound key round-trips as a string ref", async () => {
    const env = { PROXY_INBOUND_KEY: "inbound-secret-xyz" };
    const path = writeRawConfig('["${PROXY_INBOUND_KEY}"]', '"credential": "k",');
    const cfg = await loadConfig(path, env);
    const out = serializeConfig(cfg, env);
    expect((out.inboundAuth as { keys: unknown[] }).keys).toEqual(["${PROXY_INBOUND_KEY}"]);
    expect(JSON.stringify(out).includes("inbound-secret-xyz")).toBe(false);
    // Display mode shows the resolved key value.
    const display = serializeConfig(cfg, env, { resolveSecrets: true });
    expect((display.inboundAuth as { keys: unknown[] }).keys).toEqual(["inbound-secret-xyz"]);
  });

  test("GET /api/config resolves secrets for display while save writes refs and no resolved secret", async () => {
    const secretPath = join(dir, "bedrock-display.key");
    writeFileSync(secretPath, "bedrock-display-secret\n");
    chmodSync(secretPath, 0o600);
    const env = { BEDROCK_FILE: secretPath, PROVIDER_KEY: "sk-env-display-secret" };
    const configPath = join(dir, "display-config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        server: { host: "127.0.0.1", port: 8787 },
        inboundAuth: { keys: ["k"] },
        admin: { port: 8788, keys: [{ label: "admin", key: "k" }] },
        primaryRegion: "us",
        profilePreference: "global",
        refreshIntervalMinutes: 60,
        claudeFallbackToMantle: false,
        regions: [{ key: "us", awsRegion: "us-east-1" }],
        providers: {
          bedrock: {
            credential: "${BEDROCK_FILE}",
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
            },
          },
          zai: {
            type: "anthropic",
            credential: "${PROVIDER_KEY}",
            auth: "bearer",
            baseUrl: "https://api.z.ai/api/anthropic",
            countTokens: true,
            modelsUrl: "https://api.z.ai/api/paas/v4/models",
          },
        },
      }),
    );
    const cfg = await loadConfig(configPath, env);
    // handleConfigGet resolves display secrets through process.env.
    const saved = {
      BEDROCK_FILE: process.env.BEDROCK_FILE,
      PROVIDER_KEY: process.env.PROVIDER_KEY,
    };
    process.env.BEDROCK_FILE = secretPath;
    process.env.PROVIDER_KEY = "sk-env-display-secret";
    try {
      const catalog = new Catalog([], []);
      const runtime = {
        config: cfg,
        tokenProvider: null,
        catalogManager: { current: () => catalog, stop: () => {} },
        logStore: { isEnabled: () => false, captureActive: () => false },
      } as unknown as Runtime;
      const handler = createFetchHandler(
        () => runtime,
        async () => undefined,
        "admin",
      );
      const res = await handler(
        new Request("http://localhost/api/config", {
          headers: { authorization: "Bearer k" },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        providers: Record<string, Record<string, unknown>>;
      };
      expect(body.providers.bedrock?.credential).toBe("bedrock-display-secret");
      expect(body.providers.zai?.credential).toBe("sk-env-display-secret");
      expect(JSON.stringify(body)).not.toContain("${BEDROCK_FILE}");
      expect(JSON.stringify(body)).not.toContain("${PROVIDER_KEY}");
    } finally {
      if (saved.BEDROCK_FILE === undefined) delete process.env.BEDROCK_FILE;
      else process.env.BEDROCK_FILE = saved.BEDROCK_FILE;
      if (saved.PROVIDER_KEY === undefined) delete process.env.PROVIDER_KEY;
      else process.env.PROVIDER_KEY = saved.PROVIDER_KEY;
    }
    // Save path preserves refs and never persists the resolved secrets.
    const savePath = join(dir, "saved-config.json");
    await saveConfig(savePath, cfg, env);
    const written = await Bun.file(savePath).text();
    expect(written).toContain("${BEDROCK_FILE}");
    expect(written).toContain("${PROVIDER_KEY}");
    expect(written).not.toContain("bedrock-display-secret");
    expect(written).not.toContain("sk-env-display-secret");
  });
});

describe("preserveSecretRefsFrom — display→save secret ref preservation", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccpp-preserve-refs-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("restores refs for bedrock/provider/pool/region/flatfile/inbound entries and keeps changed values", async () => {
    const bedrockPath = join(dir, "bedrock-ref.key");
    writeFileSync(bedrockPath, "bedrock-secret-value\n");
    chmodSync(bedrockPath, 0o600);
    const keyPath = join(dir, "swarm-ref.key");
    writeFileSync(keyPath, "swarm-secret-value\n");
    chmodSync(keyPath, 0o600);
    const env = {
      BEDROCK_FILE: bedrockPath,
      POOL_KEY: "pool-env-secret",
      REGION_KEY: "region-env-secret",
      PROXY_INBOUND_KEY: "legacy-env-secret",
    };
    const configPath = join(dir, "preserve.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        server: { host: "127.0.0.1", port: 8787 },
        inboundAuth: {
          keys: [
            "${PROXY_INBOUND_KEY}",
            { label: "env-key", key: "${POOL_KEY}", defaultEffort: "high" },
            { label: "swarm", keyFile: keyPath },
            { label: "literal-key", key: "literal-inbound" },
          ],
        },
        primaryRegion: "us",
        profilePreference: "global",
        refreshIntervalMinutes: 60,
        claudeFallbackToMantle: false,
        regions: [{ key: "us", awsRegion: "us-east-1" }],
        providers: {
          bedrock: {
            credential: "${BEDROCK_FILE}",
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
            },
          },
          zai: {
            type: "anthropic",
            credentials: [
              { credential: "${POOL_KEY}", label: "primary" },
              { credential: "literal-secondary", label: "secondary" },
            ],
            auth: "bearer",
            baseUrl: "https://api.z.ai/api/anthropic",
            countTokens: true,
            modelsUrl: "https://api.z.ai/api/paas/v4/models",
          },
          alibaba: {
            type: "anthropic",
            credential: "provider-key",
            auth: "x-api-key",
            countTokens: true,
            regions: {
              "ap-southeast-1": {
                hostTemplate: "dashscope-intl.aliyuncs.com",
                modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
                credentials: [{ credential: "${REGION_KEY}", label: "token-plan" }],
              },
              "eu-central-1": {
                hostTemplate: "dashscope-intl.aliyuncs.com",
                modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
              },
            },
          },
          flatfile: {
            type: "anthropic",
            credentialFile: keyPath,
            auth: "bearer",
            baseUrl: "https://flat.example.com",
            countTokens: false,
            modelsUrl: "https://flat.example.com/v1/models",
          },
        },
        logging: {
          enabled: false,
          dir: join(dir, "logs"),
          systemDir: "system",
          sessionDir: "sessions",
        },
        chatPage: { enabled: false },
      }),
    );
    const current = await loadConfig(configPath, env);
    const display = serializeConfig(current, env, { resolveSecrets: true }) as {
      providers: Record<string, Record<string, unknown>>;
      inboundAuth: { keys: unknown[] };
    };
    expect(display.providers.bedrock?.credential).toBe("bedrock-secret-value");
    expect(display.inboundAuth.keys[0]).toBe("legacy-env-secret");

    // Simulate UI edits: reorder + append a pool entry, add a provider, add an inbound key.
    const zai = display.providers.zai as { credentials: Record<string, unknown>[] };
    const primaryEntry = zai.credentials[0] as Record<string, unknown>;
    const secondaryEntry = zai.credentials[1] as Record<string, unknown>;
    zai.credentials = [
      secondaryEntry,
      primaryEntry,
      { credential: "new-tertiary", label: "tertiary" },
    ];
    display.providers.fresh = {
      type: "anthropic",
      credential: "fresh-key",
      auth: "bearer",
      baseUrl: "https://fresh.example.com",
      countTokens: false,
      modelsUrl: "https://fresh.example.com/v1/models",
    };
    display.inboundAuth.keys.push({ label: "new-key", key: "new-inbound-secret" });

    const next = validateConfig(display);
    const restored = preserveSecretRefsFrom(current, next, env);
    expect(restored.providers.bedrock?.credential).toEqual({
      kind: "file",
      envVar: "BEDROCK_FILE",
    });
    const restoredZai = restored.providers.external.zai;
    const byLabel = (label: string) => restoredZai?.credentials.find((e) => e.label === label);
    expect(byLabel("primary")?.credential).toEqual({ kind: "env", envVar: "POOL_KEY" });
    expect(byLabel("secondary")?.credential).toBe("literal-secondary");
    expect(byLabel("tertiary")?.credential).toBe("new-tertiary");
    expect(restored.providers.external.alibaba?.regions?.["ap-southeast-1"]?.credentials).toEqual([
      { credential: { kind: "env", envVar: "REGION_KEY" }, label: "token-plan" },
    ]);
    expect(restored.providers.external.alibaba?.regions?.["ap-southeast-1"]?.credential).toEqual({
      kind: "env",
      envVar: "REGION_KEY",
    });
    expect(
      restored.providers.external.alibaba?.regions?.["eu-central-1"]?.credentials,
    ).toBeUndefined();
    expect(restored.providers.external.flatfile?.credential).toEqual({
      kind: "file",
      path: keyPath,
    });
    expect(restored.providers.external.fresh?.credential).toBe("fresh-key");
    expect(restored.inboundAuth.keys[0]?.secret).toEqual({
      kind: "env",
      envVar: "PROXY_INBOUND_KEY",
    });
    expect(restored.inboundAuth.keys[0]?.label).toBe(current.inboundAuth.keys[0]?.label);
    expect(restored.inboundAuth.keys[1]).toEqual({
      label: "env-key",
      secret: { kind: "env", envVar: "POOL_KEY" },
      defaultEffort: "high",
    });
    expect(restored.inboundAuth.keys[2]?.secret).toEqual({ kind: "file", path: keyPath });
    expect(restored.inboundAuth.keys[3]?.secret).toEqual({
      kind: "literal",
      value: "literal-inbound",
    });
    expect(restored.inboundAuth.keys[4]).toEqual({
      label: "new-key",
      secret: { kind: "literal", value: "new-inbound-secret" },
    });

    const savedJson = JSON.stringify(serializeConfig(restored, env));
    expect(savedJson).toContain("${BEDROCK_FILE}");
    expect(savedJson).toContain("${POOL_KEY}");
    expect(savedJson).toContain("${REGION_KEY}");
    expect(savedJson).toContain("${PROXY_INBOUND_KEY}");
    expect(savedJson).toContain(keyPath);
    expect(savedJson).not.toContain("bedrock-secret-value");
    expect(savedJson).not.toContain("pool-env-secret");
    expect(savedJson).not.toContain("region-env-secret");
    expect(savedJson).not.toContain("legacy-env-secret");
  });

  test("GET /api/config -> POST /api/config preserves ${NAME_FILE} and keyFile refs; changed value saves literal", async () => {
    const secretPath = join(dir, "zai-save.key");
    writeFileSync(secretPath, "sk-file-secret\n");
    chmodSync(secretPath, 0o600);
    const inboundPath = join(dir, "swarm-save.key");
    writeFileSync(inboundPath, "swarm-key\n");
    chmodSync(inboundPath, 0o600);
    const configPath = join(dir, "handler-config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        server: { host: "127.0.0.1", port: 8787 },
        inboundAuth: { keys: [{ label: "swarm", keyFile: inboundPath }] },
        admin: { port: 8788, keys: [{ label: "admin", key: "swarm-key" }] },
        primaryRegion: "us",
        profilePreference: "global",
        refreshIntervalMinutes: 60,
        claudeFallbackToMantle: false,
        regions: [{ key: "us", awsRegion: "us-east-1" }],
        providers: {
          zai: {
            type: "anthropic",
            credential: "${ZAI_KEY_FILE}",
            auth: "bearer",
            baseUrl: "https://api.z.ai/api/anthropic",
            countTokens: true,
            modelsUrl: "https://api.z.ai/api/paas/v4/models",
          },
        },
        logging: {
          enabled: false,
          dir: join(dir, "logs"),
          systemDir: "system",
          sessionDir: "sessions",
        },
        chatPage: { enabled: false },
      }),
    );
    const env = { ZAI_KEY_FILE: secretPath };
    const initialConfig = await loadConfig(configPath, env);
    const savedEnv = process.env.ZAI_KEY_FILE;
    process.env.ZAI_KEY_FILE = secretPath;
    const mock = installFetchMock({ json: { data: [] } });
    let current: Runtime | undefined;
    let latest: Runtime | undefined;
    try {
      current = await buildRuntime(initialConfig);
      latest = current;
      const savePath = join(dir, "posted-save.json");
      const handler = createFetchHandler(
        () => latest as Runtime,
        async (raw) => {
          const result = await performConfigReload({
            current: latest as Runtime,
            rawConfig: raw,
            save: async (next) => {
              await saveConfig(savePath, next, env);
            },
          });
          latest = result.runtime;
          return result.outcome;
        },
        "admin",
      );
      const auth = { authorization: "Bearer swarm-key" };
      const getRes = await handler(new Request("http://localhost/api/config", { headers: auth }));
      expect(getRes.status).toBe(200);
      const displayBody = (await getRes.json()) as {
        providers: Record<string, Record<string, unknown>>;
        inboundAuth: { keys: unknown[] };
      };
      expect(displayBody.providers.zai?.credential).toBe("sk-file-secret");
      expect(displayBody.inboundAuth.keys).toEqual([{ label: "swarm", keyFile: inboundPath }]);

      const postReq = (body: unknown) =>
        new Request("http://localhost/api/config", {
          method: "POST",
          headers: {
            ...auth,
            "content-type": "application/json",
            "x-ccpp-csrf": "1",
            origin: "http://localhost",
          },
          body: JSON.stringify(body),
        });
      const postRes = await handler(postReq(displayBody));
      expect(postRes.status).toBe(200);
      const savedText = await Bun.file(savePath).text();
      expect(savedText).toContain("${ZAI_KEY_FILE}");
      expect(savedText).toContain(inboundPath);
      expect(savedText).not.toContain("sk-file-secret");

      // Changed credential value saves the new literal, not the old ref.
      const changed = structuredClone(displayBody);
      (changed.providers.zai as Record<string, unknown>).credential = "sk-new-literal";
      const postChanged = await handler(postReq(changed));
      expect(postChanged.status).toBe(200);
      const changedText = await Bun.file(savePath).text();
      expect(changedText).toContain("sk-new-literal");
      expect(changedText).not.toContain("${ZAI_KEY_FILE}");
      expect(changedText).not.toContain("sk-file-secret");
    } finally {
      mock.restore();
      if (latest !== undefined) latest.catalogManager.stop();
      if (current !== undefined && current.catalogManager !== latest?.catalogManager) {
        current.catalogManager.stop();
      }
      const stores = new Set<Runtime["logStore"]>();
      if (current !== undefined) stores.add(current.logStore);
      if (latest !== undefined) stores.add(latest.logStore);
      for (const store of stores) await store.close();
      if (savedEnv === undefined) delete process.env.ZAI_KEY_FILE;
      else process.env.ZAI_KEY_FILE = savedEnv;
    }
  });

  test("warns (provider/label only) when a ref-backed secret falls back to a literal", async () => {
    const configPath = join(dir, "warn-config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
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
            credential: "${POOL_KEY}",
            auth: "bearer",
            baseUrl: "https://api.z.ai/api/anthropic",
            countTokens: true,
            modelsUrl: "https://api.z.ai/api/paas/v4/models",
          },
        },
        logging: {
          enabled: false,
          dir: join(dir, "logs"),
          systemDir: "system",
          sessionDir: "sessions",
        },
        chatPage: { enabled: false },
      }),
    );
    const current = await loadConfig(configPath, { POOL_KEY: "sk-before-rotation" });
    const display = serializeConfig(
      current,
      { POOL_KEY: "sk-before-rotation" },
      { resolveSecrets: true },
    ) as { providers: Record<string, Record<string, unknown>> };
    const next = validateConfig(display);
    const lines: string[] = [];
    const original = console.warn;
    console.warn = ((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    }) as typeof console.warn;
    let restored: ReturnType<typeof preserveSecretRefsFrom>;
    try {
      // The live env rotated after GET: incoming literal no longer matches.
      restored = preserveSecretRefsFrom(current, next, { POOL_KEY: "sk-after-rotation" });
    } finally {
      console.warn = original;
    }
    expect(restored.providers.external.zai?.credential).toBe("sk-before-rotation");
    const warnLine = lines.find((line) =>
      line.includes("secret ref did not match live value; saving literal"),
    );
    expect(warnLine).toBeDefined();
    const record = JSON.parse(warnLine as string) as Record<string, unknown>;
    expect(record.msg).toBe("secret ref did not match live value; saving literal");
    expect(record.provider).toBe("zai");
    expect(record.label).toBe("default");
    const output = lines.join("\n");
    expect(output).not.toContain("sk-before-rotation");
    expect(output).not.toContain("sk-after-rotation");
  });
});
