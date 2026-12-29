/**
 * Router tests — driven by a REAL catalog discovered from live Bedrock.
 * No mocks: the Catalog is built from live discovery, then routing decisions
 * are asserted against it.
 *
 * Required env: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, (AWS_SESSION_TOKEN).
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { generateShortLivedBedrockToken } from "../src/auth/bedrock-token.ts";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { ModelNotFoundError } from "../src/errors.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import {
  Catalog,
  CatalogManager,
  createHttpDiscoveryClient,
  type DiscoveredModel,
} from "../src/model/catalog.ts";
import { route, routeCandidates, virtualTierStatuses } from "../src/router.ts";
import { awsCreds, describeLive } from "./helpers/live.ts";

const CONFIG: ProxyConfig = validateConfig({
  server: { host: "127.0.0.1", port: 8787 },
  inboundAuth: { keys: ["test"] },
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
      credential: "unused",
      hosts: {
        converse: "bedrock-runtime.{region}.amazonaws.com",
        mantle: "bedrock-mantle.{region}.api.aws",
        control: "bedrock.{region}.amazonaws.com",
      },
    },
  },
});

let catalog: Catalog;

describeLive("route (against live catalog)", () => {
  beforeAll(async () => {
    const { accessKeyId, secretAccessKey, sessionToken } = awsCreds();
    const client = createHttpDiscoveryClient(CONFIG, (awsRegion) =>
      generateShortLivedBedrockToken({
        credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) },
        region: awsRegion,
        expiresInSeconds: 900,
      }),
    );
    const mgr = await CatalogManager.start(CONFIG, client);
    catalog = mgr.current();
    mgr.stop();
  });

  test("converse + Claude -> Path C (Converse translation), NOT passthrough", () => {
    // Pick a real discovered Claude converse model.
    const claude = catalog.models.find((m) => m.backend === "converse" && m.isAnthropic);
    expect(claude).toBeDefined();
    if (!claude) return;
    const id = parseCanonicalId(`bedrock.converse.us.${claude.nativeModelId}`);
    const t = route(CONFIG, catalog, id);
    // The converse backend ALWAYS uses the Converse API — even for Claude.
    expect(t.translationPath).toBe("converse");
    expect(t.origin).toBe("https://bedrock-runtime.us-east-1.amazonaws.com");
    expect(t.path).toContain("/model/");
    expect(t.path).toContain("/converse");
    expect(t.streamPath).toContain("/converse-stream");
    // Claude on converse is inference-profile-only -> resolved to a profile id.
    expect(t.invocationId.startsWith("us.") || t.invocationId.startsWith("global.")).toBe(true);
    expect(t.isAnthropic).toBe(true);
  });

  test("converse + non-Claude -> converse path with /model/{id}/converse", () => {
    const nc = catalog.models.find(
      (m) =>
        m.backend === "converse" && !m.isAnthropic && (m.profiles.length > 0 || m.supportsOnDemand),
    );
    expect(nc).toBeDefined();
    if (!nc) return;
    const id = parseCanonicalId(`bedrock.converse.us.${nc.nativeModelId}`);
    const t = route(CONFIG, catalog, id);
    expect(t.translationPath).toBe("converse");
    expect(t.path).toContain("/model/");
    expect(t.path).toContain("/converse");
    expect(t.streamPath).toContain("/converse-stream");
    expect(t.countTokensPath).toBeUndefined();
    expect(t.isAnthropic).toBe(false);
  });

  test("mantle + non-Claude -> mantle path /v1/chat/completions, bare id", () => {
    const nc = catalog.models.find((m) => m.backend === "mantle" && !m.isAnthropic);
    expect(nc).toBeDefined();
    if (!nc) return;
    const id = parseCanonicalId(`bedrock.mantle.us.${nc.nativeModelId}`);
    const t = route(CONFIG, catalog, id);
    expect(t.translationPath).toBe("mantle");
    expect(t.path).toBe("https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions");
    expect(t.invocationId).toBe(nc.nativeModelId);
  });

  test("global prefix routes to primary region host", () => {
    const claude = catalog.models.find((m) => m.backend === "converse" && m.isAnthropic);
    if (!claude) return;
    const id = parseCanonicalId(`bedrock.converse.global.${claude.nativeModelId}`);
    const t = route(CONFIG, catalog, id);
    expect(t.awsRegion).toBe("us-east-1"); // primaryRegion=us
  });

  test("eu prefix routes to eu-west-1 host", () => {
    const euModel = catalog.models.find((m) => m.regionKey === "eu" && m.backend === "converse");
    if (!euModel) return;
    const id = parseCanonicalId(`bedrock.converse.eu.${euModel.nativeModelId}`);
    const t = route(CONFIG, catalog, id);
    expect(t.origin).toContain("eu-west-1");
  });

  test("unknown model throws ModelNotFoundError", () => {
    const id = parseCanonicalId("bedrock.converse.us.nonexistent.model-v99:0");
    expect(() => route(CONFIG, catalog, id)).toThrow();
  });
});

// ── claudeFallbackToMantle (route-time fallback) ─────────────────────────────
// Hermetic: a fixed Catalog + validateConfig, no live discovery.

const CLAUDE_MODEL = "claude-3-5-sonnet-20241022";
const NONCLAUDE_MODEL = "amazon.nova-lite-v1:0";

/** A converse Claude entry that CANNOT be invoked on Converse. */
const converseClaudeNoProfile: DiscoveredModel = {
  provider: "bedrock",
  awsRegion: "us-east-1",
  regionKey: "us",
  backend: "converse",
  nativeModelId: CLAUDE_MODEL,
  isAnthropic: true,
  supportsOnDemand: false,
  profiles: [],
  streaming: true,
};

