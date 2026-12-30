/**
 * Production declaration (`deploy/config.jsonc`) — secret-free config contract
 * (Task 6.1; R1, R2, R6, R11, H1, H2, H3, R26).
 *
 * Loads the real declaration through `loadConfig` hermetically (temp 0600
 * secret files, env `*_FILE`/`*_PATH` values pointing at them) and asserts:
 * the provider/reasoning/clone/context-window shape, exact virtual tiers
 * (incl. ds-max/high/low), the 13 role keys + owner key with limits and
 * defaultEffort, admin + TLS + logging, structured R2 (no blocked candidate or
 * provider; blocked ids never resolve; /v1/tiers omits them), and that every
 * credential/key file value is an env-file/path reference (no secrets in the
 * file). Never a text grep for "meta" — the blocklist literal itself contains it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { loadConfig, type ProxyConfig } from "../src/config.ts";
import { ModelNotFoundError } from "../src/errors.ts";
import { isBlockedCanonicalId } from "../src/model/blocklist.ts";
import { formatCanonicalId, parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog, discoverExternalCatalog } from "../src/model/catalog.ts";
import { route, routeCandidates, virtualTierStatuses } from "../src/router.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";
import {
  createDeployEnv,
  type DeployEnvFixture,
  deployEnvRefs,
  secretFileValue,
} from "./helpers/deploy-env.ts";
import { installFetchMock } from "./helpers/fetch-mock.ts";

const DECLARATION = "deploy/config.jsonc";
const declarationText = readFileSync(DECLARATION, "utf8");

const TIER_NAMES = [
  "sonnet-like",
  "haiku-like",
  "opus-like",
  "fable-like",
  "ds-max",
  "ds-high",
  "ds-low",
] as const;

const OPUS_FABLE = [
  "zai.anthropic.global.glm-5.4",
  "deepseek.anthropic.global.deepseek-flash",
  "eurouter.openai.global.kimi-k3.1-pro",
];

/** Role key matrix (R6/R11): label, contextWindowTokens, defaultEffort. */
const ROLE_KEYS = [
  ["orchestrator", 400000, "high"],
  ["worker-1", 400000, "high"],
  ["worker-2", 400000, "high"],
  ["worker-3", 400000, "high"],
  ["security-review", 300000, "max"],
  ["code-review", 300000, "max"],
  ["reliability", 300000, "high"],
  ["ai-review", 256000, "high"],
  ["design", 256000, "high"],
  ["improver", 256000, "high"],
  ["compliance", 200000, "high"],
  ["performance", 256000, "low"],
  ["coordinator", 300000, "high"],
] as const;

function rolePathVar(label: string): string {
  return `CCPP_KEY_${label.toUpperCase().replaceAll("-", "_")}_PATH`;
}

let fixture: DeployEnvFixture;
let cfg: ProxyConfig;

beforeAll(async () => {
  fixture = createDeployEnv(declarationText);
  cfg = await loadConfig(DECLARATION, fixture.env);
});

afterAll(() => {
  fixture.cleanup();
});

function envValue(name: string): string {
  const value = fixture.env[name];
  if (value === undefined) throw new Error(`missing test env value for ${name}`);
  return value;
}

function inferenceHandler(config: ProxyConfig): (req: Request) => Promise<Response> {
  const runtime = {
    config,
    tokenProvider: null,
    catalogManager: { current: () => new Catalog([]), stop: () => {} },
    logStore: { isEnabled: () => false, captureActive: () => false },
  } as unknown as Runtime;
  return createFetchHandler(
    () => runtime,
    async () => undefined,
    "inference",
  );
}

function ownerAuthHeader(): Record<string, string> {
  const ownerKey = secretFileValue(envValue("PROXY_INBOUND_KEY_PATH"));
  return { authorization: `Bearer ${ownerKey}` };
}

