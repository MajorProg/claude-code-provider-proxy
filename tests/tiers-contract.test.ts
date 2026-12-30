/**
 * R1 pinning contract (design §5): the four virtual tier ids
 * virtual.anthropic.global.{opus-like,sonnet-like,haiku-like,fable-like} stay
 * routable and appear in both /v1/models (with candidates/available) and
 * /v1/tiers.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { loadConfig, type ProxyConfig, validateConfig } from "../src/config.ts";
import { isBlockedCanonicalId } from "../src/model/blocklist.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog, type DiscoveredModel } from "../src/model/catalog.ts";
import { route } from "../src/router.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";
import { createDeployEnv, type DeployEnvFixture, secretFileValue } from "./helpers/deploy-env.ts";

const KEY = "ccpp-tiers-contract-key";

const zaiModel: DiscoveredModel = {
  provider: "zai",
  awsRegion: "",
  regionKey: "global",
  backend: "anthropic",
  nativeModelId: "glm-5.3",
  isAnthropic: false,
  supportsOnDemand: true,
  profiles: [],
  streaming: true,
};

const TIER_NAMES = ["opus-like", "sonnet-like", "haiku-like", "fable-like"] as const;

function runtime(): Runtime {
  const config = validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [KEY] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      zai: {
        type: "anthropic",
        credential: "zai-secret",
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/anthropic",
        countTokens: true,
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
      },
    },
    virtualModels: Object.fromEntries(
      TIER_NAMES.map((name) => [name, ["zai.anthropic.global.glm-5.3"]]),
    ),
    logging: { enabled: false },
    chatPage: { enabled: false },
  });
  return {
    config,
    tokenProvider: null,
    catalogManager: { current: () => new Catalog([zaiModel]), stop: () => {} },
    logStore: { isEnabled: () => false, captureActive: () => false },
  } as unknown as Runtime;
}

function get(path: string): Request {
  return new Request(`http://localhost${path}`, {
    headers: { authorization: `Bearer ${KEY}` },
  });
}

describe("R1 virtual tier contract", () => {
  test("the four tier ids appear in /v1/models with candidates/available", async () => {
    const h = createFetchHandler(
      () => runtime(),
      async () => undefined,
      "inference",
    );
    const res = await h(get("/v1/models"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: Array<{
        id: string;
        aliasOf?: string | null;
        candidates?: string[];
        available?: string[];
      }>;
    };
    for (const name of TIER_NAMES) {
      const entry = json.data.find((m) => m.id === `virtual.anthropic.global.${name}`);
      expect(entry, name).toBeDefined();
      expect(entry?.aliasOf).toBe("zai.anthropic.global.glm-5.3");
      expect(entry?.candidates).toEqual(["zai.anthropic.global.glm-5.3"]);
      expect(entry?.available).toEqual(["zai.anthropic.global.glm-5.3"]);
    }
  });

  test("the four tier ids appear in /v1/tiers in config order", async () => {
    const h = createFetchHandler(
      () => runtime(),
      async () => undefined,
      "inference",
    );
    const res = await h(get("/v1/tiers"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { tiers: Array<{ name: string; resolution: string }> };
    expect(json.tiers.map((t) => t.name)).toEqual([...TIER_NAMES]);
    for (const tier of json.tiers) {
      expect(tier.resolution).toBe("zai.anthropic.global.glm-5.3");
    }
  });
});

const DECLARATION = "deploy/config.jsonc";
const DECLARATION_TIERS = [
  "sonnet-like",
  "haiku-like",
  "opus-like",
  "fable-like",
  "ds-max",
  "ds-high",
  "ds-low",
] as const;
const DS_TIERS: Record<string, string> = {
  "ds-max": "deepseek-max.anthropic.global.deepseek-flash",
  "ds-high": "deepseek-high.anthropic.global.deepseek-flash",
  "ds-low": "deepseek-low.anthropic.global.deepseek-flash",
};

function runtimeFor(config: ProxyConfig, catalog: Catalog = new Catalog([])): Runtime {
  return {
    config,
    tokenProvider: null,
    catalogManager: { current: () => catalog, stop: () => {} },
    logStore: { isEnabled: () => false, captureActive: () => false },
  } as unknown as Runtime;
}

function authedGet(ownerKey: string): (path: string) => Request {
  return (path) =>
    new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${ownerKey}` },
    });
}

describe("R1 contract — production declaration + example shape", () => {
  const declarationText = readFileSync(DECLARATION, "utf8");
  let fixture: DeployEnvFixture;
  let declaration: ProxyConfig;

  beforeAll(async () => {
    fixture = createDeployEnv(declarationText);
    declaration = await loadConfig(DECLARATION, fixture.env);
  });

  afterAll(() => {
    fixture.cleanup();
  });

  test("declaration keeps the four R1 tiers and adds ds-max/high/low, all addressable", () => {
    const globs = declaration.blockedModels ?? [];
    for (const name of DECLARATION_TIERS) {
      const id = `virtual.anthropic.global.${name}`;
      const expected = DS_TIERS[name] ?? declaration.virtualModels?.[name]?.[0] ?? "";
      expect(expected, name).not.toBe("");
      expect(isBlockedCanonicalId(expected, globs), name).toBe(false);
      const target = route(declaration, new Catalog([]), parseCanonicalId(id));
      if (name === "sonnet-like" || name === "haiku-like") {
        expect(target.provider, name).toBe("deepseek");
      } else if (name === "opus-like" || name === "fable-like") {
        expect(target.provider, name).toBe("zai");
      } else {
        expect(target.provider, name).toBe(expected.split(".")[0] ?? "");
        expect(target.credentialScope, name).toBe("deepseek");
      }
    }
  });

  test("declaration /v1/tiers lists all tiers with candidates/available and no blocked candidate", async () => {
    const h = createFetchHandler(
      () => runtimeFor(declaration),
      async () => undefined,
      "inference",
    );
    const ownerKey = secretFileValue(fixture.env.PROXY_INBOUND_KEY_PATH ?? "");
    const get = authedGet(ownerKey);
    const res = await h(get("/v1/tiers"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      tiers: Array<{
        name: string;
        candidates: string[];
        available: string[];
        resolution: string | null;
      }>;
    };
    expect(json.tiers.map((t) => t.name)).toEqual([...DECLARATION_TIERS]);
    const globs = declaration.blockedModels ?? [];
    for (const tier of json.tiers) {
      const configured = declaration.virtualModels?.[tier.name] ?? [];
      expect(tier.candidates, tier.name).toEqual([...configured]);
      expect(tier.available, tier.name).toEqual([...configured]);
      expect(tier.resolution, tier.name).toBe(configured[0] ?? null);
      for (const candidate of tier.candidates) {
        expect(isBlockedCanonicalId(candidate, globs), candidate).toBe(false);
      }
      if (tier.name in DS_TIERS) {
        expect(tier.resolution, tier.name).toBe(DS_TIERS[tier.name] ?? "");
      }
    }
  });

  test("declaration /v1/models lists virtual tier ids with candidates/available", async () => {
    const h = createFetchHandler(
      () => runtimeFor(declaration),
      async () => undefined,
      "inference",
    );
    const ownerKey = secretFileValue(fixture.env.PROXY_INBOUND_KEY_PATH ?? "");
    const res = await h(authedGet(ownerKey)("/v1/models"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: Array<{
        id: string;
        aliasOf?: string | null;
        candidates?: string[];
        available?: string[];
      }>;
    };
    for (const name of DECLARATION_TIERS) {
      const expected = declaration.virtualModels?.[name] ?? [];
      const entry = json.data.find((m) => m.id === `virtual.anthropic.global.${name}`);
      expect(entry, name).toBeDefined();
      expect(entry?.candidates, name).toEqual([...expected]);
      expect(entry?.available, name).toEqual([...expected]);
      expect(entry?.aliasOf, name).toBe(expected[0] ?? null);
    }
  });

  test("config.example.jsonc shape: four R1 tiers, ds-* clones, no blocked provider/candidate", async () => {
    const exampleText = readFileSync("config.example.jsonc", "utf8");
    const example = await loadConfig("config.example.jsonc", {
      PROXY_INBOUND_KEY_FILE: "secrets/proxy_inbound_key",
      ADMIN_KEY_FILE: "secrets/admin_key",
    });
    expect(example.loadWarnings).toBeUndefined();

    const globs = example.blockedModels ?? [];
    expect(globs.length).toBeGreaterThan(0);
    expect(Object.keys(example.providers.external)).not.toContain("meta");
    for (const [key, provider] of Object.entries(example.providers.external)) {
      const backend = provider.type === "anthropic" ? "anthropic" : "openai";
      expect(isBlockedCanonicalId(`${key}.${backend}.global.`, globs), key).toBe(false);
    }
    for (const name of TIER_NAMES) {
      expect(example.virtualModels?.[name]?.length ?? 0, name).toBeGreaterThan(0);
    }
    for (const name of Object.keys(DS_TIERS)) {
      expect(example.virtualModels?.[name], name).toEqual([DS_TIERS[name] ?? ""]);
    }
    for (const [tier, entries] of Object.entries(example.virtualModels ?? {})) {
      for (const entry of entries) {
        expect(isBlockedCanonicalId(entry, globs), `${tier}:${entry}`).toBe(false);
      }
    }
    // Clone shape + reasoning capability illustrated in the example.
    expect(example.providers.external["deepseek-max"]?.cloneOf).toBe("deepseek");
    expect(example.providers.external["deepseek-max"]?.reasoning?.defaultEffort).toBe("max");
    expect(example.providers.external.deepseek?.reasoning?.wire).toBe("anthropic_reasoning_effort");
    expect(example.providers.external.eurouter?.reasoning?.wire).toBe("openai_reasoning_effort");
    // Inbound key object shape (label + keyFile) with env path interpolation.
    expect(example.inboundAuth.keys[0]).toEqual({
      label: "owner",
      secret: { kind: "file", path: "secrets/proxy_inbound_key" },
    });
    // Schema surface documented in the shipped example.
    for (const marker of [
      '"cloneOf"',
      '"reasoning"',
      '"blockedModels"',
      '"contextWindowTokens"',
      '"defaultEffort"',
      '"keyFile"',
      '"tls"',
      '"certFile"',
      "deepseek-flash",
    ]) {
      expect(exampleText, marker).toContain(marker);
    }
  });
});
