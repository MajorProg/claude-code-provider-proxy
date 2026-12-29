/**
 * Per-key limits (R11) + raw estimate plumbing — unit tests for
 * `assertKeyLimits` and end-to-end dispatch tests through createDualHandler.
 *
 * Only the outbound HTTP boundary is mocked (captured Anthropic passthrough
 * fixture); all request parsing, auth, limit enforcement and routing are the
 * real implementation.
 */
import { describe, expect, test } from "bun:test";
import { type InboundKeyEntry, type ProxyConfig, validateConfig } from "../src/config.ts";
import { BadRequestError, PayloadTooLargeError } from "../src/errors.ts";
import { estimateInputTokensFromBytes } from "../src/failover.ts";
import { Catalog } from "../src/model/catalog.ts";
import { optimizeContext } from "../src/paths/context-optimizer.ts";
import type { JsonObject } from "../src/paths/relay.ts";
import { assertKeyLimits, type Runtime } from "../src/server.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";
import { createDualHandler } from "./helpers/surface.ts";

function keyEntry(overrides: Partial<InboundKeyEntry> = {}): InboundKeyEntry {
  return { label: "compliance", secret: { kind: "literal", value: "secret" }, ...overrides };
}

function caught(fn: () => void): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected function to throw");
}

describe("assertKeyLimits — contextWindowTokens", () => {
  test("estimate equal to the limit is allowed", () => {
    const key = keyEntry({ contextWindowTokens: 200_000 });
    expect(() => assertKeyLimits({}, key, 200_000)).not.toThrow();
  });

  test("estimate above the limit throws 413 with label, estimate and limit", () => {
    const key = keyEntry({ contextWindowTokens: 200_000 });
    const err = caught(() => assertKeyLimits({}, key, 200_001));
    expect(err).toBeInstanceOf(PayloadTooLargeError);
    const e = err as PayloadTooLargeError;
    expect(e.status).toBe(413);
    expect(e.type).toBe("request_too_large");
    expect(e.message).toBe(
      'Request exceeds contextWindowTokens of key "compliance" (estimated 200001 tokens, limit 200000)',
    );
  });

  test("key without contextWindowTokens is unaffected by a huge estimate", () => {
    expect(() => assertKeyLimits({}, keyEntry(), 99_999_999)).not.toThrow();
  });
});

describe("assertKeyLimits — maxOutputTokens", () => {
  test("numeric max_tokens equal to the limit is allowed", () => {
    const key = keyEntry({ maxOutputTokens: 100 });
    expect(() => assertKeyLimits({ max_tokens: 100 }, key, 1)).not.toThrow();
  });

  test("numeric max_tokens above the limit throws 400 with label and limit", () => {
    const key = keyEntry({ label: "limited", maxOutputTokens: 100 });
    const err = caught(() => assertKeyLimits({ max_tokens: 101 }, key, 1));
    expect(err).toBeInstanceOf(BadRequestError);
    const e = err as BadRequestError;
    expect(e.status).toBe(400);
    expect(e.type).toBe("invalid_request_error");
    expect(e.message).toBe(
      'Request exceeds maxOutputTokens of key "limited" (max_tokens 101, limit 100)',
    );
  });

  test("missing or non-numeric max_tokens is a no-op for the key limit", () => {
    const key = keyEntry({ maxOutputTokens: 1 });
    expect(() => assertKeyLimits({}, key, 1)).not.toThrow();
    expect(() => assertKeyLimits({ max_tokens: "101" }, key, 1)).not.toThrow();
    expect(() => assertKeyLimits({ max_tokens: null }, key, 1)).not.toThrow();
  });

  test("key without maxOutputTokens is unaffected by a huge max_tokens", () => {
    expect(() => assertKeyLimits({ max_tokens: 999_999 }, keyEntry(), 1)).not.toThrow();
  });
});

