/**
 * Wave 2 server integration: bind-host resolution, hot-reload lifecycle,
 * graceful shutdown, failure-turn analytics, metrics single-owner, and the
 * context-optimizer / MCP ordering wiring.
 *
 * Everything here drives REAL exported helpers or the real createFetchHandler;
 * the only stub is the outbound HTTP boundary (installFetchMock replaying
 * captured fixtures) plus the documented Runtime seam.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { PayloadTooLargeError, ProviderCooldownError, UpstreamError } from "../src/errors.ts";
import { CredentialCooldownStore } from "../src/failover.ts";
import { UpstreamRequestError } from "../src/http/upstream.ts";
import { LogStore } from "../src/logging/log-store.ts";
import { logger } from "../src/logging/logger.ts";
import { metricsRegistry, resetMetricsRegistryForTests } from "../src/logging/metrics.ts";
import { Catalog, type DiscoveredModel } from "../src/model/catalog.ts";
import { createCompactionFrontierStore } from "../src/paths/context-optimizer.ts";
import {
  buildRuntime,
  installShutdownHandlers,
  loggingConfigEqual,
  mapErrorClass,
  performConfigReload,
  type Runtime,
  resolveBindHost,
  shutdownGracefully,
} from "../src/server.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";
import { createDualHandler } from "./helpers/surface.ts";

const KEY = "ccpp-wave2-key";

/** A real Converse model (on-demand, bare id) for catalog-sensitive routing. */
const novaModel: DiscoveredModel = {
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

const CID = "bedrock.converse.us.amazon.nova-lite-v1:0";

/** Oversized old tool_result content the optimizer prunes (well past the cap). */
const LONG = "x".repeat(2000);

function rawConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [KEY] },
    admin: { port: 8788, keys: [{ label: "admin", key: KEY }] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {}, // Bedrock absent -> disabled (no discovery network calls)
    logging: { enabled: false },
    chatPage: { enabled: true },
    ...overrides,
  };
}

function runtimeFor(
  config: ProxyConfig,
  catalog: Catalog,
  store: LogStore,
  cooldownStore = new CredentialCooldownStore(),
): Runtime {
  const runtime = {
    config,
    tokenProvider: async () => "test-bearer",
    catalogManager: { current: () => catalog, stop: () => {} },
    logStore: store,
    cooldownStore,
    compactionFrontierStore: createCompactionFrontierStore(),
  };
  return runtime as unknown as Runtime;
}

function handlerFor(runtime: Runtime) {
  return createDualHandler(() => runtime);
}