describe("deploy/config.jsonc — declaration loads cleanly", () => {
  test("loads with zero load warnings using temp 0600 secret files", () => {
    expect(cfg.loadWarnings).toBeUndefined();
  });

  test("server TLS uses the TLS_*_PATH path refs; tlsPort 8789 dual inference; admin inherits TLS on 8788", () => {
    expect(cfg.server).toEqual({
      host: "127.0.0.1",
      port: 8787,
      tlsPort: 8789,
      tls: {
        certFile: envValue("TLS_CERT_PATH"),
        keyFile: envValue("TLS_KEY_PATH"),
      },
    });
    expect(cfg.admin).toEqual({
      port: 8788,
      keys: [
        {
          label: "owner",
          secret: { kind: "file", path: envValue("CCPP_ADMIN_KEY_PATH") },
        },
      ],
    });
    // Admin TLS is inherited from server.tls (no separate admin.tls/host).
    expect(cfg.admin?.tls).toBeUndefined();
    expect(cfg.admin?.host).toBeUndefined();
  });

  test("logging enabled with every capture module off; production settings preserved", () => {
    expect(cfg.logging.enabled).toBe(true);
    expect(cfg.logging.capture).toEqual({
      systemPrompts: false,
      chatTurns: false,
      upstreamErrors: false,
    });
    expect(cfg.logging.dir).toBe("./logs");
    expect(cfg.logging.retentionDays).toBe(30);

    expect(cfg.primaryRegion).toBe("us");
    expect(cfg.profilePreference).toBe("global");
    expect(cfg.refreshIntervalMinutes).toBe(60);
    expect(cfg.claudeFallbackToMantle).toBe(false);
    expect(cfg.regions).toEqual([
      { key: "us", awsRegion: "us-east-1" },
      { key: "eu", awsRegion: "eu-west-1" },
    ]);
    expect(cfg.limits).toEqual({
      maxMessages: 100000,
      maxContentBlocksPerMessage: 10000,
      maxTools: 1000,
    });
    expect(cfg.maxFailoverAttempts).toBe(8);
    expect(cfg.stickySessions).toBe(true);
    expect(cfg.servingChangePing).toBe(true);
    expect(cfg.chatPage.enabled).toBe(true);
    expect(cfg.tokenOptimization).toBeUndefined();
  });

  test("bedrock credential is the BEDROCK_API_KEY_FILE ref with standard hosts", () => {
    expect(cfg.providers.bedrock?.credential).toEqual({
      kind: "file",
      envVar: "BEDROCK_API_KEY_FILE",
    });
    expect(cfg.providers.bedrock?.hosts).toEqual({
      converse: "bedrock-runtime.{region}.amazonaws.com",
      mantle: "bedrock-mantle.{region}.api.aws",
      control: "bedrock.{region}.amazonaws.com",
    });
  });
});

