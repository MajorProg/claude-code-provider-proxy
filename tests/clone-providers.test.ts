/**
 * Clone providers (`cloneOf`, design §1.7) — hermetic.
 *
 * Covers validation/inheritance, serialization (clone-only raw shape),
 * secret-ref preservation across display→save, routing (`credentialScope`
 * = base provider), shared cooldown/quota/account-scoped state across clones,
 * single-fetch discovery mapped under base + clone provider ids, /v1/models
 * and /v1/tiers clone ids, serving labels/alert identity, and the providers/
 * config status views joining clone source statuses from the base source.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadConfig,
  type ProxyConfig,
  preserveSecretRefsFrom,
  serializeConfig,
  validateConfig,
} from "../src/config.ts";
import { ConfigError } from "../src/errors.ts";
import { CredentialCooldownStore } from "../src/failover.ts";
import { buildRegistrySnapshot } from "../src/http/registry-page.ts";
import { currentServingKey, resetServingAlert } from "../src/logging/serving-alert.ts";
import { formatCanonicalId, parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog, discoverExternalCatalog } from "../src/model/catalog.ts";
import { publicTierStatuses, route } from "../src/router.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";

const KEY = "ccpp-clone-key";

function baseRaw(providers: Record<string, unknown>): Record<string, unknown> {
  return {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [KEY] },
    admin: { port: 8788, keys: [{ label: "admin", key: KEY }] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers,
    logging: { enabled: false },
    chatPage: { enabled: false },
  };
}

const DEEPSEEK_BASE = {
  type: "anthropic",
  credentials: [
    { credential: "sk-primary", label: "primary" },
    { credential: "sk-secondary", label: "secondary" },
  ],
  auth: "x-api-key",
  baseUrl: "https://api.deepseek.com/anthropic",
  countTokens: true,
  modelsUrl: "https://api.deepseek.com/v1/models",
  reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "high" },
};

function cloneConfig(extra: Record<string, unknown> = {}): ProxyConfig {
  return validateConfig(
    baseRaw({
      deepseek: DEEPSEEK_BASE,
      "deepseek-max": {
        cloneOf: "deepseek",
        name: "DeepSeek Max",
        reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
      },
      "deepseek-min": { cloneOf: "deepseek" },
      ...extra,
    }),
  );
}

function expectConfigError(providers: Record<string, unknown>, pattern: RegExp): void {
  let caught: unknown;
  try {
    validateConfig(baseRaw(providers));
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ConfigError);
  expect((caught as Error).message).toMatch(pattern);
}

describe("clone provider validation + inheritance", () => {
  test("a clone inherits transport/credential/capability fields by reference and overrides reasoning/name", () => {
    const config = validateConfig(
      baseRaw({
        zai: {
          type: "openai",
          credentials: [
            { credential: "k1", label: "primary" },
            { credential: "k2", label: "secondary" },
          ],
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/paas/v4",
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
          strictTools: true,
          accountScoped: true,
          zaiWire: {
            forcedThinkingModels: ["^glm-5"],
            reasoningEffortModels: ["^glm-"],
          },
          contextWindows: [{ pattern: "^glm-", tokens: 200_000 }],
        },
        "zai-max": {
          cloneOf: "zai",
          name: "GLM Max",
          reasoning: { wire: "openai_reasoning_effort", defaultEffort: "max" },
        },
        "zai-min": { cloneOf: "zai" },
      }),
    );
    const base = config.providers.external.zai;
    const max = config.providers.external["zai-max"];
    const min = config.providers.external["zai-min"];
    expect(base).toBeDefined();
    expect(max).toBeDefined();
    expect(min).toBeDefined();
    if (!base || !max || !min) return;

    expect(max.cloneOf).toBe("zai");
    expect(max.name).toBe("GLM Max");
    expect(max.type).toBe(base.type);
    expect(max.auth).toBe(base.auth);
    expect(max.baseUrl).toBe(base.baseUrl);
    expect(max.modelsUrl).toBe(base.modelsUrl);
    expect(max.countTokens).toBe(base.countTokens);
    expect(max.strictTools).toBe(true);
    expect(max.accountScoped).toBe(true);
    expect(max.zaiWire).toBe(base.zaiWire);
    expect(max.contextWindows).toBe(base.contextWindows);
    expect(max.credential).toBe(base.credential);
    expect(max.credentials).toBe(base.credentials);

    expect(max.reasoning?.wire).toBe("openai_reasoning_effort");
    expect(max.reasoning?.defaultEffort).toBe("max");
    // A clone that declares no reasoning inherits the base capability object.
    expect(min.reasoning).toBe(base.reasoning);
    expect(min.name).toBeUndefined();
    expect(min.cloneOf).toBe("zai");
  });

  test("inherits legacy output flags and multi-region fields; base may be declared after the clone", () => {
    const config = validateConfig(
      baseRaw({
        "meta-low": {
          cloneOf: "meta",
          reasoning: {
            wire: "output_config",
            defaultEffort: "low",
            thinkingDisabled: "to-low",
          },
        },
        meta: {
          type: "anthropic",
          credential: "meta-key",
          auth: "x-api-key",
          baseUrl: "https://api.meta.ai",
          countTokens: true,
          passthroughOutputConfig: true,
          mapThinkingDisabledToLow: true,
          sanitizeUnsupportedServerTools: true,
          defaultOutputConfigEffort: "high",
          modelsUrl: "https://api.meta.ai/v1/models",
        },
        "alibaba-clone": { cloneOf: "alibaba" },
        alibaba: {
          type: "anthropic",
          credential: "ali-key",
          auth: "x-api-key",
          countTokens: true,
          regions: {
            "ap-southeast-1": {
              hostTemplate: "dashscope-intl.aliyuncs.com",
              basePath: "/apps/anthropic",
              modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
            },
          },
        },
      }),
    );
    const metaLow = config.providers.external["meta-low"];
    expect(metaLow?.passthroughOutputConfig).toBe(true);
    expect(metaLow?.mapThinkingDisabledToLow).toBe(true);
    expect(metaLow?.sanitizeUnsupportedServerTools).toBe(true);
    expect(metaLow?.defaultOutputConfigEffort).toBe("high");
    expect(metaLow?.reasoning?.wire).toBe("output_config");
    expect(metaLow?.reasoning?.thinkingDisabled).toBe("to-low");

    const alibaba = config.providers.external.alibaba;
    const alibabaClone = config.providers.external["alibaba-clone"];
    expect(alibabaClone?.regions).toBe(alibaba?.regions);
    expect(alibabaClone?.credentials).toBe(alibaba?.credentials);
  });

  test("reasoning wire is validated against the inherited base type", () => {
    expectConfigError(
      {
        deepseek: DEEPSEEK_BASE,
        "deepseek-max": {
          cloneOf: "deepseek",
          reasoning: { wire: "openai_reasoning_effort" },
        },
      },
      /requires provider type "openai"/,
    );
    expectConfigError(
      {
        deepseek: DEEPSEEK_BASE,
        "deepseek-max": {
          cloneOf: "deepseek",
          reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "extreme" },
        },
      },
      /defaultEffort must be one of/,
    );
  });

  test("validation rejects unknown base, bedrock base, chains, and bad names", () => {
    expectConfigError({ a: { cloneOf: "missing" } }, /unknown base provider "missing"/);
    expectConfigError({ a: { cloneOf: "bedrock" } }, /must reference an external provider/);
    expectConfigError(
      {
        base: DEEPSEEK_BASE,
        mid: { cloneOf: "base" },
        leaf: { cloneOf: "mid" },
      },
      /cloneOf "mid" is itself a clone \(clone chains are not allowed\)/,
    );
    expectConfigError({ "bad.name": DEEPSEEK_BASE }, /must match \^\[a-zA-Z0-9_-\]\+\$/);
    expectConfigError(
      { base: DEEPSEEK_BASE, clone: { cloneOf: "base.x" } },
      /cloneOf "base\.x" must match/,
    );
    expectConfigError({ base: DEEPSEEK_BASE, clone: { cloneOf: 42 } }, /cloneOf must be/);
    expectConfigError({ base: DEEPSEEK_BASE, clone: { cloneOf: "" } }, /cloneOf must be/);
    expectConfigError(
      { base: DEEPSEEK_BASE, clone: { cloneOf: "base", name: "" } },
      /name must be a non-empty string/,
    );
    expectConfigError(
      { base: DEEPSEEK_BASE, clone: { cloneOf: "base", name: 7 } },
      /name must be a non-empty string/,
    );
  });

  test("validation rejects every inherited field declared on a clone, naming the field", () => {
    const forbidden: Array<[string, unknown]> = [
      ["credential", "k"],
      ["credentialFile", "/tmp/key"],
      ["credentials", []],
      ["baseUrl", "https://evil.example.com"],
      ["auth", "bearer"],
      ["type", "anthropic"],
      ["hostTemplate", "example.com"],
      ["regions", {}],
      ["modelsUrl", "https://evil.example.com/models"],
      ["countTokens", true],
      ["zaiWire", {}],
      ["strictTools", true],
      ["passthroughOutputConfig", true],
      ["mapThinkingDisabledToLow", true],
      ["sanitizeUnsupportedServerTools", true],
      ["defaultOutputConfigEffort", "low"],
      ["accountScoped", true],
      ["contextWindows", []],
    ];
    for (const [field, value] of forbidden) {
      expectConfigError(
        {
          base: DEEPSEEK_BASE,
          clone: { cloneOf: "base", [field]: value },
        },
        new RegExp(`\\.${field} cannot be declared on a clone provider`),
      );
    }
  });
});

describe("clone provider serialization + secret refs", () => {
  const SECRET = "sk-deepseek-secret-xyz789";
  const ENV = { DEEPSEEK_API_KEY: SECRET };

  function refConfig(): ProxyConfig {
    return validateConfig(
      baseRaw({
        deepseek: {
          type: "anthropic",
          credential: SECRET,
          auth: "x-api-key",
          baseUrl: "https://api.deepseek.com/anthropic",
          countTokens: true,
          modelsUrl: "https://api.deepseek.com/v1/models",
        },
        "deepseek-max": {
          cloneOf: "deepseek",
          name: "DeepSeek Max",
          reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
        },
        "deepseek-min": { cloneOf: "deepseek" },
      }),
    );
  }

  test("save mode emits only {cloneOf, reasoning?, name?} on clones and no duplicated refs", () => {
    const out = serializeConfig(refConfig(), ENV);
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers["deepseek-max"]).toEqual({
      cloneOf: "deepseek",
      name: "DeepSeek Max",
      reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
    });
    expect(providers["deepseek-min"]).toEqual({ cloneOf: "deepseek" });
    expect(providers.deepseek?.credential).toBe("${DEEPSEEK_API_KEY}");
    // The shared ref appears exactly once (on the base provider).
    expect(JSON.stringify(out).split("${DEEPSEEK_API_KEY}").length - 1).toBe(1);
    expect(JSON.stringify(out).includes(SECRET)).toBe(false);
  });

  test("display mode resolves base secrets but still serializes the clone-only shape", () => {
    const out = serializeConfig(refConfig(), ENV, { resolveSecrets: true });
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers.deepseek?.credential).toBe(SECRET);
    expect(providers["deepseek-max"]).toEqual({
      cloneOf: "deepseek",
      name: "DeepSeek Max",
      reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
    });
    expect(providers["deepseek-min"]).toEqual({ cloneOf: "deepseek" });
  });

  test("serialized clone config round-trips through validation and re-inherits", () => {
    const out = serializeConfig(refConfig(), ENV);
    const round = validateConfig(out);
    const base = round.providers.external.deepseek;
    const clone = round.providers.external["deepseek-max"];
    expect(clone?.cloneOf).toBe("deepseek");
    expect(clone?.credentials).toBe(base?.credentials);
    expect(clone?.reasoning?.defaultEffort).toBe("max");
    expect(round.providers.external["deepseek-min"]?.reasoning).toBe(base?.reasoning);
  });

  test("preserveSecretRefsFrom restores base refs and keeps the clone sharing the restored pool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-clone-refs-"));
    try {
      const configPath = join(dir, "clone.json");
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
            deepseek: {
              type: "anthropic",
              credentials: [
                { credential: "${POOL_PRIMARY}", label: "primary" },
                { credential: "${POOL_SECONDARY}", label: "secondary" },
              ],
              auth: "x-api-key",
              baseUrl: "https://api.deepseek.com/anthropic",
              countTokens: true,
              modelsUrl: "https://api.deepseek.com/v1/models",
              reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "high" },
            },
            "deepseek-max": {
              cloneOf: "deepseek",
              name: "DeepSeek Max",
              reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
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
      const env = { POOL_PRIMARY: "sk-primary-env", POOL_SECONDARY: "sk-secondary-env" };
      const current = await loadConfig(configPath, env);
      const display = serializeConfig(current, env, { resolveSecrets: true }) as {
        providers: Record<string, Record<string, unknown>>;
      };
      expect(display.providers.deepseek?.credentials).toEqual([
        { credential: "sk-primary-env", label: "primary" },
        { credential: "sk-secondary-env", label: "secondary" },
      ]);
      expect(display.providers["deepseek-max"]).toEqual({
        cloneOf: "deepseek",
        name: "DeepSeek Max",
        reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
      });
      const next = validateConfig(display);
      const restored = preserveSecretRefsFrom(current, next, env);
      const base = restored.providers.external.deepseek;
      const clone = restored.providers.external["deepseek-max"];
      expect(base?.credentials).toEqual([
        { credential: { kind: "env", envVar: "POOL_PRIMARY" }, label: "primary" },
        { credential: { kind: "env", envVar: "POOL_SECONDARY" }, label: "secondary" },
      ]);
      expect(clone?.credentials).toBe(base?.credentials);
      expect(clone?.credential).toBe(base?.credential);
      expect(clone?.name).toBe("DeepSeek Max");
      expect(clone?.reasoning?.defaultEffort).toBe("max");
      const out = serializeConfig(restored, env);
      const providers = out.providers as Record<string, Record<string, unknown>>;
      expect(providers["deepseek-max"]).toEqual({
        cloneOf: "deepseek",
        name: "DeepSeek Max",
        reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
      });
      expect(providers.deepseek?.credentials).toEqual([
        { credential: "${POOL_PRIMARY}", label: "primary" },
        { credential: "${POOL_SECONDARY}", label: "secondary" },
      ]);
      expect(JSON.stringify(out).includes("sk-primary-env")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("clone provider routing (credentialScope)", () => {
  test("route() uses the clone canonical provider id and the base credentialScope/pool", () => {
    const config = cloneConfig();
    const id = parseCanonicalId("deepseek-max.anthropic.global.deepseek-flash");
    expect(formatCanonicalId(id)).toBe("deepseek-max.anthropic.global.deepseek-flash");
    const target = route(config, new Catalog([]), id);
    expect(target.provider).toBe("deepseek-max");
    expect(target.credentialScope).toBe("deepseek");
    expect(target.translationPath).toBe("passthrough");
    const base = config.providers.external.deepseek;
    const clone = config.providers.external["deepseek-max"];
    expect(clone?.credentials).toBe(base?.credentials);
    expect(target.credentials).toEqual(base?.credentials);
    expect(target.reasoning?.defaultEffort).toBe("max");

    const minTarget = route(
      config,
      new Catalog([]),
      parseCanonicalId("deepseek-min.anthropic.global.deepseek-flash"),
    );
    expect(minTarget.provider).toBe("deepseek-min");
    expect(minTarget.credentialScope).toBe("deepseek");
    expect(minTarget.reasoning).toBe(config.providers.external.deepseek?.reasoning);
  });

  test("openai-wire clone routes on the mantle path with the base scope and inherited zaiWire", () => {
    const config = validateConfig(
      baseRaw({
        zai: {
          type: "openai",
          credential: "zai-key",
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/paas/v4",
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
          zaiWire: { forcedThinkingModels: ["^glm-5"], reasoningEffortModels: ["^glm-"] },
        },
        "zai-max": {
          cloneOf: "zai",
          reasoning: { wire: "openai_reasoning_effort", defaultEffort: "max" },
        },
      }),
    );
    const target = route(
      config,
      new Catalog([]),
      parseCanonicalId("zai-max.openai.global.glm-5.4"),
    );
    expect(target.provider).toBe("zai-max");
    expect(target.credentialScope).toBe("zai");
    expect(target.translationPath).toBe("mantle");
    expect(target.zaiWire).toBe(config.providers.external.zai?.zaiWire);
    expect(target.reasoning?.defaultEffort).toBe("max");
  });

  test("virtual tiers accept clone candidates and expose them as available", () => {
    const config = validateConfig({
      ...baseRaw({
        deepseek: DEEPSEEK_BASE,
        "deepseek-max": { cloneOf: "deepseek" },
      }),
      virtualModels: {
        "ds-max": ["deepseek-max.anthropic.global.deepseek-flash"],
      },
    });
    const tier = publicTierStatuses(config, new Catalog([]))[0];
    expect(tier?.name).toBe("ds-max");
    expect(tier?.available).toEqual(["deepseek-max.anthropic.global.deepseek-flash"]);
    expect(tier?.resolution).toBe("deepseek-max.anthropic.global.deepseek-flash");
    const target = route(
      config,
      new Catalog([]),
      parseCanonicalId("virtual.anthropic.global.ds-max"),
    );
    expect(target.provider).toBe("deepseek-max");
    expect(target.credentialScope).toBe("deepseek");
  });
});

describe("clone provider shared cooldown / account-scoped state", () => {
  const ANTHROPIC_OK = {
    status: 200,
    text: readFixtureText("anthropic-text.json"),
    headers: { "content-type": "application/json" },
  };

  function runtimeFor(config: ProxyConfig, store: CredentialCooldownStore): Runtime {
    const runtime = {
      config,
      tokenProvider: null,
      catalogManager: { current: () => new Catalog([]), stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
      cooldownStore: store,
    };
    return runtime as unknown as Runtime;
  }

  function postMessages(model: string): Request {
    return new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
  }

  test("a 429 on clone A benches the shared pool: clone B answers 429 cooldown with no fetch", async () => {
    const config = validateConfig(
      baseRaw({
        deepseek: {
          ...DEEPSEEK_BASE,
          credentials: [{ credential: "sk-only", label: "default" }],
        },
        "deepseek-max": { cloneOf: "deepseek" },
        "deepseek-min": { cloneOf: "deepseek" },
      }),
    );
    const store = new CredentialCooldownStore();
    const runtime = runtimeFor(config, store);
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "inference",
    );
    const first = installFetchMock([{ status: 429, json: { error: { message: "slow" } } }]);
    try {
      const res = await h(postMessages("deepseek-max.anthropic.global.deepseek-flash"));
      expect(res.status).toBe(429);
    } finally {
      first.restore();
    }
    expect(store.isDegraded("deepseek", "default")).toBe(true);
    expect(store.isDegraded("deepseek-max", "default")).toBe(false);

    const second = installFetchMock([ANTHROPIC_OK]);
    try {
      const res = await h(postMessages("deepseek-min.anthropic.global.deepseek-flash"));
      expect(res.status).toBe(429);
      expect(second.requests).toHaveLength(0);
      const body = (await res.json()) as { error?: { type?: string } };
      expect(body.error?.type).toBe("rate_limit_error");
      expect(res.headers.get("retry-after")).toBeTruthy();
    } finally {
      second.restore();
    }
  });

  test("a cooled primary key on clone A is skipped for clone B (shared cooldown identity)", async () => {
    const config = cloneConfig();
    const store = new CredentialCooldownStore();
    const runtime = runtimeFor(config, store);
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "inference",
    );
    const first = installFetchMock([{ status: 429, json: {} }, ANTHROPIC_OK]);
    try {
      const res = await h(postMessages("deepseek-max.anthropic.global.deepseek-flash"));
      expect(res.status).toBe(200);
      expect(first.requests[0]?.headers["x-api-key"]).toBe("sk-primary");
      expect(first.requests[1]?.headers["x-api-key"]).toBe("sk-secondary");
    } finally {
      first.restore();
    }
    expect(store.isDegraded("deepseek", "primary")).toBe(true);

    const second = installFetchMock([ANTHROPIC_OK]);
    try {
      const res = await h(postMessages("deepseek-min.anthropic.global.deepseek-flash"));
      expect(res.status).toBe(200);
      expect(second.requests).toHaveLength(1);
      // Clone B skipped the benched primary and used the shared secondary key.
      expect(second.requests[0]?.headers["x-api-key"]).toBe("sk-secondary");
    } finally {
      second.restore();
    }
  });

  test("accountScoped 429 on a clone benches the whole shared pool across clones", async () => {
    const config = validateConfig(
      baseRaw({
        deepseek: { ...DEEPSEEK_BASE, accountScoped: true },
        "deepseek-max": { cloneOf: "deepseek" },
        "deepseek-min": { cloneOf: "deepseek" },
      }),
    );
    const store = new CredentialCooldownStore();
    const runtime = runtimeFor(config, store);
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "inference",
    );
    // Documented z.ai Fair-Usage 1313 account-level wording (classifier input).
    const fairUse = {
      status: 429,
      json: {
        error: {
          type: "rate_limit_error",
          code: "1313",
          message:
            "[1313][Your account's usage pattern does not comply with the Fair Usage Policy][x]",
        },
      },
    };
    const first = installFetchMock([fairUse]);
    try {
      const res = await h(postMessages("deepseek-max.anthropic.global.deepseek-flash"));
      expect(res.status).toBe(429);
      // Account-scoped short-circuit: the whole 2-key pool is benched at once.
      expect(first.requests).toHaveLength(1);
    } finally {
      first.restore();
    }
    expect(store.isDegraded("deepseek", "primary")).toBe(true);
    expect(store.isDegraded("deepseek", "secondary")).toBe(true);

    const second = installFetchMock([ANTHROPIC_OK]);
    try {
      const res = await h(postMessages("deepseek-min.anthropic.global.deepseek-flash"));
      expect(res.status).toBe(429);
      expect(second.requests).toHaveLength(0);
    } finally {
      second.restore();
    }
  });

  test("accountScoped 429 skips remaining planned attempts of same-scope clones in one tier", async () => {
    const config = validateConfig({
      ...baseRaw({
        deepseek: { ...DEEPSEEK_BASE, accountScoped: true },
        "deepseek-max": { cloneOf: "deepseek" },
        "deepseek-min": { cloneOf: "deepseek" },
      }),
      virtualModels: {
        tier: [
          "deepseek-max.anthropic.global.deepseek-flash",
          "deepseek-min.anthropic.global.deepseek-flash",
        ],
      },
    });
    const store = new CredentialCooldownStore();
    const runtime = runtimeFor(config, store);
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "inference",
    );
    const fairUse = {
      status: 429,
      json: {
        error: {
          type: "rate_limit_error",
          code: "1313",
          message:
            "[1313][Your account's usage pattern does not comply with the Fair Usage Policy][x]",
        },
      },
    };
    const mock = installFetchMock([fairUse]);
    try {
      const res = await h(postMessages("virtual.anthropic.global.tier"));
      expect(res.status).toBe(429);
      // Clone min shares the base account scope: its planned attempts are skipped.
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
    expect(store.isDegraded("deepseek", "primary")).toBe(true);
    expect(store.isDegraded("deepseek", "secondary")).toBe(true);
  });
});

describe("clone provider discovery + listings", () => {
  function mockSingleModels(ids: string[]) {
    return installFetchMock({
      status: 200,
      json: { data: ids.map((id) => ({ id })) },
      headers: { "content-type": "application/json" },
    });
  }

  test("discovery fetches the base endpoint once and maps models under base + clone ids", async () => {
    const config = cloneConfig();
    const mock = mockSingleModels(["models/deepseek-flash"]);
    try {
      const { models, statuses } = await discoverExternalCatalog(config);
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.url).toBe("https://api.deepseek.com/v1/models");
      const providers = new Set(models.map((m) => m.provider));
      expect(providers).toEqual(new Set(["deepseek", "deepseek-max", "deepseek-min"]));
      expect(models.every((m) => m.nativeModelId === "deepseek-flash")).toBe(true);
      expect(models.every((m) => m.backend === "anthropic" && m.regionKey === "global")).toBe(true);
      // Source status is emitted once per base provider (clones join it in views).
      expect(statuses).toEqual([{ source: "deepseek", state: "ok" }]);
    } finally {
      mock.restore();
    }
  });

  test("multi-region base with a clone discovers each region once and duplicates under the clone", async () => {
    const config = validateConfig(
      baseRaw({
        alibaba: {
          type: "anthropic",
          credential: "ali-key",
          auth: "x-api-key",
          countTokens: true,
          regions: {
            "ap-southeast-1": {
              hostTemplate: "dashscope-intl.aliyuncs.com",
              basePath: "/apps/anthropic",
              modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
            },
            "eu-central-1": {
              hostTemplate: "dashscope-intl.aliyuncs.com",
              basePath: "/apps/anthropic",
              modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
            },
          },
        },
        "alibaba-max": { cloneOf: "alibaba" },
      }),
    );
    const mock = mockSingleModels(["qwen3-max"]);
    try {
      const { models, statuses } = await discoverExternalCatalog(config);
      expect(mock.requests).toHaveLength(2);
      expect(statuses).toContainEqual({ source: "alibaba:ap-southeast-1", state: "ok" });
      expect(statuses).toContainEqual({ source: "alibaba:eu-central-1", state: "ok" });
      for (const regionKey of ["ap-southeast-1", "eu-central-1"]) {
        for (const provider of ["alibaba", "alibaba-max"]) {
          expect(
            models.some(
              (m) =>
                m.provider === provider &&
                m.regionKey === regionKey &&
                m.nativeModelId === "qwen3-max",
            ),
          ).toBe(true);
        }
      }
      expect(models).toHaveLength(4);
    } finally {
      mock.restore();
    }
  });

  test("blockedModels filters clone canonical ids independently of the base", async () => {
    const config = validateConfig({
      ...baseRaw({
        deepseek: { ...DEEPSEEK_BASE, credentials: [{ credential: "k", label: "default" }] },
        "deepseek-max": { cloneOf: "deepseek" },
        "deepseek-min": { cloneOf: "deepseek" },
      }),
      blockedModels: ["deepseek-max.*"],
    });
    const mock = mockSingleModels(["deepseek-flash"]);
    try {
      const { models } = await discoverExternalCatalog(config);
      expect(new Set(models.map((m) => m.provider))).toEqual(new Set(["deepseek", "deepseek-min"]));
    } finally {
      mock.restore();
    }
  });

  test("/v1/models and /v1/tiers include clone canonical ids and clone tier candidates", async () => {
    const config = validateConfig({
      ...baseRaw({
        deepseek: { ...DEEPSEEK_BASE, credentials: [{ credential: "k", label: "default" }] },
        "deepseek-max": { cloneOf: "deepseek" },
        "deepseek-min": { cloneOf: "deepseek" },
      }),
      virtualModels: {
        "ds-max": ["deepseek-max.anthropic.global.deepseek-flash"],
      },
    });
    const mock = mockSingleModels(["deepseek-flash"]);
    let catalog: Catalog;
    try {
      const { models, statuses } = await discoverExternalCatalog(config);
      catalog = new Catalog(models, statuses);
    } finally {
      mock.restore();
    }
    const runtime = {
      config,
      tokenProvider: null,
      catalogManager: { current: () => catalog, stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
    } as unknown as Runtime;
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "inference",
    );
    const get = (path: string) =>
      new Request(`http://localhost${path}`, {
        headers: { authorization: `Bearer ${KEY}` },
      });
    const modelsRes = await h(get("/v1/models"));
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      data: Array<{ id: string; aliasOf?: string | null; available?: string[] }>;
    };
    const ids = modelsJson.data.map((m) => m.id);
    expect(ids).toContain("deepseek.anthropic.global.deepseek-flash");
    expect(ids).toContain("deepseek-max.anthropic.global.deepseek-flash");
    expect(ids).toContain("deepseek-min.anthropic.global.deepseek-flash");
    const tier = modelsJson.data.find((m) => m.id === "virtual.anthropic.global.ds-max");
    expect(tier?.aliasOf).toBe("deepseek-max.anthropic.global.deepseek-flash");
    expect(tier?.available).toEqual(["deepseek-max.anthropic.global.deepseek-flash"]);

    const tiersRes = await h(get("/v1/tiers"));
    expect(tiersRes.status).toBe(200);
    const tiersJson = (await tiersRes.json()) as {
      tiers: Array<{ name: string; available: string[]; resolution: string | null }>;
    };
    const dsMax = tiersJson.tiers.find((t) => t.name === "ds-max");
    expect(dsMax?.available).toEqual(["deepseek-max.anthropic.global.deepseek-flash"]);
    expect(dsMax?.resolution).toBe("deepseek-max.anthropic.global.deepseek-flash");
  });
});

describe("clone provider serving labels + status views", () => {
  const ANTHROPIC_OK = {
    status: 200,
    text: readFixtureText("anthropic-text.json"),
    headers: { "content-type": "application/json" },
  };

  test("serving logs keep the clone provider id; serving-account identity uses the base scope", async () => {
    resetServingAlert();
    const config = validateConfig({
      ...baseRaw({
        deepseek: {
          ...DEEPSEEK_BASE,
          credentials: [{ credential: "sk-only", label: "default" }],
        },
        "deepseek-max": { cloneOf: "deepseek" },
        "deepseek-min": { cloneOf: "deepseek" },
      }),
      servingChangePing: true,
    });
    const catalog = new Catalog([]);
    const runtime = {
      config,
      tokenProvider: null,
      catalogManager: { current: () => catalog, stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
    } as unknown as Runtime;
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "inference",
    );
    const post = (model: string) =>
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          model,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      });

    const logs: string[] = [];
    let stdout = "";
    const origLog = console.log;
    const origWarn = console.warn;
    const origErr = console.error;
    const origWrite = process.stdout.write.bind(process.stdout);
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.warn = console.log as unknown as typeof console.warn;
    console.error = console.log as unknown as typeof console.error;
    process.stdout.write = ((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      const mock1 = installFetchMock([ANTHROPIC_OK]);
      try {
        const res = await h(post("deepseek-max.anthropic.global.deepseek-flash"));
        expect(res.status).toBe(200);
      } finally {
        mock1.restore();
      }
      expect(stdout).toBe("");
      expect(currentServingKey()).toBe("deepseek/default");
      const completedLine = logs.find((l) => l.includes("request completed"));
      expect(completedLine).toBeDefined();
      const completed = JSON.parse(completedLine as string) as Record<string, unknown>;
      expect(completed.served).toBe("deepseek-max.anthropic.global.deepseek-flash");
      expect(completed.key).toBe("deepseek-max/default");

      // Switching to another clone sharing the same credential pool/account
      // does not count as a serving-account change.
      const mock2 = installFetchMock([ANTHROPIC_OK]);
      try {
        const res = await h(post("deepseek-min.anthropic.global.deepseek-flash"));
        expect(res.status).toBe(200);
      } finally {
        mock2.restore();
      }
      expect(stdout).toBe("");
      expect(logs.some((l) => l.includes("SERVING ACCOUNT CHANGED"))).toBe(false);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origErr;
      process.stdout.write = origWrite;
    }
  });

  test("providers status shows shared cooldown/quota on every clone and mirrors the base source", async () => {
    const config = cloneConfig();
    const store = new CredentialCooldownStore();
    const weeklyReset = Date.now() + 4 * 24 * 3600 * 1000;
    store.mark("deepseek", "primary", weeklyReset, () => 0);
    const catalog = new Catalog([], [{ source: "deepseek", state: "ok" }]);
    const runtime = {
      config,
      tokenProvider: null,
      catalogManager: { current: () => catalog, stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
      cooldownStore: store,
    } as unknown as Runtime;
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "admin",
    );
    const res = await h(
      new Request("http://localhost/api/providers/status", {
        headers: { authorization: `Bearer ${KEY}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      providers: Array<{
        key: string;
        state: string;
        keys: Array<{ label: string; status: string; quotaResetAt?: number }>;
      }>;
    };
    for (const key of ["deepseek", "deepseek-max", "deepseek-min"]) {
      const provider = body.providers.find((p) => p.key === key);
      expect(provider, key).toBeDefined();
      expect(provider?.state).toBe("ok");
      const primary = provider?.keys.find((k) => k.label === "primary");
      const secondary = provider?.keys.find((k) => k.label === "secondary");
      expect(primary?.status).toBe("cooldown");
      expect(primary?.quotaResetAt).toBe(weeklyReset);
      expect(secondary?.status).toBe("ok");
    }
  });

  test("config status joins the clone's state/detail from its base discovery source", async () => {
    const config = cloneConfig();
    const cloneModel = {
      provider: "deepseek-max",
      awsRegion: "",
      regionKey: "global",
      backend: "anthropic" as const,
      nativeModelId: "deepseek-flash",
      isAnthropic: true,
      supportsOnDemand: true,
      profiles: [],
      streaming: true,
    };
    const catalog = new Catalog(
      [cloneModel],
      [{ source: "deepseek", state: "error", detail: "discovery boom" }],
    );
    const runtime = {
      config,
      tokenProvider: null,
      catalogManager: { current: () => catalog, stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
    } as unknown as Runtime;
    const h = createFetchHandler(
      () => runtime,
      async () => undefined,
      "admin",
    );
    const res = await h(
      new Request("http://localhost/api/config/status", {
        headers: { authorization: `Bearer ${KEY}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      external: Array<{
        key: string;
        state: string;
        detail?: string;
        active: boolean;
        total: number;
      }>;
    };
    const clone = body.external.find((p) => p.key === "deepseek-max");
    expect(clone?.state).toBe("error");
    expect(clone?.detail).toBe("discovery boom");
    expect(clone?.active).toBe(true);
    expect(clone?.total).toBe(1);
  });

  test("registry snapshot lists a shared multi-key pool once (by credential scope)", () => {
    const config = cloneConfig();
    const snap = buildRegistrySnapshot(config, new Catalog([]));
    expect(snap.pools).toEqual([{ provider: "deepseek", labels: ["primary", "secondary"] }]);
  });
});
