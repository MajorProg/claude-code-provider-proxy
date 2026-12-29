/**
 * R22: successful `/v1/messages` and `/api/chat` responses carry
 * `x-ccpp-served-model: <served canonical id>`; errors do not.
 *
 * Drives the REAL handler (createFetchHandler) with captured fixtures,
 * mocking only the outbound fetch boundary, plus direct `withServedModel`
 * unit checks (header preservation, streaming body intact).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { LogStore } from "../src/logging/log-store.ts";
import { Catalog, type DiscoveredModel } from "../src/model/catalog.ts";
import { type Runtime, withServedModel } from "../src/server.ts";
import {
  installFetchMock,
  readFixtureBase64,
  readFixtureText,
  streamOf,
} from "./helpers/fetch-mock.ts";
import { createDualHandler } from "./helpers/surface.ts";

const KEY = "ccpp-served-model-key";
const CID = "bedrock.converse.us.amazon.nova-lite-v1:0";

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

function makeConfig(loggingDir?: string): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [KEY] },
    admin: { port: 8788, keys: [{ label: "admin", key: KEY }] },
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
    },
    logging:
      loggingDir !== undefined
        ? {
            enabled: true,
            dir: loggingDir,
            systemDir: "system",
            sessionDir: "sessions",
            capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
          }
        : { enabled: false, dir: "./logs", systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: true },
  });
}

function makeRuntime(config: ProxyConfig, logStore?: LogStore): Runtime {
  const catalog = new Catalog([novaModel]);
  return {
    config,
    tokenProvider: async () => "test-bearer",
    catalogManager: { current: () => catalog, stop: () => {} },
    logStore: logStore ?? { isEnabled: () => false, captureActive: () => false },
  } as unknown as Runtime;
}

function handler(logStore?: LogStore, config = makeConfig()) {
  return createDualHandler(() => makeRuntime(config, logStore));
}

function postMessages(body: unknown): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("withServedModel (unit)", () => {
  test("JSON response: header set, status/content-type/other headers preserved, body intact", async () => {
    const original = new Response('{"type":"message"}', {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-custom": "keep",
        "cache-control": "no-store",
      },
    });
    const wrapped = withServedModel(original, CID);
    expect(wrapped.status).toBe(200);
    expect(wrapped.headers.get("x-ccpp-served-model")).toBe(CID);
    expect(wrapped.headers.get("content-type")).toContain("application/json");
    expect(wrapped.headers.get("x-custom")).toBe("keep");
    expect(wrapped.headers.get("cache-control")).toBe("no-store");
    expect(await wrapped.text()).toBe('{"type":"message"}');
  });

  test("streaming response: header set and SSE body still streams unchanged (not buffered)", async () => {
    const chunks = [
      new TextEncoder().encode("event: message_start\n\n"),
      new TextEncoder().encode("data: {}\n\n"),
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    });
    const original = new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
    const wrapped = withServedModel(original, CID);
    expect(wrapped.headers.get("x-ccpp-served-model")).toBe(CID);
    expect(wrapped.headers.get("content-type")).toContain("text/event-stream");
    const text = await wrapped.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("data: {}");
    // The wrapped body is the (same) stream, not a materialised copy.
    expect(wrapped.body).toBe(original.body);
  });

  test("status and statusText are preserved", async () => {
    const wrapped = withServedModel(
      new Response("created-body", { status: 201, statusText: "Created" }),
      CID,
    );
    expect(wrapped.status).toBe(201);
    expect(wrapped.statusText).toBe("Created");
    expect(await wrapped.text()).toBe("created-body");
  });

  test("streamOf helper body survives wrapping", async () => {
    const body = streamOf(new TextEncoder().encode("hello-stream"), 2);
    const wrapped = withServedModel(
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
      CID,
    );
    expect(await wrapped.text()).toBe("hello-stream");
  });
});

describe("x-ccpp-served-model on POST /v1/messages (R22)", () => {
  test("non-streaming JSON response carries the served canonical id", async () => {
    const mock = installFetchMock({ text: readFixtureText("converse-text.json") });
    try {
      const res = await handler()(
        postMessages({
          model: CID,
          max_tokens: 64,
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ccpp-served-model")).toBe(CID);
      expect(res.headers.get("content-type") ?? "").toContain("application/json");
      const json = (await res.json()) as { type?: string };
      expect(json.type).toBe("message");
    } finally {
      mock.restore();
    }
  });

  test("streaming SSE response carries the served canonical id and still streams", async () => {
    const bytes = readFixtureBase64("converse-stream.b64");
    const mock = installFetchMock({ stream: bytes, chunks: 5 });
    try {
      const res = await handler()(
        postMessages({
          model: CID,
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ccpp-served-model")).toBe(CID);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
      const sse = await res.text();
      expect(sse).toContain("event: message_start");
      expect(sse).toContain("event: message_stop");
    } finally {
      mock.restore();
    }
  });

  test("header survives the capture tee when logging capture is enabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "ccpp-served-model-capture-"));
    const config = makeConfig(root);
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const mock = installFetchMock({ text: readFixtureText("converse-text.json") });
    try {
      const res = await handler(
        store,
        config,
      )(
        postMessages({
          model: CID,
          max_tokens: 64,
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ccpp-served-model")).toBe(CID);
      const json = (await res.json()) as { type?: string };
      expect(json.type).toBe("message");
      await store.flush();
    } finally {
      mock.restore();
      await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("error responses carry no served-model header", async () => {
    const mock = installFetchMock({ status: 500, text: "upstream boom" });
    try {
      const res = await handler()(
        postMessages({
          model: CID,
          max_tokens: 64,
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.headers.get("x-ccpp-served-model")).toBeNull();
    } finally {
      mock.restore();
    }
  });
});

describe("x-ccpp-served-model reflects the failover-served candidate (R22)", () => {
  const ZAI_POOL = [
    { credential: "primary-key", label: "primary" },
    { credential: "secondary-key", label: "secondary" },
  ];

  function tieredHandler() {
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
          credentials: ZAI_POOL,
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
        alibaba: {
          type: "anthropic",
          credential: "alibaba-key",
          auth: "x-api-key",
          baseUrl: "https://dashscope-intl.aliyuncs.com/apps/anthropic",
          countTokens: true,
          modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
        },
      },
      virtualModels: {
        "sonnet-like": ["zai.anthropic.global.glm-5.3", "alibaba.anthropic.global.qwen3-max"],
      },
      logging: { enabled: false },
      chatPage: { enabled: false },
    });
    const catalog = new Catalog([]);
    const runtime = {
      config,
      tokenProvider: null,
      catalogManager: { current: () => catalog, stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
    } as unknown as Runtime;
    return createDualHandler(() => runtime);
  }

  test("primary candidate 429s on both keys -> header names the second candidate", async () => {
    const anthropicOk = {
      status: 200,
      text: readFixtureText("anthropic-text.json"),
      headers: { "content-type": "application/json" },
    };
    const mock = installFetchMock([
      { status: 429, json: { error: { message: "rate limited" } } },
      { status: 429, json: { error: { message: "rate limited" } } },
      anthropicOk,
    ]);
    try {
      const res = await tieredHandler()(
        postMessages({
          model: "virtual.anthropic.global.sonnet-like",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(3);
      expect(res.headers.get("x-ccpp-served-model")).toBe("alibaba.anthropic.global.qwen3-max");
    } finally {
      mock.restore();
    }
  });

  test("primary candidate serves -> header names the primary candidate", async () => {
    const anthropicOk = {
      status: 200,
      text: readFixtureText("anthropic-text.json"),
      headers: { "content-type": "application/json" },
    };
    const mock = installFetchMock(anthropicOk);
    try {
      const res = await tieredHandler()(
        postMessages({
          model: "virtual.anthropic.global.sonnet-like",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ccpp-served-model")).toBe("zai.anthropic.global.glm-5.3");
    } finally {
      mock.restore();
    }
  });
});

describe("x-ccpp-served-model on POST /api/chat (R22)", () => {
  test("successful chat response carries the served canonical id", async () => {
    const mock = installFetchMock({ text: readFixtureText("converse-text.json") });
    try {
      const res = await handler()(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: {
            authorization: `Bearer ${KEY}`,
            "content-type": "application/json",
            "x-ccpp-csrf": "1",
            origin: "http://localhost",
          },
          body: JSON.stringify({
            model: CID,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ccpp-served-model")).toBe(CID);
      expect(res.headers.get("content-type") ?? "").toContain("application/json");
      const json = (await res.json()) as { type?: string };
      expect(json.type).toBe("message");
    } finally {
      mock.restore();
    }
  });
});