const converseNonClaudeNoProfile: DiscoveredModel = {
  provider: "bedrock",
  awsRegion: "us-east-1",
  regionKey: "us",
  backend: "converse",
  nativeModelId: NONCLAUDE_MODEL,
  isAnthropic: false,
  supportsOnDemand: false,
  profiles: [],
  streaming: true,
};

function fbConfig(claudeFallbackToMantle: boolean): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["test"] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      bedrock: {
        credential: "bedrock-api-key-test",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
    },
    logging: { enabled: false },
    chatPage: { enabled: false },
  });
}

describe("route() claudeFallbackToMantle", () => {
  test("flag on + a Claude converse id with no resolvable profile -> mantle passthrough", () => {
    const id = parseCanonicalId(`bedrock.converse.us.${CLAUDE_MODEL}`);
    const t = route(fbConfig(true), new Catalog([converseClaudeNoProfile]), id);
    expect(t.provider).toBe("bedrock");
    expect(t.backend).toBe("mantle");
    expect(t.translationPath).toBe("passthrough");
    expect(t.isAnthropic).toBe(true);
    expect(t.path).toBe("https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages");
    expect(t.countTokensPath).toBe(
      "https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages/count_tokens",
    );
    // The native id is passed through unchanged (Mantle's route takes bare ids).
    expect(t.invocationId).toBe(CLAUDE_MODEL);
  });

  test("flag on + a Claude converse id absent from the catalog -> mantle passthrough", () => {
    const id = parseCanonicalId(`bedrock.converse.us.${CLAUDE_MODEL}`);
    const t = route(fbConfig(true), new Catalog([]), id);
    expect(t.translationPath).toBe("passthrough");
    expect(t.isAnthropic).toBe(true);
    expect(t.path).toContain("/anthropic/v1/messages");
    expect(t.countTokensPath).toContain("/anthropic/v1/messages/count_tokens");
  });

  test("flag off -> a Claude converse id with no resolvable profile still throws", () => {
    const id = parseCanonicalId(`bedrock.converse.us.${CLAUDE_MODEL}`);
    expect(() => route(fbConfig(false), new Catalog([converseClaudeNoProfile]), id)).toThrow(
      ModelNotFoundError,
    );
    expect(() => route(fbConfig(false), new Catalog([]), id)).toThrow(ModelNotFoundError);
  });

  test("flag on + a NON-Claude model with no profile still throws (isAnthropic gate)", () => {
    const id = parseCanonicalId(`bedrock.converse.us.${NONCLAUDE_MODEL}`);
    // Falling a non-Claude id onto Path M would be a different translation, not
    // a fallback — the gate must keep the ModelNotFoundError.
    expect(() => route(fbConfig(true), new Catalog([converseNonClaudeNoProfile]), id)).toThrow(
      ModelNotFoundError,
    );
    expect(() => route(fbConfig(true), new Catalog([]), id)).toThrow(ModelNotFoundError);
  });
});