describe("deploy/config.jsonc — providers, clones, reasoning, context windows", () => {
  test("provider set: no blocked/Meta provider; deepseek clones, zai, eurouter, gemini, mistral", () => {
    const keys = Object.keys(cfg.providers.external).sort();
    expect(keys).toEqual(
      [
        "deepseek",
        "deepseek-max",
        "deepseek-high",
        "deepseek-low",
        "zai",
        "eurouter",
        "gemini",
        "mistral",
      ].sort(),
    );
    expect(keys).not.toContain("meta");
  });

  test("every external provider carries an env-file credential ref ending _FILE", () => {
    for (const [key, provider] of Object.entries(cfg.providers.external)) {
      expect(provider.credentials.length, key).toBeGreaterThan(0);
      for (const entry of provider.credentials) {
        const secret = entry.credential;
        expect(typeof secret, key).toBe("object");
        if (typeof secret === "string") throw new Error(`${key}: expected a ref, got a literal`);
        expect(secret.kind, key).toBe("file");
        expect("envVar" in secret ? secret.envVar : "", key).toMatch(/_FILE$/);
      }
    }
  });

  test("deepseek base: anthropic wire reasoning + 600000 context window", () => {
    const ds = cfg.providers.external.deepseek;
    expect(ds?.type).toBe("anthropic");
    expect(ds?.auth).toBe("x-api-key");
    expect(ds?.baseUrl).toBe("https://api.deepseek.com/anthropic");
    expect(ds?.countTokens).toBe(true);
    expect(ds?.modelsUrl).toBe("https://api.deepseek.com/v1/models");
    expect(ds?.credential).toEqual({ kind: "file", envVar: "DEEPSEEK_API_KEY_FILE" });
    expect(ds?.reasoning?.wire).toBe("anthropic_reasoning_effort");
    expect(ds?.contextWindows).toEqual([{ pattern: "^deepseek-", tokens: 600000 }]);
  });

  test("deepseek clones inherit transport/credentials/pool/contextWindows and override effort", () => {
    const base = cfg.providers.external.deepseek;
    const expected: Array<[string, "max" | "high" | "low"]> = [
      ["deepseek-max", "max"],
      ["deepseek-high", "high"],
      ["deepseek-low", "low"],
    ];
    for (const [name, effort] of expected) {
      const clone = cfg.providers.external[name];
      expect(clone?.cloneOf, name).toBe("deepseek");
      expect(clone?.reasoning?.wire, name).toBe("anthropic_reasoning_effort");
      expect(clone?.reasoning?.defaultEffort, name).toBe(effort);
      // By-reference inheritance: shared pool + contextWindows.
      expect(clone?.credentials, name).toBe(base?.credentials);
      expect(clone?.contextWindows, name).toBe(base?.contextWindows);
      expect(clone?.baseUrl, name).toBe(base?.baseUrl);
      expect(clone?.modelsUrl, name).toBe(base?.modelsUrl);

      const target = route(
        cfg,
        new Catalog([]),
        parseCanonicalId(`${name}.anthropic.global.deepseek-flash`),
      );
      expect(target.provider, name).toBe(name);
      expect(target.credentialScope, name).toBe("deepseek");
      expect(target.translationPath, name).toBe("passthrough");
      expect(target.reasoning?.wire, name).toBe("anthropic_reasoning_effort");
      expect(target.reasoning?.defaultEffort, name).toBe(effort);
      expect(target.contextWindowTokens, name).toBe(600000);
      expect(target.credentials, name).toEqual(base?.credentials);
    }
  });

  test("zai: native anthropic wire (same as production), 2-file pool, no zaiWire, reasoning anthropic_reasoning_effort", () => {
    const zai = cfg.providers.external.zai;
    expect(zai?.type).toBe("anthropic");
    expect(zai?.auth).toBe("bearer");
    expect(zai?.baseUrl).toBe("https://api.z.ai/api/anthropic");
    expect(zai?.modelsUrl).toBe("https://api.z.ai/api/paas/v4/models");
    expect(zai?.countTokens).toBe(true);
    expect(zai?.accountScoped).toBe(true);
    // Live production pool: primary + secondary only (tertiary..quinary are
    // documented optional future entries, not active missing-file refs).
    expect(zai?.credentials).toEqual([
      { credential: { kind: "file", envVar: "ZAI_API_KEY_FILE" }, label: "primary" },
      { credential: { kind: "file", envVar: "ZAI_API_KEY_SECONDARY_FILE" }, label: "secondary" },
    ]);
    expect(zai?.zaiWire).toBeUndefined();
    expect(zai?.reasoning?.wire).toBe("anthropic_reasoning_effort");
    expect(zai?.contextWindows).toEqual([{ pattern: "^glm-5\\.(2|3|4)", tokens: 1000000 }]);

    const target = route(cfg, new Catalog([]), parseCanonicalId("zai.anthropic.global.glm-5.4"));
    expect(target.provider).toBe("zai");
    expect(target.translationPath).toBe("passthrough");
    expect(target.reasoning?.wire).toBe("anthropic_reasoning_effort");
    expect(target.zaiWire).toBeUndefined();
    expect(target.contextWindowTokens).toBe(1000000);
  });

  test("zai discovery and /v1/models list the same canonical id as the tier candidate", async () => {
    const mock = installFetchMock({
      status: 200,
      json: { data: [{ id: "glm-5.4" }] },
      headers: { "content-type": "application/json" },
    });
    let discovered: Awaited<ReturnType<typeof discoverExternalCatalog>>;
    try {
      discovered = await discoverExternalCatalog(cfg);
    } finally {
      mock.restore();
    }
    const zaiRequests = mock.requests.filter(
      (r) => r.url === "https://api.z.ai/api/paas/v4/models",
    );
    expect(zaiRequests).toHaveLength(1);
    const zaiModel = discovered.models.find(
      (m) => m.provider === "zai" && m.nativeModelId === "glm-5.4",
    );
    expect(zaiModel?.backend).toBe("anthropic");
    expect(zaiModel?.regionKey).toBe("global");
    const canonical = formatCanonicalId({
      provider: zaiModel?.provider ?? "",
      backend: zaiModel?.backend ?? "converse",
      profilePrefix: zaiModel?.regionKey ?? "",
      nativeModelId: zaiModel?.nativeModelId ?? "",
    });
    expect(canonical).toBe("zai.anthropic.global.glm-5.4");
    expect(cfg.virtualModels?.["opus-like"]?.[0]).toBe(canonical);

    const runtime = {
      config: cfg,
      tokenProvider: null,
      catalogManager: {
        current: () => new Catalog(discovered.models, discovered.statuses),
        stop: () => {},
      },
      logStore: { isEnabled: () => false, captureActive: () => false },
    } as unknown as Runtime;
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "inference",
    );
    const res = await h(new Request("http://localhost/v1/models", { headers: ownerAuthHeader() }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: Array<{ id: string; candidates?: string[] }>;
    };
    expect(json.data.some((m) => m.id === "zai.anthropic.global.glm-5.4")).toBe(true);
    const opus = json.data.find((m) => m.id === "virtual.anthropic.global.opus-like");
    expect(opus?.candidates?.[0]).toBe("zai.anthropic.global.glm-5.4");
  });

  test("eurouter/gemini: openai_reasoning_effort; mistral: wire none (upstream rejects field); verified contextWindows", () => {
    const eurouter = cfg.providers.external.eurouter;
    expect(eurouter?.type).toBe("openai");
    expect(eurouter?.credential).toEqual({ kind: "file", envVar: "EUROUTER_API_KEY_FILE" });
    expect(eurouter?.baseUrl).toBe("https://api.eurouter.ai/v1");
    expect(eurouter?.modelsUrl).toBe("https://api.eurouter.ai/v1/models");
    expect(eurouter?.reasoning?.wire).toBe("openai_reasoning_effort");
    expect(
      route(cfg, new Catalog([]), parseCanonicalId("eurouter.openai.global.kimi-k3.1-pro"))
        .contextWindowTokens,
    ).toBe(1048576);

    const gemini = cfg.providers.external.gemini;
    expect(gemini?.type).toBe("openai");
    expect(gemini?.credential).toEqual({ kind: "file", envVar: "GEMINI_API_KEY_FILE" });
    expect(gemini?.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(gemini?.modelsUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai/models",
    );
    expect(gemini?.reasoning?.wire).toBe("openai_reasoning_effort");
    expect(
      route(cfg, new Catalog([]), parseCanonicalId("gemini.openai.global.gemini-4-carbon"))
        .contextWindowTokens,
    ).toBe(1000000);
    expect(
      route(cfg, new Catalog([]), parseCanonicalId("gemini.openai.global.gemini-live-1"))
        .contextWindowTokens,
    ).toBe(128000);

    const mistral = cfg.providers.external.mistral;
    expect(mistral?.type).toBe("openai");
    expect(mistral?.credential).toEqual({ kind: "file", envVar: "MISTRAL_API_KEY_FILE" });
    expect(mistral?.baseUrl).toBe("https://api.mistral.ai/v1");
    expect(mistral?.modelsUrl).toBe("https://api.mistral.ai/v1/models");
    expect(mistral?.reasoning?.wire).toBe("none");
    expect(
      route(cfg, new Catalog([]), parseCanonicalId("mistral.openai.global.mistral-large-4"))
        .contextWindowTokens,
    ).toBe(1000000);
    expect(
      route(cfg, new Catalog([]), parseCanonicalId("mistral.openai.global.mistral-large-3"))
        .contextWindowTokens,
    ).toBe(256000);
  });

  test("every external provider declares contextWindows (doctor-warning-free)", () => {
    for (const [key, provider] of Object.entries(cfg.providers.external)) {
      if (provider.cloneOf !== undefined) continue; // inherits the base's rules
      expect(provider.contextWindows?.length ?? 0, key).toBeGreaterThan(0);
    }
  });
});

describe("deploy/config.jsonc — virtual tiers", () => {
  test("exact tier map: four R1 tiers + ds-max/high/low clone tiers", () => {
    expect(cfg.virtualModels).toEqual({
      "sonnet-like": ["deepseek.anthropic.global.deepseek-flash"],
      "haiku-like": ["deepseek.anthropic.global.deepseek-flash"],
      "opus-like": OPUS_FABLE,
      "fable-like": OPUS_FABLE,
      "ds-max": ["deepseek-max.anthropic.global.deepseek-flash"],
      "ds-high": ["deepseek-high.anthropic.global.deepseek-flash"],
      "ds-low": ["deepseek-low.anthropic.global.deepseek-flash"],
    });
    expect(Object.keys(cfg.virtualModels ?? {})).toEqual([...TIER_NAMES]);
  });
});

describe("deploy/config.jsonc — structured R2 (blocked models)", () => {
  const blocked = ["meta.*", "*muse-ember*"];

  test("declares the exact blocklist and no blocked candidate or provider exists", () => {
    expect(cfg.blockedModels).toEqual(blocked);
    const globs = cfg.blockedModels ?? [];
    for (const [key, provider] of Object.entries(cfg.providers.external)) {
      const backend = provider.type === "anthropic" ? "anthropic" : "openai";
      expect(isBlockedCanonicalId(`${key}.${backend}.global.`, globs), key).toBe(false);
    }
    for (const [tier, entries] of Object.entries(cfg.virtualModels ?? {})) {
      for (const entry of entries) {
        expect(isBlockedCanonicalId(entry, globs), `${tier}:${entry}`).toBe(false);
      }
    }
  });

  test("blocked canonical ids never route and are recorded as blocked by policy", () => {
    const blockedIds = [
      "meta.anthropic.global.muse-ember-1.1",
      "eurouter.openai.global.some-muse-ember-variant",
    ];
    for (const id of blockedIds) {
      let caught: unknown;
      try {
        route(cfg, new Catalog([]), parseCanonicalId(id));
      } catch (err) {
        caught = err;
      }
      expect(caught, id).toBeInstanceOf(ModelNotFoundError);
      expect((caught as Error).message, id).toContain("blocked by configuration");
    }
    const expansion = routeCandidates(cfg, new Catalog([]), [
      "meta.anthropic.global.muse-ember-1.1",
      "deepseek.anthropic.global.deepseek-flash",
    ]);
    expect(expansion.sources).toEqual(["deepseek.anthropic.global.deepseek-flash"]);
    expect(expansion.reasons[0]).toBe("blocked by policy");
  });

  test("tier statuses and public /v1/tiers + /v1/models never expose a blocked candidate", async () => {
    const globs = cfg.blockedModels ?? [];
    for (const tier of virtualTierStatuses(cfg, new Catalog([]))) {
      for (const candidate of tier.candidates) {
        expect(isBlockedCanonicalId(candidate, globs), `${tier.name}:${candidate}`).toBe(false);
      }
    }
    const h = inferenceHandler(cfg);
    const tiersRes = await h(
      new Request("http://localhost/v1/tiers", { headers: ownerAuthHeader() }),
    );
    expect(tiersRes.status).toBe(200);
    const tiersJson = (await tiersRes.json()) as {
      tiers: Array<{
        name: string;
        candidates: string[];
        available: string[];
        resolution: string | null;
      }>;
    };
    expect(tiersJson.tiers.map((t) => t.name)).toEqual([...TIER_NAMES]);
    for (const tier of tiersJson.tiers) {
      for (const candidate of [...tier.candidates, ...tier.available]) {
        expect(isBlockedCanonicalId(candidate, globs), `${tier.name}:${candidate}`).toBe(false);
      }
      if (tier.resolution !== null) {
        expect(isBlockedCanonicalId(tier.resolution, globs)).toBe(false);
      }
    }

    const modelsRes = await h(
      new Request("http://localhost/v1/models", { headers: ownerAuthHeader() }),
    );
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      data: Array<{ id: string; candidates?: string[]; available?: string[] }>;
    };
    for (const entry of modelsJson.data) {
      expect(isBlockedCanonicalId(entry.id, globs), entry.id).toBe(false);
      for (const candidate of [...(entry.candidates ?? []), ...(entry.available ?? [])]) {
        expect(isBlockedCanonicalId(candidate, globs), candidate).toBe(false);
      }
    }
  });
});

