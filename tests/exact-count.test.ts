/**
 * Exact countTokens near limit (R12) — hermetic tests.
 *
 * Only the outbound HTTP boundary is mocked (captured Anthropic passthrough
 * fixtures for messages; the count_tokens response keeps the captured
 * `{ input_tokens: N }` shape from tests/fixtures/anthropic-count.json with a
 * test-chosen N so the 90% / limit boundaries can be exercised). All routing,
 * failover-engine, auth, header and server dispatch code under test is real.
 */
import { describe, expect, test } from "bun:test";
import { type InboundKeyEntry, type ProxyConfig, validateConfig } from "../src/config.ts";
import { canCountTokens, countTokensForTarget } from "../src/count-tokens.ts";
import { BadRequestError, PayloadTooLargeError, UpstreamError } from "../src/errors.ts";
import {
  type ExactCountOptions,
  estimateInputTokensFromBytes,
  exactCountThreshold,
  executeWithFailover,
} from "../src/failover.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog } from "../src/model/catalog.ts";
import type { RouteTarget } from "../src/router.ts";
import type { Runtime } from "../src/server.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";
import { createDualHandler } from "./helpers/surface.ts";

const KEY = "ccpp-key-exact";
const KEY_ADMIN = "ccpp-key-admin";
const MODEL = "deepseek.anthropic.global.deepseek-flash";
const MODEL2 = "alibaba.anthropic.global.qwen3-max";
const TIER = "virtual.anthropic.global.exact-tier";
const HDR = { get: (n: string) => (n === "anthropic-version" ? "2023-06-01" : null) };

interface ConfigOpts {
  keys?: unknown[];
  deepseekWindow?: number;
  deepseekCountTokens?: boolean;
  deepseekPool?: unknown[];
  alibabaCountTokens?: boolean;
  virtualModels?: Record<string, string[]>;
}

function makeConfig(opts: ConfigOpts = {}): ProxyConfig {
  const deepseek: Record<string, unknown> = {
    type: "anthropic",
    auth: "x-api-key",
    baseUrl: "https://api.deepseek.com/anthropic",
    countTokens: opts.deepseekCountTokens ?? true,
    modelsUrl: "https://api.deepseek.com/v1/models",
    ...(opts.deepseekPool !== undefined
      ? { credentials: opts.deepseekPool }
      : { credential: "deepseek-key" }),
    ...(opts.deepseekWindow !== undefined
      ? { contextWindows: [{ pattern: "^deepseek-", tokens: opts.deepseekWindow }] }
      : {}),
  };
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: opts.keys ?? [KEY] },
    admin: { port: 8788, keys: [{ label: "owner", key: KEY_ADMIN }] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      deepseek,
      alibaba: {
        type: "anthropic",
        credential: "alibaba-key",
        auth: "x-api-key",
        baseUrl: "https://dashscope-intl.aliyuncs.com/apps/anthropic",
        countTokens: opts.alibabaCountTokens ?? false,
        modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
      },
    },
    ...(opts.virtualModels ? { virtualModels: opts.virtualModels } : {}),
    logging: { enabled: false, dir: "./logs", systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: true },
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

function postMessages(body: unknown, key: string = KEY, extraHeaders = {}): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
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

function messageOk() {
  return {
    text: readFixtureText("anthropic-text.json"),
    headers: { "content-type": "application/json" },
  };
}

/** Count response in the captured anthropic-count.json shape with a chosen N. */
function countOk(inputTokens: number) {
  return {
    json: { input_tokens: inputTokens },
    headers: { "content-type": "application/json" },
  };
}

const UNAUTHORIZED = {
  status: 401,
  text: readFixtureText("zai-error-401.json"),
  headers: { "content-type": "application/json" },
};