// ── blockedModels glob enforcement (R2) ──────────────────────────────────────
// Hermetic: fixed Catalog + validateConfig, no live discovery.

function blockedConfig(overrides?: {
  blockedModels?: string[];
  virtualModels?: Record<string, string[]>;
}): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["test"] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      bedrock: {
        credential: "bedrock-api-key-test",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
      meta: {
        type: "anthropic",
        credential: "meta-key",
        auth: "x-api-key",
        baseUrl: "https://api.meta.ai",
        countTokens: true,
        modelsUrl: "https://api.meta.ai/v1/models",
      },
      deepseek: {
        type: "anthropic",
        credential: "deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        countTokens: true,
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    },
    ...(overrides?.blockedModels !== undefined
      ? { blockedModels: overrides.blockedModels }
      : { blockedModels: ["meta.*", "*muse-ember*"] }),
    ...(overrides?.virtualModels !== undefined ? { virtualModels: overrides.virtualModels } : {}),
    logging: { enabled: false },
    chatPage: { enabled: false },
  });
}

const NOVA: DiscoveredModel = {
  provider: "bedrock",
  awsRegion: "us-east-1",
  regionKey: "us",
  backend: "converse",
  nativeModelId: NONCLAUDE_MODEL,
  isAnthropic: false,
  supportsOnDemand: true,
  profiles: [],
  streaming: true,
};

describe("route() blockedModels", () => {
  test("a blocked canonical id throws ModelNotFoundError with the block message", () => {
    const id = parseCanonicalId("meta.anthropic.global.muse-ember-1.1");
    try {
      route(blockedConfig(), new Catalog([]), id);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ModelNotFoundError);
      expect(err instanceof Error ? err.message : "").toBe(
        'Model "meta.anthropic.global.muse-ember-1.1" is blocked by configuration',
      );
      expect((err as ModelNotFoundError).status).toBe(404);
    }
  });

  test("a non-matching model still routes normally", () => {
    const config = blockedConfig({ blockedModels: ["meta.anthropic.global.muse-ember*"] });
    const t = route(
      config,
      new Catalog([]),
      parseCanonicalId("deepseek.anthropic.global.deepseek-chat"),
    );
    expect(t.provider).toBe("deepseek");
    expect(t.translationPath).toBe("passthrough");
    const unblockedMeta = route(
      config,
      new Catalog([]),
      parseCanonicalId("meta.anthropic.global.muse-spark-1.3"),
    );
    expect(unblockedMeta.provider).toBe("meta");
  });

  test("'?' single-char glob blocks via route()", () => {
    const config = blockedConfig({ blockedModels: ["deepseek.anthropic.global.deepseek-flas?"] });
    expect(() =>
      route(config, new Catalog([]), parseCanonicalId("deepseek.anthropic.global.deepseek-flash")),
    ).toThrow(ModelNotFoundError);
    const other = route(
      config,
      new Catalog([]),
      parseCanonicalId("deepseek.anthropic.global.deepseek-chat"),
    );
    expect(other.provider).toBe("deepseek");
  });

  test("a blocked Bedrock model is rejected before catalog lookup", () => {
    const config = blockedConfig({ blockedModels: ["bedrock.converse.us.*"] });
    expect(() =>
      route(
        config,
        new Catalog([NOVA]),
        parseCanonicalId(`bedrock.converse.us.${NONCLAUDE_MODEL}`),
      ),
    ).toThrow('Model "bedrock.converse.us.amazon.nova-lite-v1:0" is blocked by configuration');
  });
});

