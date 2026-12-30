/**
 * Surface split (Task 2.3): inference vs admin route tables, separate
 * credentials, the new GET /v1/tiers endpoint, /v1/models virtual-tier shape,
 * and caller-key attribution in the request context.
 *
 * Drives the REAL createFetchHandler twice (one handler per surface) with a
 * stubbed Runtime — no Bun.serve, no live discovery.
 */
import { describe, expect, test } from "bun:test";
import { authenticateAdmin } from "../src/auth/inbound.ts";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { UnauthorizedError } from "../src/errors.ts";
import { Catalog, type DiscoveredModel } from "../src/model/catalog.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";
import { installFetchMock } from "./helpers/fetch-mock.ts";

const INFERENCE_KEY = "ccpp-surface-inference-key";
const ADMIN_KEY = "ccpp-surface-admin-key";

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

const metaModel: DiscoveredModel = {
  provider: "meta",
  awsRegion: "",
  regionKey: "global",
  backend: "anthropic",
  nativeModelId: "muse-ember-1.1",
  isAnthropic: true,
  supportsOnDemand: true,
  profiles: [],
  streaming: true,
};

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

interface RawOptions {
  readonly withAdmin?: boolean;
  readonly withTiers?: boolean;
  readonly blockedModels?: string[];
}

function rawConfig(opts: RawOptions = {}): Record<string, unknown> {
  const withAdmin = opts.withAdmin !== false;
  const withTiers = opts.withTiers !== false;
  return {
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [{ label: "client-a", key: INFERENCE_KEY }] },
    ...(withAdmin ? { admin: { port: 8788, keys: [{ label: "owner", key: ADMIN_KEY }] } } : {}),
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      bedrock: {
        credential: "long-term-secret",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
      zai: {
        type: "anthropic",
        credential: "zai-secret",
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/anthropic",
        countTokens: true,
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
      },
      meta: {
        type: "anthropic",
        credential: "meta-secret",
        auth: "x-api-key",
        baseUrl: "https://api.meta.ai",
        modelsUrl: "https://api.meta.ai/v1/models",
      },
      ghost: {
        type: "anthropic",
        credential: "",
        auth: "bearer",
        baseUrl: "https://ghost.example/anthropic",
        modelsUrl: "https://ghost.example/v1/models",
      },
    },
    ...(opts.blockedModels !== undefined ? { blockedModels: opts.blockedModels } : {}),
    ...(withTiers
      ? {
          virtualModels: {
            "sonnet-like": [
              "meta.anthropic.global.muse-ember-1.1",
              "zai.anthropic.global.glm-5.3",
              "ghost.anthropic.global.ghost-model",
              "bedrock.converse.us.amazon.nova-lite-v1:0",
            ],
            "haiku-like": ["zai.anthropic.global.glm-5.3"],
          },
        }
      : {}),
    logging: { enabled: false, dir: "./logs", systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: true },
  };
}

function makeRuntime(opts: RawOptions = {}): Runtime {
  const config: ProxyConfig = validateConfig(rawConfig(opts));
  const catalog = new Catalog([novaModel, metaModel, zaiModel], []);
  return {
    config,
    tokenProvider: async () => "test-bearer",
    catalogManager: { current: () => catalog, stop: () => {} },
    logStore: { isEnabled: () => false, captureActive: () => false },
  } as unknown as Runtime;
}

function inferenceHandler(runtime: Runtime = makeRuntime()): (req: Request) => Promise<Response> {
  return createFetchHandler(
    () => runtime,
    async () => undefined,
    "inference",
  );
}

function adminHandler(runtime: Runtime = makeRuntime()): (req: Request) => Promise<Response> {
  return createFetchHandler(
    () => runtime,
    async () => undefined,
    "admin",
  );
}

function req(path: string, key?: string, method = "GET"): Request {
  const headers: Record<string, string> = {};
  if (key !== undefined) headers.authorization = `Bearer ${key}`;
  return new Request(`http://localhost${path}`, { method, headers });
}

function postBody(path: string, body: unknown, key?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key !== undefined) headers.authorization = `Bearer ${key}`;
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("authenticateAdmin", () => {
  test("accepts an admin key entry and rejects inference keys / missing credentials", () => {
    const config = validateConfig(rawConfig());
    const entry = authenticateAdmin(req("/x", ADMIN_KEY), config);
    expect(entry.label).toBe("owner");
    expect(() => authenticateAdmin(req("/x", INFERENCE_KEY), config)).toThrow(UnauthorizedError);
    expect(() => authenticateAdmin(req("/x"), config)).toThrow(UnauthorizedError);
  });

  test("without an admin block no credential can match", () => {
    const config = validateConfig(rawConfig({ withAdmin: false }));
    expect(() => authenticateAdmin(req("/x", ADMIN_KEY), config)).toThrow(UnauthorizedError);
  });
});