function okResponse(): Response {
  return new Response(readFixtureText("anthropic-text.json"), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function engineRun(opts: {
  config?: ProxyConfig;
  model?: string;
  estimatedInputTokens?: number;
  exactCount?: ExactCountOptions | undefined;
  exec?: (ctx: { target: RouteTarget; entry?: unknown }) => Promise<Response> | Response;
  callerKey?: InboundKeyEntry;
}) {
  return executeWithFailover({
    config: opts.config ?? makeConfig(),
    catalog: new Catalog([]),
    tokenProvider: null,
    canonicalId: parseCanonicalId(opts.model ?? MODEL),
    exec: async (ctx) => (opts.exec ? opts.exec(ctx) : okResponse()),
    ...(opts.estimatedInputTokens !== undefined
      ? { estimatedInputTokens: opts.estimatedInputTokens }
      : {}),
    ...(opts.exactCount !== undefined ? { exactCount: opts.exactCount } : {}),
    ...(opts.callerKey !== undefined ? { callerKey: opts.callerKey } : {}),
  });
}

/* ==================================================================== *
 * canCountTokens / countTokensForTarget
 * ==================================================================== */

function routeTarget(overrides: Partial<RouteTarget> = {}): RouteTarget {
  const base = "https://example.test/v1/messages";
  return {
    provider: "deepseek",
    backend: "anthropic",
    translationPath: "passthrough",
    awsRegion: "",
    origin: "https://example.test",
    path: base,
    streamPath: base,
    countTokensPath: `${base}/count_tokens`,
    invocationId: "deepseek-flash",
    isAnthropic: true,
    credentialScope: "deepseek",
    ...overrides,
  };
}

describe("canCountTokens", () => {
  test("true only for passthrough targets with a countTokensPath", () => {
    expect(canCountTokens(routeTarget())).toBe(true);
    expect(canCountTokens(routeTarget({ countTokensPath: undefined }))).toBe(false);
    expect(canCountTokens(routeTarget({ translationPath: "converse" }))).toBe(false);
    expect(canCountTokens(routeTarget({ translationPath: "mantle" }))).toBe(false);
  });
});

describe("countTokensForTarget", () => {
  test("performs the provider count call and returns the exact input_tokens", async () => {
    const mock = installFetchMock({
      text: readFixtureText("anthropic-count.json"),
      headers: { "content-type": "application/json" },
    });
    try {
      const n = await countTokensForTarget(
        routeTarget(),
        { model: "ignored", messages: [{ role: "user", content: "count me" }] },
        "tok",
        "bearer",
        {
          get: (n2: string) => (n2 === "anthropic-version" ? "2024-01-01" : null),
        },
      );
      expect(n).toBe(19);
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.url).toBe("https://example.test/v1/messages/count_tokens");
      expect(mock.requests[0]?.headers.authorization).toBe("Bearer tok");
      expect(mock.requests[0]?.headers["anthropic-version"]).toBe("2024-01-01");
      const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect(sent.model).toBe("deepseek-flash");
    } finally {
      mock.restore();
    }
  });

  test("rejects a target without a count_tokens surface (no fetch)", async () => {
    const mock = installFetchMock({ text: "{}" });
    try {
      await expect(
        countTokensForTarget(
          routeTarget({ countTokensPath: undefined }),
          { messages: [] },
          "tok",
          "x-api-key",
          HDR,
        ),
      ).rejects.toBeInstanceOf(BadRequestError);
      await expect(
        countTokensForTarget(
          routeTarget({ translationPath: "mantle" }),
          { messages: [] },
          "tok",
          "x-api-key",
          HDR,
        ),
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });

  test("malformed upstream count responses surface a 502 UpstreamError", async () => {
    for (const payload of [{ foo: 1 }, { input_tokens: "19" }, { input_tokens: 1.5 }]) {
      const mock = installFetchMock({ json: payload });
      try {
        await expect(
          countTokensForTarget(routeTarget(), { messages: [] }, "tok", "x-api-key", HDR),
        ).rejects.toMatchObject({ status: 502 });
      } finally {
        mock.restore();
      }
    }
  });

  test("upstream error status propagates as an UpstreamError", async () => {
    const mock = installFetchMock({
      status: 400,
      json: { type: "error", error: { type: "invalid_request_error", message: "bad" } },
    });
    try {
      const err = await countTokensForTarget(
        routeTarget(),
        { messages: [] },
        "tok",
        "x-api-key",
        HDR,
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UpstreamError);
      expect((err as UpstreamError).status).toBe(400);
    } finally {
      mock.restore();
    }
  });
});

/* ==================================================================== *
 * exactCountThreshold / executeWithFailover exact-count behavior
 * ==================================================================== */

describe("exactCountThreshold", () => {
  test("is ceil(0.9 * limit) computed without float-boundary drift", () => {
    expect(exactCountThreshold(100)).toBe(90);
    expect(exactCountThreshold(1000)).toBe(900);
    expect(exactCountThreshold(1001)).toBe(901);
    expect(exactCountThreshold(1)).toBe(1);
  });
});

describe("executeWithFailover — exact count near limit (R12)", () => {
  test("far from every limit: no count call, estimate threaded to outcome", async () => {
    const config = makeConfig({ deepseekWindow: 1000 });
    let countCalls = 0;
    let execCalls = 0;
    const outcome = await engineRun({
      config,
      estimatedInputTokens: 100,
      exactCount: {
        count: async () => {
          countCalls++;
          return 50;
        },
      },
      exec: () => {
        execCalls++;
        return okResponse();
      },
    });
    expect(countCalls).toBe(0);
    expect(execCalls).toBe(1);
    expect(outcome.estimatedInputTokens).toBe(100);
    expect(outcome.exactInputTokens).toBeUndefined();
  });

  test("estimate at exactly ceil(0.9 * keyLimit) triggers; one below does not", async () => {
    let countCalls = 0;
    const exactCount: ExactCountOptions = {
      keyLimit: 1001, // threshold = ceil(900.9) = 901
      keyLabel: "worker",
      count: async () => {
        countCalls++;
        return 950;
      },
    };
    // Below the threshold (900): no count.
    const below = await engineRun({
      estimatedInputTokens: 900,
      exactCount,
      exec: () => okResponse(),
    });
    expect(countCalls).toBe(0);
    expect(below.exactInputTokens).toBeUndefined();
    expect(below.estimatedInputTokens).toBe(900);
    // At the threshold (901): count runs once and is recorded.
    const at = await engineRun({
      estimatedInputTokens: 901,
      exactCount,
      exec: () => okResponse(),
    });
    expect(countCalls).toBe(1);
    expect(at.exactInputTokens).toBe(950);
  });

  test("exact count equal to the key limit is allowed and the message runs", async () => {
    let execCalls = 0;
    const outcome = await engineRun({
      config: makeConfig(),
      estimatedInputTokens: 950,
      exactCount: {
        keyLimit: 1000,
        keyLabel: "worker",
        count: async () => 1000,
      },
      exec: () => {
        execCalls++;
        return okResponse();
      },
    });
    expect(execCalls).toBe(1);
    expect(outcome.exactInputTokens).toBe(1000);
  });

  test("exact count above the key limit throws 413 before any message call", async () => {
    let countCalls = 0;
    let execCalls = 0;
    const err = await engineRun({
      config: makeConfig(),
      estimatedInputTokens: 950,
      exactCount: {
        keyLimit: 1000,
        keyLabel: "compliance",
        count: async () => {
          countCalls++;
          return 1001;
        },
      },
      exec: () => {
        execCalls++;
        return okResponse();
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeError);
    expect((err as PayloadTooLargeError).status).toBe(413);
    expect((err as PayloadTooLargeError).message).toContain("compliance");
    expect((err as PayloadTooLargeError).message).toContain("1001");
    expect((err as PayloadTooLargeError).message).toContain("1000");
    expect(countCalls).toBe(1);
    expect(execCalls).toBe(0);
  });

  test("exact count above the provider window skips the candidate; next candidate serves", async () => {
    const config = makeConfig({
      deepseekWindow: 1000,
      deepseekPool: [
        { credential: "primary-key", label: "primary" },
        { credential: "secondary-key", label: "secondary" },
      ],
      virtualModels: { "exact-tier": [MODEL, MODEL2] },
    });
    const counted: string[] = [];
    const executed: string[] = [];
    const outcome = await engineRun({
      config,
      model: TIER,
      estimatedInputTokens: 950,
      exactCount: {
        count: async ({ target }) => {
          counted.push(target.provider);
          return 1001;
        },
      },
      exec: ({ target }) => {
        executed.push(target.provider);
        return okResponse();
      },
    });
    // Counted once for the deepseek candidate (both pool keys share the result),
    // then skipped; only the alibaba candidate's message call executed.
    expect(counted).toEqual(["deepseek"]);
    expect(executed).toEqual(["alibaba"]);
    expect(outcome.target.provider).toBe("alibaba");
    expect(outcome.estimatedInputTokens).toBe(950);
    expect(outcome.exactInputTokens).toBeUndefined();
  });

  test("all candidates exceeding the exact window answer 413 naming count and candidates", async () => {
    const config = makeConfig({ deepseekWindow: 1000 });
    let execCalls = 0;
    const err = await engineRun({
      config,
      estimatedInputTokens: 950,
      exactCount: {
        count: async () => 1001,
      },
      exec: () => {
        execCalls++;
        return okResponse();
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeError);
    expect((err as PayloadTooLargeError).status).toBe(413);
    expect((err as PayloadTooLargeError).message).toContain("1001");
    expect((err as PayloadTooLargeError).message).toContain(MODEL);
    expect(execCalls).toBe(0);
  });

  test("count failure falls back to the estimate and the message runs", async () => {
    let countCalls = 0;
    let execCalls = 0;
    const outcome = await engineRun({
      config: makeConfig({ deepseekWindow: 1000 }),
      estimatedInputTokens: 950,
      exactCount: {
        count: async () => {
          countCalls++;
          throw new Error("count backend down");
        },
      },
      exec: () => {
        execCalls++;
        return okResponse();
      },
    });
    expect(countCalls).toBe(1);
    expect(execCalls).toBe(1);
    expect(outcome.estimatedInputTokens).toBe(950);
    expect(outcome.exactInputTokens).toBeUndefined();
  });

  test("a failed count is cached per candidate across pool keys", async () => {
    const config = makeConfig({
      deepseekPool: [
        { credential: "primary-key", label: "primary" },
        { credential: "secondary-key", label: "secondary" },
      ],
    });
    let countCalls = 0;
    const executions: string[] = [];
    const outcome = await engineRun({
      config,
      estimatedInputTokens: 950,
      exactCount: {
        keyLimit: 1000,
        keyLabel: "worker",
        count: async () => {
          countCalls++;
          throw new Error("count backend down");
        },
      },
      exec: ({ entry }) => {
        const label = (entry as { label?: string } | undefined)?.label ?? "?";
        executions.push(label);
        if (executions.length === 1) {
          throw new UpstreamError(429, "Upstream 429");
        }
        return okResponse();
      },
    });
    expect(countCalls).toBe(1);
    expect(executions).toEqual(["primary", "secondary"]);
    expect(outcome.attempts).toBe(2);
    expect(outcome.exactInputTokens).toBeUndefined();
  });

  test("a successful exact count is cached per candidate across pool keys", async () => {
    const config = makeConfig({
      deepseekPool: [
        { credential: "primary-key", label: "primary" },
        { credential: "secondary-key", label: "secondary" },
      ],
    });
    let countCalls = 0;
    const executions: string[] = [];
    const outcome = await engineRun({
      config,
      estimatedInputTokens: 950,
      exactCount: {
        keyLimit: 1000,
        keyLabel: "worker",
        count: async () => {
          countCalls++;
          return 950;
        },
      },
      exec: ({ entry }) => {
        const label = (entry as { label?: string } | undefined)?.label ?? "?";
        executions.push(label);
        if (executions.length === 1) {
          throw new UpstreamError(429, "Upstream 429");
        }
        return okResponse();
      },
    });
    expect(countCalls).toBe(1);
    expect(executions).toEqual(["primary", "secondary"]);
    expect(outcome.attempts).toBe(2);
    expect(outcome.exactInputTokens).toBe(950);
  });

  test("client abort during the count call rethrows without running the message", async () => {
    let execCalls = 0;
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    const err = await engineRun({
      estimatedInputTokens: 950,
      exactCount: {
        keyLimit: 1000,
        keyLabel: "worker",
        count: async () => {
          throw abortErr;
        },
      },
      exec: () => {
        execCalls++;
        return okResponse();
      },
    }).catch((e: unknown) => e);
    expect(err).toBe(abortErr);
    expect(execCalls).toBe(0);
  });

  test("exactCount.estimate overrides estimatedInputTokens for the trigger", async () => {
    let countCalls = 0;
    const outcome = await engineRun({
      config: makeConfig({ deepseekWindow: 1000 }),
      estimatedInputTokens: 10,
      exactCount: {
        estimate: 950,
        count: async () => {
          countCalls++;
          return 960;
        },
      },
      exec: () => okResponse(),
    });
    expect(countCalls).toBe(1);
    expect(outcome.estimatedInputTokens).toBe(10);
    expect(outcome.exactInputTokens).toBe(960);
  });

  test("exactCount without any estimate never triggers a count", async () => {
    let countCalls = 0;
    let execCalls = 0;
    const outcome = await engineRun({
      config: makeConfig({ deepseekWindow: 1000 }),
      exactCount: {
        keyLimit: 1000,
        keyLabel: "worker",
        count: async () => {
          countCalls++;
          return 500;
        },
      },
      exec: () => {
        execCalls++;
        return okResponse();
      },
    });
    expect(countCalls).toBe(0);
    expect(execCalls).toBe(1);
    expect(outcome.estimatedInputTokens).toBeUndefined();
    expect(outcome.exactInputTokens).toBeUndefined();
  });

  test("a target without countTokens never invokes exact count", async () => {
    let countCalls = 0;
    let execCalls = 0;
    const config = makeConfig({ deepseekWindow: 1000, deepseekCountTokens: false });
    const outcome = await engineRun({
      config,
      estimatedInputTokens: 950,
      exactCount: {
        keyLimit: 1000,
        keyLabel: "worker",
        count: async () => {
          countCalls++;
          return 1001;
        },
      },
      exec: () => {
        execCalls++;
        return okResponse();
      },
    });
    expect(countCalls).toBe(0);
    expect(execCalls).toBe(1);
    expect(outcome.exactInputTokens).toBeUndefined();
  });

  test("callerKey is threaded through the engine context (label available)", async () => {
    const callerKey: InboundKeyEntry = {
      label: "worker",
      secret: { kind: "literal", value: KEY },
      contextWindowTokens: 1000,
    };
    let seenLabel: string | undefined;
    const outcome = await engineRun({
      estimatedInputTokens: 100,
      callerKey,
      exec: (ctx) => {
        seenLabel = (ctx as { callerKey?: InboundKeyEntry }).callerKey?.label;
        return okResponse();
      },
    });
    expect(seenLabel).toBe("worker");
    expect(outcome.estimatedInputTokens).toBe(100);
  });
});

/* ==================================================================== *
 * End-to-end dispatch (createDualHandler + fetch mock)
 * ==================================================================== */

describe("POST /v1/messages — exact count near limit (R12)", () => {
  test("far below 90% of every limit: zero count_tokens calls", async () => {
    const body = baseBody();
    const estimate = rawEstimate(body);
    const handler = handlerFor(makeConfig({ deepseekWindow: estimate * 3 }));
    const mock = installFetchMock(messageOk());
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    } finally {
      mock.restore();
    }
  });

  test("near key limit: exact above keyLimit → 413 before the message call", async () => {
    const body = baseBody();
    const limit = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({ keys: [{ label: "compliance", key: KEY, contextWindowTokens: limit }] }),
    );
    const mock = installFetchMock([countOk(limit + 1), messageOk()]);
    try {
      const res = await handler(postMessages(body, KEY, { "anthropic-version": "2024-01-01" }));
      expect(res.status).toBe(413);
      const json = (await res.json()) as { error: { type: string; message: string } };
      expect(json.error.type).toBe("request_too_large");
      expect(json.error.message).toContain("compliance");
      expect(json.error.message).toContain(String(limit + 1));
      expect(json.error.message).toContain(String(limit));
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.url).toBe(
        "https://api.deepseek.com/anthropic/v1/messages/count_tokens",
      );
      expect(mock.requests[0]?.headers["anthropic-version"]).toBe("2024-01-01");
      expect(mock.requests[0]?.headers["x-api-key"]).toBe("deepseek-key");
    } finally {
      mock.restore();
    }
  });

  test("near key limit: exact fits → count called once, then the message call", async () => {
    const body = baseBody();
    const limit = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({ keys: [{ label: "worker", key: KEY, contextWindowTokens: limit }] }),
    );
    const mock = installFetchMock([countOk(limit), messageOk()]);
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(2);
      expect(mock.requests[0]?.url).toBe(
        "https://api.deepseek.com/anthropic/v1/messages/count_tokens",
      );
      expect(mock.requests[1]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
      const counted = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect(counted.model).toBe("deepseek-flash");
    } finally {
      mock.restore();
    }
  });

  test("just below the 90% threshold does not invoke count_tokens", async () => {
    const body = baseBody();
    const estimate = rawEstimate(body);
    // Smallest limit whose ceil(0.9 * limit) is above the estimate.
    let limit = Math.ceil(estimate / 0.9) + 1;
    while (exactCountThreshold(limit) <= estimate) limit++;
    expect(exactCountThreshold(limit)).toBeGreaterThan(estimate);
    expect(estimate).toBeLessThanOrEqual(limit);
    const handler = handlerFor(
      makeConfig({ keys: [{ label: "worker", key: KEY, contextWindowTokens: limit }] }),
    );
    const mock = installFetchMock(messageOk());
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    } finally {
      mock.restore();
    }
  });

  test("near provider window: exact exceeds window → candidate skipped, next serves", async () => {
    const body = baseBody({ model: TIER });
    const estimate = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({
        deepseekWindow: estimate,
        virtualModels: { "exact-tier": [MODEL, MODEL2] },
      }),
    );
    const mock = installFetchMock([countOk(estimate + 1), messageOk()]);
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(2);
      expect(mock.requests[0]?.url).toBe(
        "https://api.deepseek.com/anthropic/v1/messages/count_tokens",
      );
      expect(mock.requests[1]?.url).toBe(
        "https://dashscope-intl.aliyuncs.com/apps/anthropic/v1/messages",
      );
    } finally {
      mock.restore();
    }
  });

  test("near provider window: every candidate exceeds → 413 naming exact count and candidate", async () => {
    const body = baseBody();
    const estimate = rawEstimate(body);
    const handler = handlerFor(makeConfig({ deepseekWindow: estimate }));
    const mock = installFetchMock([countOk(estimate + 1), messageOk()]);
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(413);
      const json = (await res.json()) as { error: { type: string; message: string } };
      expect(json.error.type).toBe("request_too_large");
      expect(json.error.message).toContain(String(estimate + 1));
      expect(json.error.message).toContain(MODEL);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test("provider without countTokens: never called even near its window", async () => {
    const body = baseBody();
    const estimate = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({ deepseekWindow: estimate, deepseekCountTokens: false }),
    );
    const mock = installFetchMock(messageOk());
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    } finally {
      mock.restore();
    }
  });

  test("count_tokens 500 → warn + fall back to estimate + message runs", async () => {
    const body = baseBody();
    const limit = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({ keys: [{ label: "worker", key: KEY, contextWindowTokens: limit }] }),
    );
    const serverError = { status: 500, json: { error: "boom" } };
    // postJson retries transient statuses twice (3 count attempts) then throws.
    const mock = installFetchMock([serverError, serverError, serverError, messageOk()]);
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(4);
      expect(mock.requests[0]?.url).toContain("/count_tokens");
      expect(mock.requests[3]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    } finally {
      mock.restore();
    }
  });

  test("count_tokens transport failure → falls back to estimate + message runs", async () => {
    const body = baseBody();
    const limit = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({ keys: [{ label: "worker", key: KEY, contextWindowTokens: limit }] }),
    );
    const failure = { error: "connect refused" };
    const mock = installFetchMock([failure, failure, failure, messageOk()]);
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(4);
      expect(mock.requests[3]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    } finally {
      mock.restore();
    }
  });

  test("count_tokens 401 does not block: the message attempt runs and succeeds", async () => {
    const body = baseBody();
    const limit = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({ keys: [{ label: "worker", key: KEY, contextWindowTokens: limit }] }),
    );
    const mock = installFetchMock([UNAUTHORIZED, messageOk()]);
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(2);
      expect(mock.requests[0]?.url).toContain("/count_tokens");
      expect(mock.requests[1]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    } finally {
      mock.restore();
    }
  });

  test("count_tokens auth error surfaces through the normal message attempt and failover", async () => {
    const body = baseBody();
    const limit = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({
        keys: [{ label: "worker", key: KEY, contextWindowTokens: limit }],
        deepseekPool: [
          { credential: "primary-key", label: "primary" },
          { credential: "secondary-key", label: "secondary" },
        ],
      }),
    );
    const mock = installFetchMock([UNAUTHORIZED, UNAUTHORIZED, messageOk()]);
    try {
      const res = await handler(postMessages(body));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(3);
      expect(mock.requests[0]?.url).toContain("/count_tokens");
      expect(mock.requests[0]?.headers["x-api-key"]).toBe("primary-key");
      expect(mock.requests[1]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
      expect(mock.requests[1]?.headers["x-api-key"]).toBe("primary-key");
      // Count is cached per candidate: the failover attempt on key 2 skips it.
      expect(mock.requests[2]?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
      expect(mock.requests[2]?.headers["x-api-key"]).toBe("secondary-key");
    } finally {
      mock.restore();
    }
  });

  test("the count_tokens endpoint itself never opts into exact counting", async () => {
    const body = {
      model: MODEL,
      messages: [{ role: "user", content: "hi" }],
    };
    const estimate = rawEstimate(body);
    const handler = handlerFor(
      makeConfig({ keys: [{ label: "worker", key: KEY, contextWindowTokens: estimate }] }),
    );
    const mock = installFetchMock({
      text: readFixtureText("anthropic-count.json"),
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await handler(
        new Request("http://localhost/v1/messages/count_tokens", {
          method: "POST",
          headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as { input_tokens: number };
      expect(json.input_tokens).toBe(19);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });
});