describe("assertKeyLimits — missing/unknown fields", () => {
  test("key with no limits and parsed object with unknown fields is a no-op", () => {
    const parsed: JsonObject = { max_tokens: 10, unknown_field: { nested: true } };
    expect(() => assertKeyLimits(parsed, keyEntry(), 50_000_000)).not.toThrow();
  });
});

const KEY_COMPLIANCE = "ccpp-key-compliance";
const KEY_LIMITED = "ccpp-key-limited";
const KEY_FREE = "ccpp-key-free";
const KEY_ADMIN = "ccpp-key-admin";
const MODEL = "deepseek.anthropic.global.deepseek-flash";

interface ConfigOptions {
  keys: unknown[];
  tokenOptimization?: Record<string, unknown>;
}

function makeConfig(opts: ConfigOptions): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: opts.keys },
    admin: { port: 8788, keys: [{ label: "owner", key: KEY_ADMIN }] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      deepseek: {
        type: "anthropic",
        credential: "test-deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    },
    logging: { enabled: false, dir: "./logs", systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: true },
    ...(opts.tokenOptimization ? { tokenOptimization: opts.tokenOptimization } : {}),
  });
}

function handlerFor(config: ProxyConfig) {
  const catalog = new Catalog([]);
  const runtime = {
    config,
    tokenProvider: null,
    catalogManager: { current: () => catalog, stop: () => {} },
    logStore: { isEnabled: () => false, captureActive: () => false },
  };
  return createDualHandler(() => runtime as unknown as Runtime);
}

function postMessages(body: unknown, key: string): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function textResponseMock() {
  return installFetchMock({
    text: readFixtureText("anthropic-text.json"),
    headers: { "content-type": "application/json" },
  });
}

function baseBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: MODEL,
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
    ...extra,
  };
}

function rawEstimate(body: unknown): number {
  return estimateInputTokensFromBytes(new TextEncoder().encode(JSON.stringify(body)).byteLength);
}

