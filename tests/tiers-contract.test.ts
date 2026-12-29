/**
 * R1 pinning contract (design §5): the four virtual tier ids
 * virtual.anthropic.global.{opus-like,sonnet-like,haiku-like,fable-like} stay
 * routable and appear in both /v1/models (with candidates/available) and
 * /v1/tiers.
 */
import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config.ts";
import { Catalog, type DiscoveredModel } from "../src/model/catalog.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";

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