describe("routeCandidates() / virtualTierStatuses() blockedModels", () => {
  test("blocked tier candidate is skipped with reason 'blocked by policy'", () => {
    const config = blockedConfig({
      blockedModels: ["meta.*"],
      virtualModels: {
        "sonnet-like": [
          "meta.anthropic.global.muse-ember-1.1",
          "deepseek.anthropic.global.deepseek-chat",
        ],
      },
    });
    const expansion = routeCandidates(config, new Catalog([]), [
      "meta.anthropic.global.muse-ember-1.1",
      "deepseek.anthropic.global.deepseek-chat",
    ]);
    expect(expansion.sources).toEqual(["deepseek.anthropic.global.deepseek-chat"]);
    expect(expansion.targets[0]?.provider).toBe("deepseek");
    expect(expansion.reasons).toEqual(["blocked by policy", undefined]);

    const statuses = virtualTierStatuses(config, new Catalog([]));
    expect(statuses[0]?.available).toEqual(["deepseek.anthropic.global.deepseek-chat"]);
    expect(statuses[0]?.reasons[0]).toBe("blocked by policy");
    expect(statuses[0]?.resolution).toBe("deepseek.anthropic.global.deepseek-chat");
    expect(statuses[0]?.candidates).toEqual([
      "meta.anthropic.global.muse-ember-1.1",
      "deepseek.anthropic.global.deepseek-chat",
    ]);
  });

  test("a tier whose only candidate is blocked resolves to nothing and routes to a 404", () => {
    const config = blockedConfig({
      blockedModels: ["meta.*"],
      virtualModels: { "meta-only": ["meta.anthropic.global.muse-ember-1.1"] },
    });
    const statuses = virtualTierStatuses(config, new Catalog([]));
    expect(statuses[0]?.available).toEqual([]);
    expect(statuses[0]?.resolution).toBeNull();
    expect(statuses[0]?.reasons[0]).toBe("blocked by policy");
    try {
      route(config, new Catalog([]), parseCanonicalId("virtual.anthropic.global.meta-only"));
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ModelNotFoundError);
      const msg = err instanceof Error ? err.message : "";
      expect(msg).toContain("meta-only");
      expect(msg).toContain("blocked by policy");
    }
  });

  test("a tier resolves to the next unblocked candidate", () => {
    const config = blockedConfig({
      blockedModels: ["meta.*"],
      virtualModels: {
        "sonnet-like": [
          "meta.anthropic.global.muse-ember-1.1",
          "deepseek.anthropic.global.deepseek-chat",
        ],
      },
    });
    const t = route(
      config,
      new Catalog([]),
      parseCanonicalId("virtual.anthropic.global.sonnet-like"),
    );
    expect(t.provider).toBe("deepseek");
  });
});

/* ------------------------------------------------------------------ *
 * Reasoning capability + credentialScope (hermetic, design §1.4/§1.7)
 * ------------------------------------------------------------------ */

function capabilityConfig(): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["test"] },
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
        credential: "long-term-secret",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
      deepseek: {
        type: "anthropic",
        credential: "k",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        modelsUrl: "https://api.deepseek.com/v1/models",
        reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "high" },
      },
      legacy: {
        type: "anthropic",
        credential: "k",
        auth: "x-api-key",
        baseUrl: "https://api.example.com",
        modelsUrl: "https://api.example.com/v1/models",
        passthroughOutputConfig: true,
        mapThinkingDisabledToLow: true,
      },
      plain: {
        type: "anthropic",
        credential: "k",
        auth: "x-api-key",
        baseUrl: "https://api.example.com",
        modelsUrl: "https://api.example.com/v1/models",
      },
      zai: {
        type: "openai",
        credential: "k",
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/paas/v4",
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
        zaiWire: { forcedThinkingModels: [], reasoningEffortModels: [] },
      },
      "zai-explicit": {
        type: "openai",
        credential: "k",
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/paas/v4",
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
        zaiWire: { forcedThinkingModels: [], reasoningEffortModels: [] },
        reasoning: { wire: "none" },
      },
    },
  });
}

const CONVERSE_MODEL: DiscoveredModel = {
  provider: "bedrock",
  awsRegion: "us-east-1",
  regionKey: "us",
  backend: "converse",
  nativeModelId: "amazon.nova-lite-v1:0",
  isAnthropic: false,
  supportsOnDemand: true,
  profiles: [],
  streaming: true,
};