describe("deploy/config.jsonc — inbound + admin keys", () => {
  test("owner key plus 13 role keys: labels, limits, defaultEffort, path refs", () => {
    expect(cfg.inboundAuth.ephemeralKey).toBeUndefined();
    expect(cfg.inboundAuth.keys).toHaveLength(14);
    const owner = cfg.inboundAuth.keys.find((k) => k.label === "owner");
    expect(owner).toEqual({
      label: "owner",
      secret: { kind: "file", path: envValue("PROXY_INBOUND_KEY_PATH") },
    });
    for (const [label, limit, effort] of ROLE_KEYS) {
      const entry = cfg.inboundAuth.keys.find((k) => k.label === label);
      expect(entry, label).toEqual({
        label,
        secret: { kind: "file", path: envValue(rolePathVar(label)) },
        contextWindowTokens: limit,
        defaultEffort: effort,
      });
    }
    expect(ROLE_KEYS).toHaveLength(13);
    // 13 role keys + owner = 14 distinct key files.
    const paths = new Set(
      cfg.inboundAuth.keys.map((k) => ("path" in k.secret ? k.secret.path : "")),
    );
    expect(paths.size).toBe(14);
  });

  test("declaration still mints an ephemeral key when inbound keyFile path refs are unset", async () => {
    // Keep structural fields (TLS) resolvable, drop only the inbound key paths.
    const env: Record<string, string> = { ...fixture.env };
    for (const name of deployEnvRefs(declarationText)) {
      if (name === "PROXY_INBOUND_KEY_PATH" || name.startsWith("CCPP_KEY_")) delete env[name];
    }
    const degraded = await loadConfig(DECLARATION, env);
    expect(degraded.inboundAuth.ephemeralKey).toBe(true);
    expect(degraded.inboundAuth.keys).toHaveLength(1);
    expect(degraded.inboundAuth.keys[0]?.label).toBe("ephemeral");
  });
});