describe("inference surface", () => {
  test("/v1/models and /v1/tiers require the inference key", async () => {
    const h = inferenceHandler();
    for (const path of ["/v1/models", "/v1/tiers"]) {
      expect((await h(req(path))).status).toBe(401);
      expect((await h(req(path, ADMIN_KEY))).status).toBe(401);
      expect((await h(req(path, INFERENCE_KEY))).status).toBe(200);
    }
  });

  test("admin key is rejected on /v1/messages and /v1/messages/count_tokens", async () => {
    const h = inferenceHandler();
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const res = await h(postBody(path, { model: "x" }, ADMIN_KEY));
      expect(res.status).toBe(401);
    }
  });

  test("management routes are 404 on the inference surface", async () => {
    const h = inferenceHandler();
    for (const path of [
      "/",
      "/status",
      "/status.json",
      "/config",
      "/logs",
      "/providers",
      "/chat",
      "/api/config",
      "/api/config/status",
      "/api/providers/status",
      "/api/logs/system",
      "/api/chat",
      "/metrics",
    ]) {
      const res = await h(req(path, INFERENCE_KEY));
      expect(res.status, path).toBe(404);
    }
  });

  test("/api/hello stays public (HEAD 204, GET JSON) on the inference surface", async () => {
    const h = inferenceHandler();
    const head = await h(req("/api/hello", undefined, "HEAD"));
    expect(head.status).toBe(204);
    const get = await h(req("/api/hello"));
    expect(get.status).toBe(200);
    expect(((await get.json()) as { status: string }).status).toBe("ok");
  });

  test("inference dispatch records the matched caller key label in request context", async () => {
    const h = inferenceHandler();
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      // Missing max_tokens -> 400 after auth, proving auth ran with the label.
      const res = await h(
        postBody("/v1/messages", { model: "zai.anthropic.global.glm-5.3" }, INFERENCE_KEY),
      );
      expect(res.status).toBe(400);
    } finally {
      console.log = origLog;
    }
    const completedLine = lines.find((l) => l.includes("request completed"));
    expect(completedLine).toBeDefined();
    const completed = JSON.parse(completedLine as string) as Record<string, unknown>;
    expect(completed.msg).toBe("request completed");
    expect(completed.keyLabel).toBe("client-a");
  });
});

describe("admin surface", () => {
  test("without an admin block every admin route is 404 (hello stays public)", async () => {
    const h = adminHandler(makeRuntime({ withAdmin: false }));
    for (const path of [
      "/",
      "/status.json",
      "/config",
      "/logs",
      "/providers",
      "/chat",
      "/api/config",
      "/api/config/status",
      "/api/providers/status",
      "/api/logs/system",
      "/api/chat",
      "/metrics",
    ]) {
      expect((await h(req(path, ADMIN_KEY))).status, path).toBe(404);
    }
    expect((await h(req("/api/hello"))).status).toBe(200);
    expect((await h(req("/api/hello", undefined, "HEAD"))).status).toBe(204);
  });

  test("HTML shells are public markup; /status.json and APIs require the admin key", async () => {
    const h = adminHandler();
    for (const path of ["/", "/config", "/logs", "/providers", "/chat"]) {
      expect((await h(req(path))).status, path).toBe(200);
    }
    for (const path of [
      "/status.json",
      "/metrics",
      "/api/config",
      "/api/config/status",
      "/api/providers/status",
      "/api/config/auth",
      "/api/logs/system",
      "/api/logs/analytics",
    ]) {
      expect((await h(req(path))).status, `${path} unauth`).toBe(401);
      expect((await h(req(path, INFERENCE_KEY))).status, `${path} inference key`).toBe(401);
      expect((await h(req(path, ADMIN_KEY))).status, `${path} admin key`).not.toBe(401);
    }
  });

  test("inference routes are 404 on the admin surface", async () => {
    const h = adminHandler();
    for (const path of ["/v1/models", "/v1/tiers"]) {
      expect((await h(req(path, ADMIN_KEY))).status).toBe(404);
    }
    expect(
      (await h(postBody("/v1/messages", { model: "x", max_tokens: 1, messages: [] }, ADMIN_KEY)))
        .status,
    ).toBe(404);
  });

  test("POST /api/config requires admin auth + CSRF, not the inference key", async () => {
    const h = adminHandler();
    const body = JSON.stringify({ server: { host: "127.0.0.1" } });
    const mk = (key?: string, csrf = false) =>
      new Request("http://localhost/api/config", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key !== undefined ? { authorization: `Bearer ${key}` } : {}),
          ...(csrf ? { "x-ccpp-csrf": "1" } : {}),
        },
        body,
      });
    expect((await h(mk(INFERENCE_KEY, true))).status).toBe(401);
    expect((await h(mk(ADMIN_KEY, false))).status).toBe(401);
    expect((await h(mk(ADMIN_KEY, true))).status).not.toBe(401);
  });

  test("POST /api/chat runs inference with the admin key (no inbound key needed)", async () => {
    const mock = installFetchMock({
      json: {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok-from-chat" }],
        usage: { input_tokens: 2, output_tokens: 1 },
        stop_reason: "end_turn",
      },
    });
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const res = await adminHandler()(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: {
            authorization: `Bearer ${ADMIN_KEY}`,
            "content-type": "application/json",
            "x-ccpp-csrf": "1",
            origin: "http://localhost",
          },
          body: JSON.stringify({
            model: "zai.anthropic.global.glm-5.3",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        content?: Array<{ type: string; text?: string }>;
      };
      expect(body.content?.[0]?.text).toBe("ok-from-chat");
      const completedLine = lines.find((l) => l.includes("request completed"));
      expect(completedLine).toBeDefined();
      const completed = JSON.parse(completedLine as string) as Record<string, unknown>;
      expect(completed.msg).toBe("request completed");
      expect(completed.keyLabel).toBe("owner");
    } finally {
      console.log = origLog;
      mock.restore();
    }
  });

  test("POST /api/chat authenticates against the admin key and still reaches dispatch", async () => {
    const h = adminHandler();
    const mk = (key?: string, csrf = false) =>
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key !== undefined ? { authorization: `Bearer ${key}` } : {}),
          ...(csrf ? { "x-ccpp-csrf": "1" } : {}),
        },
        body: JSON.stringify({ model: "ghost.anthropic.global.ghost-model", messages: [] }),
      });
    expect((await h(mk(INFERENCE_KEY, true))).status).toBe(401);
    expect((await h(mk(ADMIN_KEY, false))).status).toBe(401);
    // Passes auth + CSRF; the inactive ghost provider fails routing (404) but
    // the request is no longer rejected at the auth/CSRF gate and never leaves
    // the process.
    expect((await h(mk(ADMIN_KEY, true))).status).not.toBe(401);
  });
});