describe("route() reasoning capability + credentialScope (hermetic)", () => {
  test("external anthropic target carries the resolved capability and provider scope", () => {
    const config = capabilityConfig();
    const t = route(
      config,
      new Catalog([]),
      parseCanonicalId("deepseek.anthropic.global.some-model"),
    );
    expect(t.translationPath).toBe("passthrough");
    expect(t.credentialScope).toBe("deepseek");
    expect(t.reasoning).toBe(config.providers.external.deepseek?.reasoning);
    expect(t.reasoning?.wire).toBe("anthropic_reasoning_effort");
    expect(t.reasoning?.defaultEffort).toBe("high");
    expect(t.reasoning?.effortMap).toEqual({
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
      max: "max",
    });
  });

  test("legacy output_config flags surface on the target capability; no block is wire none", () => {
    const config = capabilityConfig();
    const legacy = route(
      config,
      new Catalog([]),
      parseCanonicalId("legacy.anthropic.global.some-model"),
    );
    expect(legacy.credentialScope).toBe("legacy");
    expect(legacy.reasoning?.wire).toBe("output_config");
    expect(legacy.reasoning?.thinkingDisabled).toBe("to-low");
    const plain = route(
      config,
      new Catalog([]),
      parseCanonicalId("plain.anthropic.global.some-model"),
    );
    expect(plain.credentialScope).toBe("plain");
    expect(plain.reasoning?.wire).toBe("none");
  });

  test("external openai (mantle) target carries zaiWire-derived or explicit reasoning capability", () => {
    const config = capabilityConfig();
    const zai = route(config, new Catalog([]), parseCanonicalId("zai.openai.global.some-model"));
    expect(zai.translationPath).toBe("mantle");
    expect(zai.credentialScope).toBe("zai");
    expect(zai.reasoning).toBe(config.providers.external.zai?.reasoning);
    expect(zai.reasoning?.wire).toBe("openai_reasoning_effort");
    expect(zai.zaiWire).toBeDefined();

    const explicit = route(
      config,
      new Catalog([]),
      parseCanonicalId("zai-explicit.openai.global.some-model"),
    );
    expect(explicit.credentialScope).toBe("zai-explicit");
    expect(explicit.reasoning?.wire).toBe("none");
  });

  test("Bedrock targets carry no reasoning capability and scope bedrock", () => {
    const config = capabilityConfig();
    const catalog = new Catalog([CONVERSE_MODEL]);
    const converse = route(
      config,
      catalog,
      parseCanonicalId("bedrock.converse.us.amazon.nova-lite-v1:0"),
    );
    expect(converse.credentialScope).toBe("bedrock");
    expect(converse.reasoning).toBeUndefined();

    const mantlePass = route(
      config,
      new Catalog([]),
      parseCanonicalId("bedrock.mantle.us.anthropic.claude-x-v1:0"),
    );
    expect(mantlePass.translationPath).toBe("passthrough");
    expect(mantlePass.credentialScope).toBe("bedrock");
    expect(mantlePass.reasoning).toBeUndefined();

    const mantleOpenAI = route(
      config,
      new Catalog([]),
      parseCanonicalId("bedrock.mantle.us.amazon.nova-lite-v1:0"),
    );
    expect(mantleOpenAI.translationPath).toBe("mantle");
    expect(mantleOpenAI.credentialScope).toBe("bedrock");
    expect(mantleOpenAI.reasoning).toBeUndefined();
  });

  test("virtual tier routing preserves the resolved candidate's capability and scope", () => {
    const config = validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["test"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        deepseek: {
          type: "anthropic",
          credential: "k",
          auth: "x-api-key",
          baseUrl: "https://api.deepseek.com/anthropic",
          modelsUrl: "https://api.deepseek.com/v1/models",
          reasoning: { wire: "anthropic_reasoning_effort" },
        },
      },
      virtualModels: { "sonnet-like": ["deepseek.anthropic.global.some-model"] },
    });
    const t = route(
      config,
      new Catalog([]),
      parseCanonicalId("virtual.anthropic.global.sonnet-like"),
    );
    expect(t.provider).toBe("deepseek");
    expect(t.credentialScope).toBe("deepseek");
    expect(t.reasoning?.wire).toBe("anthropic_reasoning_effort");
  });
});