describe("deploy/config.jsonc — secret-free guarantees", () => {
  test("no secret-looking literal values in the declaration", () => {
    for (const needle of [
      "sk-",
      "ccpp_",
      "LLM_",
      "REPLACE_ME",
      "BEGIN PRIVATE KEY",
      "BEGIN CERTIFICATE",
      "change-me-to-a-strong-random-string",
    ]) {
      expect(declarationText).not.toContain(needle);
    }
  });

  test("every credential/keyFile/certFile/TLS path is an env ref; all refs are *_FILE or *_PATH", () => {
    const refs = deployEnvRefs(declarationText);
    expect(refs.length).toBeGreaterThan(0);
    for (const name of refs) {
      expect(name, name).toMatch(/_(FILE|PATH)$/);
    }
    const credentialValues = [...declarationText.matchAll(/"credential":\s*"([^"]*)"/g)].map(
      (m) => m[1] ?? "",
    );
    expect(credentialValues.length).toBeGreaterThan(0);
    for (const value of credentialValues) {
      expect(value).toMatch(/^\$\{[A-Z0-9_]+_FILE\}$/);
    }
    const keyFileValues = [...declarationText.matchAll(/"keyFile":\s*"([^"]*)"/g)].map(
      (m) => m[1] ?? "",
    );
    // 14 inbound keys + 1 admin key + the TLS key file.
    expect(keyFileValues.length).toBeGreaterThanOrEqual(16);
    for (const value of keyFileValues) {
      expect(value).toMatch(/^\$\{[A-Z0-9_]+_PATH\}$/);
    }
    const certFileValues = [...declarationText.matchAll(/"certFile":\s*"([^"]*)"/g)].map(
      (m) => m[1] ?? "",
    );
    expect(certFileValues.length).toBeGreaterThanOrEqual(1);
    for (const value of certFileValues) {
      expect(value).toMatch(/^\$\{[A-Z0-9_]+_PATH\}$/);
    }
  });

  test(".env.example documents every *_FILE / *_PATH variable used by the declaration", () => {
    const envExample = readFileSync(".env.example", "utf8");
    for (const name of deployEnvRefs(declarationText)) {
      expect(envExample, name).toContain(name);
    }
  });
});