describe("dispatchMessages — key contextWindowTokens on raw inbound estimate", () => {
  test("estimate exactly equal to the key limit is allowed", async () => {
    const body = baseBody();
    const estimate = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({
        keys: [{ label: "compliance", key: KEY_COMPLIANCE, contextWindowTokens: estimate }],
      }),
    );
    const mock = textResponseMock();
    try {
      const res = await handler(postMessages(body, KEY_COMPLIANCE));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test("estimate one over the key limit is rejected 413 before any upstream fetch", async () => {
    const body = baseBody();
    const estimate = rawEstimate(body);
    const limit = estimate - 1;
    const handler = handlerFor(
      makeConfig({
        keys: [{ label: "compliance", key: KEY_COMPLIANCE, contextWindowTokens: limit }],
      }),
    );
    const mock = textResponseMock();
    try {
      const res = await handler(postMessages(body, KEY_COMPLIANCE));
      expect(res.status).toBe(413);
      const json = (await res.json()) as { error: { type: string; message: string } };
      expect(json.error.type).toBe("request_too_large");
      expect(json.error.message).toBe(
        `Request exceeds contextWindowTokens of key "compliance" (estimated ${estimate} tokens, limit ${limit})`,
      );
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });

  test("optimizer enabled still rejects a raw-over-limit body without fetching", async () => {
    const huge = "x".repeat(4000);
    const body = {
      model: MODEL,
      max_tokens: 16,
      messages: [
        { role: "user", content: "start" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "working" },
            { type: "tool_use", id: "t1", name: "Read", input: { path: "a" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: huge }],
        },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
      ],
    };
    const raw = rawEstimate(body);
    const optimizerBlock = {
      enabled: true,
      compactAboveTokens: 10,
      keepRecentAssistantTurns: 0,
      pruneOldToolResults: true,
      maxOldToolResultChars: 40,
      stripOldThinking: true,
    };
    const config = makeConfig({
      keys: [{ label: "compliance", key: KEY_COMPLIANCE, contextWindowTokens: raw - 1 }],
      tokenOptimization: optimizerBlock,
    });
    // Sanity: the real optimizer WOULD shrink this body below the raw estimate
    // (post-optimizer estimate fits the limit); the key limit must still reject
    // on the raw inbound estimate, before optimization runs.
    const optimized = optimizeContext(body as JsonObject, config.tokenOptimization);
    const optimizedEstimate = estimateInputTokensFromBytes(
      new TextEncoder().encode(JSON.stringify(optimized.body)).byteLength,
    );
    expect(optimized.stats.triggered).toBe(true);
    expect(optimizedEstimate).toBeLessThan(raw);
    expect(optimizedEstimate).toBeLessThanOrEqual(raw - 1);

    const handler = handlerFor(config);
    const mock = textResponseMock();
    try {
      const res = await handler(postMessages(body, KEY_COMPLIANCE));
      expect(res.status).toBe(413);
      const json = (await res.json()) as { error: { type: string; message: string } };
      expect(json.error.type).toBe("request_too_large");
      expect(json.error.message).toContain('contextWindowTokens of key "compliance"');
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });
});

describe("dispatchMessages — key maxOutputTokens", () => {
  test("max_tokens above the key limit is rejected 400 before any upstream fetch", async () => {
    const handler = handlerFor(
      makeConfig({
        keys: [{ label: "limited", key: KEY_LIMITED, maxOutputTokens: 64 }],
      }),
    );
    const mock = textResponseMock();
    try {
      const res = await handler(postMessages(baseBody({ max_tokens: 65 }), KEY_LIMITED));
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { type: string; message: string } };
      expect(json.error.type).toBe("invalid_request_error");
      expect(json.error.message).toBe(
        'Request exceeds maxOutputTokens of key "limited" (max_tokens 65, limit 64)',
      );
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });

  test("max_tokens equal to the key limit is allowed", async () => {
    const handler = handlerFor(
      makeConfig({
        keys: [{ label: "limited", key: KEY_LIMITED, maxOutputTokens: 64 }],
      }),
    );
    const mock = textResponseMock();
    try {
      const res = await handler(postMessages(baseBody({ max_tokens: 64 }), KEY_LIMITED));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test("missing max_tokens keeps the existing 400 and never fetches", async () => {
    const handler = handlerFor(
      makeConfig({
        keys: [{ label: "limited", key: KEY_LIMITED, maxOutputTokens: 64 }],
      }),
    );
    const mock = textResponseMock();
    try {
      const body = baseBody();
      delete body.max_tokens;
      const res = await handler(postMessages(body, KEY_LIMITED));
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { type: string; message: string } };
      expect(json.error.type).toBe("invalid_request_error");
      expect(json.error.message).toContain("max_tokens");
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });
});

describe("dispatchMessages — per-key isolation and keys without limits", () => {
  test("a key with no limits succeeds on a body another key would reject", async () => {
    const body = baseBody({ max_tokens: 500 });
    const estimate = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({
        keys: [
          { label: "compliance", key: KEY_COMPLIANCE, contextWindowTokens: estimate - 1 },
          { label: "limited", key: KEY_LIMITED, maxOutputTokens: 64 },
          { label: "free", key: KEY_FREE },
          "ccpp-key-legacy-string",
        ],
      }),
    );
    const mock = textResponseMock();
    try {
      const res = await handler(postMessages(body, KEY_FREE));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });
});

describe("/api/chat — admin key has no inbound key limits", () => {
  test("a large /api/chat request is not rejected by an inference key's limits", async () => {
    const handler = handlerFor(
      makeConfig({
        keys: [{ label: "compliance", key: KEY_COMPLIANCE, contextWindowTokens: 2 }],
      }),
    );
    const mock = textResponseMock();
    try {
      const res = await handler(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers: {
            authorization: `Bearer ${KEY_ADMIN}`,
            "content-type": "application/json",
            "x-ccpp-csrf": "1",
            origin: "http://localhost",
          },
          body: JSON.stringify({
            model: MODEL,
            messages: [{ role: "user", content: `hello ${"x".repeat(2000)}` }],
          }),
        }),
      );
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });
});