function post(path: string, body: unknown, key = KEY, extra: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      ...(key === "" ? {} : { authorization: `Bearer ${key}` }),
      "content-type": "application/json",
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

function get(path: string, key = KEY): Request {
  return new Request(`http://localhost${path}`, {
    headers: key === "" ? {} : { authorization: `Bearer ${key}` },
  });
}

/* ==================================================================== *
 * resolveBindHost
 * ==================================================================== */

describe("resolveBindHost", () => {
  test("an explicit HOST env override always wins (compose 0.0.0.0 included)", () => {
    expect(resolveBindHost("127.0.0.1", "10.0.0.5")).toEqual({
      host: "10.0.0.5",
      downgradedAllInterfaces: false,
    });
    expect(resolveBindHost("0.0.0.0", "0.0.0.0")).toEqual({
      host: "0.0.0.0",
      downgradedAllInterfaces: false,
    });
  });

  test("a concrete config host is used as-is without a downgrade flag", () => {
    expect(resolveBindHost("192.168.1.10", undefined)).toEqual({
      host: "192.168.1.10",
      downgradedAllInterfaces: false,
    });
  });

  test("config 0.0.0.0 WITHOUT HOST downgrades to loopback with the flag set", () => {
    expect(resolveBindHost("0.0.0.0", undefined)).toEqual({
      host: "127.0.0.1",
      downgradedAllInterfaces: true,
    });
    expect(resolveBindHost("0.0.0.0", "")).toEqual({
      host: "127.0.0.1",
      downgradedAllInterfaces: true,
    });
  });

  test("an absent/empty config host falls back to loopback with no downgrade flag", () => {
    expect(resolveBindHost(undefined, undefined)).toEqual({
      host: "127.0.0.1",
      downgradedAllInterfaces: false,
    });
    expect(resolveBindHost("", undefined)).toEqual({
      host: "127.0.0.1",
      downgradedAllInterfaces: false,
    });
  });
});

/* ==================================================================== *
 * loggingConfigEqual
 * ==================================================================== */

describe("loggingConfigEqual", () => {
  test("equal logging configs compare equal; any storage knob differs otherwise", () => {
    const a = validateConfig(rawConfig({ logging: { enabled: true, dir: "./logs" } })).logging;
    const b = validateConfig(rawConfig({ logging: { enabled: true, dir: "./logs" } })).logging;
    expect(loggingConfigEqual(a, b)).toBe(true);

    expect(loggingConfigEqual(a, { ...a, maxTurnBytes: a.maxTurnBytes + 1 })).toBe(false);
    expect(loggingConfigEqual(a, { ...a, dir: "./logs2" })).toBe(false);
    expect(
      loggingConfigEqual(a, {
        ...a,
        capture: { ...a.capture, chatTurns: true, upstreamErrors: false },
      }),
    ).toBe(false);
  });
});

/* ==================================================================== *
 * mapErrorClass (failure-turn classification)
 * ==================================================================== */

describe("mapErrorClass", () => {
  test("maps every typed inference failure; untyped/unknown -> null", () => {
    expect(mapErrorClass(new UpstreamError(429, "rate limited", { upstreamBody: "x" }))).toBe(
      "rate_limit",
    );
    expect(mapErrorClass(new UpstreamError(500, "boom"))).toBe("network");
    expect(mapErrorClass(new UpstreamError(400, "bad", { upstreamBody: '{"code":"1210"}' }))).toBe(
      "conversion_bug",
    );
    expect(
      mapErrorClass(new UpstreamError(400, "bad", { upstreamBody: "prompt is too long" })),
    ).toBe("context_overflow");
    // A 400 that is neither context-too-long nor a conversion bug is untyped.
    expect(mapErrorClass(new UpstreamError(400, "bad"))).toBeNull();
    expect(mapErrorClass(new ProviderCooldownError(["zai"], 12_000))).toBe("rate_limit");
    expect(mapErrorClass(new PayloadTooLargeError("too big"))).toBe("context_overflow");
    expect(mapErrorClass(new UpstreamRequestError("https://x", 3))).toBe("network");
    expect(mapErrorClass(new Error("nope"))).toBeNull();
  });
});

/* ==================================================================== *
 * performConfigReload (hot-reload lifecycle)
 * ==================================================================== */

describe("performConfigReload", () => {
  test("reuses the existing LogStore + carried stores when logging is unchanged", async () => {
    const config = validateConfig(rawConfig());
    const current = await buildRuntime(config);
    try {
      const result = await performConfigReload({
        current,
        rawConfig: rawConfig(),
        save: async () => {},
      });
      expect(result.runtime.logStore).toBe(current.logStore);
      expect(result.runtime.cooldownStore).toBe(current.cooldownStore);
      expect(result.outcome).toBeUndefined();
      result.runtime.catalogManager.stop();
    } finally {
      await current.logStore.close();
    }
  });

  test("builds a NEW LogStore when the logging config changes", async () => {
    const current = await buildRuntime(validateConfig(rawConfig()));
    try {
      const result = await performConfigReload({
        current,
        rawConfig: rawConfig({ logging: { enabled: false, maxTurnBytes: 1 } }),
        save: async () => {},
      });
      expect(result.runtime.logStore).not.toBe(current.logStore);
      result.runtime.catalogManager.stop();
      await result.runtime.logStore.close();
    } finally {
      await current.logStore.close();
    }
  });

  test("a save failure rethrows and leaves the caller free to keep the current runtime", async () => {
    const current = await buildRuntime(validateConfig(rawConfig()));
    const boom = new Error("save failed");
    try {
      await expect(
        performConfigReload({
          current,
          rawConfig: rawConfig({ logging: { enabled: false, maxTurnBytes: 2 } }),
          save: async () => {
            throw boom;
          },
        }),
      ).rejects.toBe(boom);
    } finally {
      await current.logStore.close();
    }
  });

  test("returns the freshly minted ephemeral inbound key in the outcome", async () => {
    const current = await buildRuntime(validateConfig(rawConfig()));
    try {
      const result = await performConfigReload({
        current,
        rawConfig: rawConfig({ inboundAuth: { keys: [] } }),
        save: async () => {},
      });
      expect(typeof result.outcome?.ephemeralInboundKey).toBe("string");
      const secret = result.runtime.config.inboundAuth.keys[0]?.secret;
      const expected = secret?.kind === "literal" ? secret.value : "";
      expect(result.outcome?.ephemeralInboundKey).toBe(expected);
      expect(expected).toMatch(/^ccpp-ephemeral-[0-9a-f]{32}$/);
      result.runtime.catalogManager.stop();
      await result.runtime.logStore.close();
    } finally {
      await current.logStore.close();
    }
  });

  test("repoints the carried cooldown store when logging.dir changes", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "ccpp-wave2-cd-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "ccpp-wave2-cd-b-"));
    const store = new CredentialCooldownStore({
      statePath: join(dirA, "cooldown-state.json"),
    });
    store.mark("zai", "primary", undefined, () => 0);
    try {
      expect(existsSync(join(dirA, "cooldown-state.json"))).toBe(true);
      const config = validateConfig(rawConfig({ logging: { enabled: false, dir: dirB } }));
      const runtime = await buildRuntime(config, store);
      runtime.catalogManager.stop();
      await runtime.logStore.close();
      // setStatePath persisted the in-memory marks to the NEW dir, and the
      // store reference itself was carried over.
      expect(runtime.cooldownStore).toBe(store);
      expect(existsSync(join(dirB, "cooldown-state.json"))).toBe(true);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});

/* ==================================================================== *
 * installShutdownHandlers + shutdownGracefully
 * ==================================================================== */

describe("shutdown wiring", () => {
  test("installShutdownHandlers registers once, runs a bounded shutdown, and uninstalls", async () => {
    const registered: string[] = [];
    const callbacks: Array<() => void> = [];
    const offCalls: string[] = [];
    const emitter = {
      on: (event: string, cb: () => void) => {
        registered.push(event);
        callbacks.push(cb);
      },
      off: (event: string, _cb: () => void) => {
        offCalls.push(event);
      },
    };
    const order: string[] = [];
    let exited = -1;
    const uninstall = installShutdownHandlers(
      {
        server: {
          stop: async () => {
            order.push("stop");
          },
        },
        logStore: {
          close: async () => {
            order.push("close");
          },
        } as unknown as LogStore,
        exit: (code) => {
          exited = code;
          return undefined as never;
        },
      },
      emitter,
    );
    expect(registered).toEqual(["SIGINT", "SIGTERM"]);
    // The once-guard: two signals -> one shutdown.
    callbacks.forEach((cb) => {
      cb();
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["stop", "close"]);
    expect(exited).toBe(0);
    uninstall();
    expect(offCalls).toEqual(["SIGINT", "SIGTERM"]);
  });

  test("shutdownGracefully stops the server then awaits the store close (bounded)", async () => {
    const order: string[] = [];
    const server = {
      stop: async (closeActive: boolean) => {
        order.push(`stop:${closeActive}`);
      },
    };
    const store = {
      close: async () => {
        order.push("close");
      },
    } as unknown as LogStore;
    await shutdownGracefully(server, store);
    expect(order).toEqual(["stop:true", "close"]);
  });

  test("shutdownGracefully resolves even when the store close hangs (bounded)", async () => {
    const server = { stop: async () => {} };
    const store = {
      close: () => new Promise<void>(() => {}), // never resolves
    } as unknown as LogStore;
    const started = Date.now();
    await shutdownGracefully(server, store, 50);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

/* ==================================================================== *
 * POST /api/config: trust-boundary body + structured ephemeral key
 * ==================================================================== */

describe("POST /api/config (handleConfigSave)", () => {
  const CSRF = { "x-ccpp-csrf": "1" };

  function configRuntime(): Runtime {
    return runtimeFor(validateConfig(rawConfig()), new Catalog([]), {
      isEnabled: () => false,
      captureActive: () => false,
    } as unknown as LogStore);
  }

  test("carries the new ephemeral key as a STRUCTURED field (Web UI PR #21)", async () => {
    let received: unknown;
    const reload = async (raw: unknown) => {
      received = raw;
      return { ephemeralInboundKey: "ephemeral-new-key" };
    };
    const h = createDualHandler(() => configRuntime(), reload);
    const res = await h(post("/api/config", { server: { host: "127.0.0.1" } }, KEY, CSRF));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      message: string;
      ephemeralInboundKey?: string;
    };
    expect(json.ok).toBe(true);
    expect(json.ephemeralInboundKey).toBe("ephemeral-new-key");
    expect(json.message).toContain("ephemeral-new-key");
    expect(received).toEqual({ server: { host: "127.0.0.1" } });
  });

  test("malformed JSON is a clean 400, not a 500", async () => {
    const h = handlerFor(configRuntime());
    const req = new Request("http://localhost/api/config", {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
        "x-ccpp-csrf": "1",
      },
      body: "{not json",
    });
    const res = await h(req);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { type: string } };
    expect(json.error.type).toBe("invalid_request_error");
  });
});

/* ==================================================================== *
 * /metrics: cooldown snapshot fault injection + optimizer counters
 * ==================================================================== */

describe("GET /metrics", () => {
  test("a throwing cooldown snapshot degrades to 0 keys, never a 500", async () => {
    const config = validateConfig(rawConfig());
    const runtime = {
      config,
      tokenProvider: null,
      catalogManager: { current: () => new Catalog([]), stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
      cooldownStore: {
        snapshot: () => {
          throw new Error("boom");
        },
      },
    } as unknown as Runtime;
    const res = await handlerFor(runtime)(get("/metrics"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("ccpp_cooldown_keys 0");
  });

  test("records the context-pruned counters via metricsRegistry", () => {
    resetMetricsRegistryForTests();
    try {
      metricsRegistry.observeContextPruned({ bytesBefore: 5000, bytesAfter: 1000 });
      const text = metricsRegistry.render();
      expect(text).toContain("ccpp_context_pruned_bytes_total 4000");
      expect(text).toContain("ccpp_context_pruned_total 1");
    } finally {
      resetMetricsRegistryForTests();
    }
  });
});

/* ==================================================================== *
 * Full-dispatch: failure turns, metrics single-owner, MCP/optimizer order
 * ==================================================================== */

describe("inference dispatch wiring", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ccpp-wave2-"));
    resetMetricsRegistryForTests();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    resetMetricsRegistryForTests();
  });

  function logsConfig(overrides: Record<string, unknown> = {}): ProxyConfig {
    return validateConfig(
      rawConfig({
        logging: {
          enabled: true,
          dir: root,
          systemDir: "system",
          sessionDir: "sessions",
          capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
        },
        providers: {
          bedrock: {
            credential: "long-term-key",
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
              control: "bedrock.{region}.amazonaws.com",
            },
          },
        },
        ...overrides,
      }),
    );
  }

  test("a failed inference turn is recorded with error_class -> analytics errors", async () => {
    const config = logsConfig();
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const h = handlerFor(runtimeFor(config, new Catalog([novaModel]), store));
    const mock = installFetchMock({ status: 429, text: "rate limited" });
    try {
      const res = await h(
        post(
          "/v1/messages",
          { model: CID, max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
          KEY,
          { "x-claude-code-session-id": "sess-err" },
        ),
      );
      expect(res.status).toBe(429);
      await store.flush();
      const turns = await store.listTurns("sess-err");
      expect(turns).toHaveLength(1);
      expect(turns[0]?.errorClass).toBe("rate_limit");
      const analytics = await store.analytics(7);
      const row = analytics.find((r) => r.errors > 0);
      expect(row?.errors).toBe(1);
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("the server hook owns request/latency/failover metrics; capture owns tokens", async () => {
    const config = logsConfig();
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const h = handlerFor(runtimeFor(config, new Catalog([novaModel]), store));
    const mock = installFetchMock({ text: readFixtureText("converse-text.json") });
    try {
      const res = await h(
        post("/v1/messages", {
          model: CID,
          max_tokens: 64,
          messages: [{ role: "user", content: "hi" }],
          thinking: { type: "enabled" },
          output_config: { effort: "high" },
        }),
      );
      expect(res.status).toBe(200);
      await res.json();
      // Let the detached capture task record the turn + token counters.
      await new Promise((r) => setTimeout(r, 80));
      await store.flush();

      const text = metricsRegistry.render();
      expect(text).toMatch(
        /ccpp_requests_total\{provider="bedrock",model="bedrock\.converse\.us\.amazon\.nova-lite-v1:0",status="200",key_label="key-[0-9a-f]{8}",tier="direct"\} 1/,
      );
      expect(text).toMatch(
        /ccpp_tokens_input_total\{provider="bedrock",model="bedrock\.converse\.us\.amazon\.nova-lite-v1:0",key_label="key-[0-9a-f]{8}",tier="direct"\}/,
      );

      // The captured turn carried the inbound telemetry enums.
      const sessions = await store.listSessions();
      const turns = await store.listTurns(sessions[0]?.id ?? "");
      const telemetry = await store.getTurnTelemetry(turns[0]?.turnId ?? -1);
      expect(telemetry?.thinkingType).toBe("enabled");
      expect(telemetry?.effort).toBe("high");
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("MCP blocks are normalized BEFORE context optimization (order + onPruned counter)", async () => {
    const config = logsConfig({
      tokenOptimization: {
        enabled: true,
        compactAboveTokens: 1,
        keepRecentAssistantTurns: 1,
        pruneOldToolResults: true,
        maxOldToolResultChars: 20,
        stripOldThinking: false,
      },
    });
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const h = handlerFor(runtimeFor(config, new Catalog([novaModel]), store));
    const mock = installFetchMock({ text: readFixtureText("converse-text.json") });

    const originalDebug = logger.debug;
    let debugCalls = 0;
    logger.debug = () => {
      debugCalls++;
    };
    try {
      const long = "x".repeat(2000);
      const res = await h(
        post("/v1/messages", {
          model: CID,
          max_tokens: 64,
          messages: [
            { role: "user", content: "read the file" },
            {
              role: "assistant",
              content: [
                { type: "mcp_tool_use", id: "call_1", name: "read", server_name: "fs", input: {} },
              ],
            },
            {
              role: "user",
              content: [{ type: "mcp_tool_result", tool_use_id: "call_1", content: long }],
            },
            { role: "assistant", content: [{ type: "text", text: "done" }] },
            { role: "user", content: "thanks" },
          ],
        }),
      );
      expect(res.status).toBe(200);
      await res.json();

      // The MCP rewrite ran (debug line) AND the rewritten tool_result was
      // pruned by the optimizer — proving MCP ran BEFORE optimize. If the old
      // (optimize-first) order were in effect the mcp_tool_result would be an
      // unknown block type and the prune counter would stay 0.
      expect(debugCalls).toBeGreaterThan(0);
      const text = metricsRegistry.render();
      expect(text).toContain("ccpp_context_pruned_total 1");
      expect(text).toMatch(/ccpp_context_pruned_bytes_total [1-9]\d*/);
    } finally {
      logger.debug = originalDebug;
      mock.restore();
      await store.close();
    }
  });

  test("MCP normalization with the optimizer DISABLED still rewrites and measures", async () => {
    const config = logsConfig(); // no tokenOptimization block
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const h = handlerFor(runtimeFor(config, new Catalog([novaModel]), store));
    const mock = installFetchMock({ text: readFixtureText("converse-text.json") });

    const originalDebug = logger.debug;
    let debugCalls = 0;
    logger.debug = () => {
      debugCalls++;
    };
    try {
      const res = await h(
        post("/v1/messages", {
          model: CID,
          max_tokens: 64,
          messages: [
            {
              role: "assistant",
              content: [
                { type: "mcp_tool_use", id: "call_1", name: "read", server_name: "fs", input: {} },
              ],
            },
            {
              role: "user",
              content: [{ type: "mcp_tool_result", tool_use_id: "call_1", content: "ok" }],
            },
          ],
        }),
      );
      expect(res.status).toBe(200);
      await res.json();
      // The MCP rewrite still ran (debug line) even though no optimizer was
      // configured; the guard preview re-measured the MCP-changed body instead
      // of trusting the (absent) precomputed byte count.
      expect(debugCalls).toBeGreaterThan(0);
      // The optimizer was disabled, so no per-turn `turn_optimizer` row is
      // written — the disabled path stays zero-cost.
      await new Promise((r) => setTimeout(r, 80));
      await store.flush();
      const sessions = await store.listSessions();
      const turns = await store.listTurns(sessions[0]?.id ?? "");
      expect(turns).toHaveLength(1);
      expect(await store.getTurnOptimizer(turns[0]?.turnId ?? -1)).toBeNull();
    } finally {
      logger.debug = originalDebug;
      mock.restore();
      await store.close();
    }
  });

  /** Bedrock Converse + an external passthrough provider behind a virtual tier. */
  function optimizerConfig(overrides: Record<string, unknown> = {}): ProxyConfig {
    return validateConfig(
      rawConfig({
        logging: {
          enabled: true,
          dir: root,
          systemDir: "system",
          sessionDir: "sessions",
          capture: { systemPrompts: true, chatTurns: true },
        },
        providers: {
          bedrock: {
            credential: "long-term-key",
            hosts: {
              converse: "bedrock-runtime.{region}.amazonaws.com",
              mantle: "bedrock-mantle.{region}.api.aws",
              control: "bedrock.{region}.amazonaws.com",
            },
          },
          ext: {
            type: "anthropic",
            credential: "ext-key",
            auth: "bearer",
            baseUrl: "https://ext.example.com/anthropic",
            modelsUrl: "https://ext.example.com/v1/models",
          },
        },
        virtualModels: { "opt-tier": ["ext.anthropic.global.some-model", CID] },
        tokenOptimization: {
          enabled: true,
          compactAboveTokens: 1,
          keepRecentAssistantTurns: 1,
          pruneOldToolResults: true,
          maxOldToolResultChars: 20,
          stripOldThinking: true,
        },
        ...overrides,
      }),
    );
  }

  function optBody(): Record<string, unknown> {
    return {
      model: "virtual.anthropic.global.opt-tier",
      max_tokens: 64,
      messages: [
        { role: "user", content: "read the file" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "old reasoning" },
            { type: "tool_use", id: "t1", name: "Read", input: {} },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: LONG }] },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
        { role: "user", content: "thanks" },
      ],
    };
  }

  test("the optimizer row persists the SERVING attempt's stats, not a failed attempt's", async () => {
    const config = optimizerConfig();
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const h = handlerFor(runtimeFor(config, new Catalog([novaModel]), store));
    // ext (passthrough, stripThinking=false) 401s; bedrock Converse serves.
    const mock = installFetchMock([
      { status: 401, json: { type: "error", error: { type: "authentication_error" } } },
      { text: readFixtureText("converse-text.json") },
    ]);
    try {
      const res = await h(
        post("/v1/messages", optBody(), KEY, { "x-claude-code-session-id": "sess-opt" }),
      );
      expect(res.status).toBe(200);
      await res.json();
      await new Promise((r) => setTimeout(r, 80));
      await store.flush();

      // Interaction safety: the passthrough attempt preserved the thinking
      // block (it only 401'd), while the Converse attempt that SERVED stripped
      // it — the persisted row must reflect the SERVING (Converse) attempt.
      expect(mock.requests[0]?.body).toContain("old reasoning");
      expect(mock.requests[1]?.body).not.toContain("old reasoning");

      const turns = await store.listTurns("sess-opt");
      expect(turns).toHaveLength(1);
      const opt = await store.getTurnOptimizer(turns[0]?.turnId ?? -1);
      expect(opt).toMatchObject({
        arm: "active",
        triggered: true,
        thinkingBlocksRemoved: 1, // the Converse attempt's stats, not passthrough's 0
        toolResultsPruned: 1,
      });
      expect(opt?.bytesAfter).toBeLessThan(opt?.bytesBefore ?? 0);
      expect(opt?.frontier).toBe(3);
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("control arm forwards the ORIGINAL body and records arm=control, triggered=false", async () => {
    const config = optimizerConfig({
      tokenOptimization: {
        enabled: true,
        compactAboveTokens: 1,
        keepRecentAssistantTurns: 1,
        pruneOldToolResults: true,
        maxOldToolResultChars: 20,
        stripOldThinking: true,
        experimentActiveWeight: 0,
        experimentControlWeight: 1,
      },
    });
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const h = handlerFor(runtimeFor(config, new Catalog([novaModel]), store));
    const mock = installFetchMock({ text: readFixtureText("converse-text.json") });
    try {
      const res = await h(
        post("/v1/messages", { ...optBody(), model: CID }, KEY, {
          "x-claude-code-session-id": "sess-ctl",
        }),
      );
      expect(res.status).toBe(200);
      await res.json();
      // Control: the body reached the backend UNPRUNED (thinking survives into
      // the Converse reasoningContent mapping).
      expect(mock.requests[0]?.body).toContain("old reasoning");
      await new Promise((r) => setTimeout(r, 80));
      await store.flush();

      const turns = await store.listTurns("sess-ctl");
      const opt = await store.getTurnOptimizer(turns[0]?.turnId ?? -1);
      expect(opt).toMatchObject({
        arm: "control",
        triggered: false,
        thinkingBlocksRemoved: 0,
        toolResultsPruned: 0,
        frontier: 0,
      });
      // The size estimate is still recorded: the turn WOULD have triggered.
      expect(opt?.estimatedTokens).toBeGreaterThan(1);
      expect(opt?.bytesAfter).toBe(opt?.bytesBefore);
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("no session header on the enabled optimizer falls back to the active arm", async () => {
    const config = optimizerConfig({
      tokenOptimization: {
        enabled: true,
        compactAboveTokens: 1,
        keepRecentAssistantTurns: 1,
        pruneOldToolResults: true,
        maxOldToolResultChars: 20,
        stripOldThinking: true,
        experimentActiveWeight: 0,
        experimentControlWeight: 1,
      },
    });
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const h = handlerFor(runtimeFor(config, new Catalog([novaModel]), store));
    const mock = installFetchMock({ text: readFixtureText("converse-text.json") });
    try {
      const res = await h(post("/v1/messages", { ...optBody(), model: CID }));
      expect(res.status).toBe(200);
      await res.json();
      await new Promise((r) => setTimeout(r, 80));
      await store.flush();
      const sessions = await store.listSessions();
      const turns = await store.listTurns(sessions[0]?.id ?? "");
      const opt = await store.getTurnOptimizer(turns[0]?.turnId ?? -1);
      // header-less → active arm, and the active arm DID prune.
      expect(opt).toMatchObject({ arm: "active", triggered: true, toolResultsPruned: 1 });
    } finally {
      mock.restore();
      await store.close();
    }
  });
});

/* ==================================================================== *
 * resolvePort valid-value path + LogStore range-read error fallback
 * ==================================================================== */

describe("resolvePort valid-value path", () => {
  test("a valid PORT env value resolves without throwing (import-time guard)", async () => {
    const prev = process.env.PORT;
    process.env.PORT = "12345";
    try {
      // A cache-busting query forces a fresh module evaluation so the top-level
      // resolvePort guard runs the valid-return branch (line 121).
      const spec: string = "../src/server.ts?valid-port";
      await expect(import(spec)).resolves.toBeDefined();
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "PORT");
      else process.env.PORT = prev;
    }
  });
});

describe("LogStore.listTurnsSince read-error fallback", () => {
  test("after close it degrades to [] instead of throwing (SQL error catch)", async () => {
    const root = mkdtempSync(join(tmpdir(), "ccpp-wave2-lts-"));
    try {
      const config = validateConfig(
        rawConfig({
          logging: {
            enabled: true,
            dir: root,
            systemDir: "system",
            sessionDir: "sessions",
            capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
          },
        }),
      );
      const store = new LogStore(config.logging, { writerMode: "inline" });
      await store.close();
      expect(await store.listTurnsSince("sess", new Date().toISOString())).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