describe("GET /v1/tiers and /v1/models virtual entries (R3, blocked filtering)", () => {
  const opts: RawOptions = { blockedModels: ["meta.*"] };

  test("/v1/tiers returns configured tiers in config order with blocked candidates filtered", async () => {
    const h = inferenceHandler(makeRuntime(opts));
    const res = await h(req("/v1/tiers", INFERENCE_KEY));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      tiers: Array<{
        name: string;
        candidates: string[];
        available: string[];
        resolution: string | null;
        reasons: Array<string | null>;
      }>;
    };
    expect(json.tiers.map((t) => t.name)).toEqual(["sonnet-like", "haiku-like"]);
    const sonnet = json.tiers[0];
    expect(sonnet?.candidates).toEqual([
      "zai.anthropic.global.glm-5.3",
      "ghost.anthropic.global.ghost-model",
      "bedrock.converse.us.amazon.nova-lite-v1:0",
    ]);
    expect(sonnet?.available).toEqual([
      "zai.anthropic.global.glm-5.3",
      "bedrock.converse.us.amazon.nova-lite-v1:0",
    ]);
    expect(sonnet?.resolution).toBe("zai.anthropic.global.glm-5.3");
    // reasons is parallel to candidates: ghost is unavailable, the rest route.
    expect(sonnet?.reasons?.length).toBe(3);
    expect(sonnet?.reasons?.[0]).toBeNull();
    expect(typeof sonnet?.reasons?.[1]).toBe("string");
    expect(sonnet?.reasons?.[2]).toBeNull();
    const raw = JSON.stringify(json);
    expect(raw).not.toContain("meta.anthropic.global.muse-ember-1.1");
    expect(raw).not.toContain("muse-ember");
  });

  test("/v1/models virtual entries carry aliasOf + candidates/available/reasons", async () => {
    const h = inferenceHandler(makeRuntime(opts));
    const res = await h(req("/v1/models", INFERENCE_KEY));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: Array<{
        id: string;
        aliasOf?: string | null;
        candidates?: string[];
        available?: string[];
        reasons?: Array<string | null>;
      }>;
    };
    const tier = json.data.find((m) => m.id === "virtual.anthropic.global.sonnet-like");
    expect(tier).toBeDefined();
    expect(tier?.aliasOf).toBe("zai.anthropic.global.glm-5.3");
    expect(tier?.candidates).toEqual([
      "zai.anthropic.global.glm-5.3",
      "ghost.anthropic.global.ghost-model",
      "bedrock.converse.us.amazon.nova-lite-v1:0",
    ]);
    expect(tier?.available).toEqual([
      "zai.anthropic.global.glm-5.3",
      "bedrock.converse.us.amazon.nova-lite-v1:0",
    ]);
    expect(typeof tier?.reasons?.[1]).toBe("string");
    const raw = JSON.stringify(json);
    expect(raw).not.toContain("meta.anthropic.global.muse-ember-1.1");
  });

  test("no virtualModels block => /v1/tiers returns an empty list", async () => {
    const h = inferenceHandler(makeRuntime({ withTiers: false }));
    const res = await h(req("/v1/tiers", INFERENCE_KEY));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tiers: [] });
  });
});
