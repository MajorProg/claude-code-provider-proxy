/**
 * Error contract (R14–R16) — HERMETIC.
 *
 * Only the outbound HTTP boundary is mocked (captured provider error fixtures
 * and minimal status-only objects per AGENTS.md rule 1, plus fetch stubs that
 * reject at the network edge). All routing, failover, dispatch, error rendering
 * and cooldown code under test is the real implementation.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import {
  ProviderCooldownError,
  UpstreamError,
  UpstreamTimeoutError,
  UpstreamUnreachableError,
} from "../src/errors.ts";
import { CredentialCooldownStore, contextTooLongMessage } from "../src/failover.ts";
import {
  classifyTransportFailure,
  postJson,
  UPSTREAM_HEADER_TIMEOUT_MESSAGE,
  UpstreamRequestError,
} from "../src/http/upstream.ts";
import { LogStore } from "../src/logging/log-store.ts";
import type { UpstreamErrorRecord } from "../src/logging/upstream-errors.ts";
import { Catalog } from "../src/model/catalog.ts";
import { errorResponse, mapErrorClass, type Runtime } from "../src/server.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";
import { createDualHandler } from "./helpers/surface.ts";

const KEY = "ccpp-error-contract-key";
const KEY_ADMIN = "ccpp-error-contract-admin";
const DEEPSEEK_MODEL = "deepseek.anthropic.global.deepseek-flash";
const ZAI_MODEL = "zai.anthropic.global.glm-5.3";
const TIER = "virtual.anthropic.global.error-tier";

interface ConfigOpts {
  zaiPool?: unknown[];
  deepseekPool?: unknown[];
  virtualModels?: Record<string, string[]>;
  logging?: Record<string, unknown>;
}

function makeConfig(opts: ConfigOpts = {}): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [KEY] },
    admin: { port: 8788, keys: [{ label: "admin", key: KEY_ADMIN }] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      zai: {
        type: "anthropic",
        credentials: opts.zaiPool ?? [{ credential: "zai-key", label: "primary" }],
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/anthropic",
        countTokens: true,
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
      },
      deepseek: {
        type: "anthropic",
        credentials: opts.deepseekPool ?? [{ credential: "deepseek-key", label: "primary" }],
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        countTokens: true,
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    },
    ...(opts.virtualModels ? { virtualModels: opts.virtualModels } : {}),
    logging: opts.logging ?? {
      enabled: false,
      dir: "./logs",
      systemDir: "system",
      sessionDir: "sessions",
    },
    chatPage: { enabled: true },
  });
}

const TIER_CONFIG: ConfigOpts = {
  virtualModels: { "error-tier": [ZAI_MODEL, DEEPSEEK_MODEL] },
};

function makeHandler(
  config: ProxyConfig = makeConfig(),
  cooldownStore: CredentialCooldownStore = new CredentialCooldownStore(),
  logStore: unknown = { isEnabled: () => false, captureActive: () => false },
) {
  const catalog = new Catalog([]);
  const runtime = {
    config,
    tokenProvider: null,
    catalogManager: { current: () => catalog, stop: () => {} },
    logStore,
    cooldownStore,
  };
  return createDualHandler(() => runtime as unknown as Runtime);
}

function postMessages(body: unknown): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function postCountTokens(body: unknown): Request {
  return new Request("http://localhost/v1/messages/count_tokens", {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function messageBody(model: string): Record<string, unknown> {
  return {
    model,
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
  };
}

interface ErrorBody {
  type?: string;
  error?: { type?: string; message?: string };
}

async function errorBody(res: Response): Promise<ErrorBody> {
  return (await res.json()) as ErrorBody;
}

/** Raw upstream error body text that must never be echoed to the client. */
const RAW_SENTINEL = "RAW-UPSTREAM-SENTINEL-SHOULD-NEVER-LEAVE-THE-PROXY";

/* ==================================================================== *
 * Typed transport errors + classifier
 * ==================================================================== */

describe("UpstreamTimeoutError / UpstreamUnreachableError", () => {
  test("UpstreamTimeoutError renders 504 api_error with the exact message", () => {
    const cause = new Error("root");
    const err = new UpstreamTimeoutError({ cause });
    expect(err.status).toBe(504);
    expect(err.type).toBe("api_error");
    expect(err.message).toBe("Upstream timeout (upstream_timeout)");
    expect(err.cause).toBe(cause);
    expect(err.toAnthropicBody()).toEqual({
      type: "error",
      error: { type: "api_error", message: "Upstream timeout (upstream_timeout)" },
    });
    expect(mapErrorClass(err)).toBe("network");
  });

  test("UpstreamUnreachableError renders 502 api_error with the exact message", () => {
    const err = new UpstreamUnreachableError();
    expect(err.status).toBe(502);
    expect(err.type).toBe("api_error");
    expect(err.message).toBe("Upstream unreachable (upstream_unreachable)");
    expect(err.cause).toBeUndefined();
    expect(err.toAnthropicBody()).toEqual({
      type: "error",
      error: { type: "api_error", message: "Upstream unreachable (upstream_unreachable)" },
    });
    expect(mapErrorClass(err)).toBe("network");
  });
});

describe("classifyTransportFailure", () => {
  test("header-timeout message anywhere in the cause chain → timeout", () => {
    const root = new Error(UPSTREAM_HEADER_TIMEOUT_MESSAGE);
    const wrapped = new Error("outer", { cause: new Error("mid", { cause: root }) });
    expect(classifyTransportFailure(wrapped)).toBe("timeout");
    expect(
      classifyTransportFailure(new UpstreamRequestError("https://x", 1, { cause: root })),
    ).toBe("timeout");
  });

  test("a cause named TimeoutError → timeout", () => {
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    expect(classifyTransportFailure(new Error("wrap", { cause: timeout }))).toBe("timeout");
    expect(classifyTransportFailure(timeout)).toBe("timeout");
  });

  test("a timeout Error under an AbortError-shaped wrapper → timeout", () => {
    const abort = new DOMException("aborted", "AbortError");
    (abort as { cause?: unknown }).cause = new Error(UPSTREAM_HEADER_TIMEOUT_MESSAGE);
    expect(classifyTransportFailure(abort)).toBe("timeout");
  });

  test("DNS/connect/TLS/refused errors → unreachable", () => {
    expect(classifyTransportFailure(new TypeError("fetch failed"))).toBe("unreachable");
    expect(
      classifyTransportFailure(
        new UpstreamRequestError("https://x", 2, {
          cause: new Error("connect ECONNREFUSED 127.0.0.1:443"),
        }),
      ),
    ).toBe("unreachable");
    expect(
      classifyTransportFailure(new Error("TLS handshake", { cause: new Error("self signed") })),
    ).toBe("unreachable");
    expect(classifyTransportFailure(new Error("getaddrinfo ENOTFOUND host"))).toBe("unreachable");
  });

  test("non-object / primitive / cyclic causes terminate as unreachable", () => {
    expect(classifyTransportFailure("boom")).toBe("unreachable");
    expect(classifyTransportFailure(undefined)).toBe("unreachable");
    expect(classifyTransportFailure({ cause: "string cause" })).toBe("unreachable");
    const a = new Error("a") as Error & { cause?: unknown };
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(classifyTransportFailure(a)).toBe("unreachable");
  });
});

/* ==================================================================== *
 * R14 — non-2xx upstream statuses preserved verbatim
 * ==================================================================== */

describe("R14: upstream statuses preserved verbatim", () => {
  for (const status of [402, 403, 404, 422, 429, 500, 502, 503, 504]) {
    test(`${status} → HTTP ${status} with "Upstream ${status}" (status-only object)`, async () => {
      const mock = installFetchMock({ status });
      try {
        const res = await makeHandler()(postMessages(messageBody(DEEPSEEK_MODEL)));
        expect(res.status).toBe(status);
        expect(await errorBody(res)).toEqual({
          type: "error",
          error: { type: "api_error", message: `Upstream ${status}` },
        });
        expect(mock.requests).toHaveLength(1);
      } finally {
        mock.restore();
      }
    });
  }

  test("captured z.ai 401 fixture → HTTP 401 'Upstream 401', raw body never echoed", async () => {
    const fixture = readFixtureText("zai-error-401.json");
    const mock = installFetchMock({
      status: 401,
      text: fixture,
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await makeHandler()(postMessages(messageBody(ZAI_MODEL)));
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        type: "error",
        error: { type: "api_error", message: "Upstream 401" },
      });
      expect(text).not.toContain("token expired or incorrect");
      expect(text).not.toContain(fixture.trim());
    } finally {
      mock.restore();
    }
  });

  test("captured non-context 400 fixture → HTTP 400 'Upstream 400', raw body never echoed", async () => {
    const fixture = readFixtureText("zai-error-400-unknown-model.json");
    const mock = installFetchMock({
      status: 400,
      text: fixture,
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await makeHandler()(postMessages(messageBody(ZAI_MODEL)));
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        type: "error",
        error: { type: "api_error", message: "Upstream 400" },
      });
      expect(text).not.toContain("Unknown Model");
      expect(text).not.toContain(fixture.trim());
    } finally {
      mock.restore();
    }
  });

  test("captured meta non-context 400 fixture → HTTP 400 'Upstream 400'", async () => {
    const fixture = readFixtureText("meta-error-effort-400.json");
    const mock = installFetchMock({
      status: 400,
      text: fixture,
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await makeHandler()(postMessages(messageBody(DEEPSEEK_MODEL)));
      expect(res.status).toBe(400);
      expect(await errorBody(res)).toEqual({
        type: "error",
        error: { type: "api_error", message: "Upstream 400" },
      });
    } finally {
      mock.restore();
    }
  });

  test("raw upstream body never appears in the client body (402 sentinel)", async () => {
    const mock = installFetchMock({
      status: 402,
      text: `{"error":{"message":"${RAW_SENTINEL}"}}`,
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await makeHandler()(postMessages(messageBody(DEEPSEEK_MODEL)));
      expect(res.status).toBe(402);
      const text = await res.text();
      expect(text).not.toContain(RAW_SENTINEL);
      expect(JSON.parse(text)).toEqual({
        type: "error",
        error: { type: "api_error", message: "Upstream 402" },
      });
    } finally {
      mock.restore();
    }
  });
});

/* ==================================================================== *
 * R14 — final context-too-long → 413 request_too_large
 * ==================================================================== */

describe("R14: context-too-long final error → 413 request_too_large", () => {
  // Documented z.ai 1261 wording from AGENTS.md verified-provider-facts (not
  // triggerable on demand without an oversized billed request) — classifier
  // input, not a captured fixture.
  const ZAI_1261 = {
    status: 400,
    json: {
      type: "error",
      error: {
        type: "invalid_request_error",
        code: "1261",
        message: "[1261][Prompt too long][x]",
      },
    },
  };
  // Documented Alibaba/Qwen wording, SSE-shaped non-JSON body (as in
  // tests/failover.test.ts) — not triggerable on demand.
  const ALIBABA_CONTEXT_BODY =
    'event:error\ndata:{"code":"InvalidParameter","message":"Range of input length should be [1, 204800]"}\n\n';

  test("single candidate context-too-long 400 → 413 preserving upstream wording", async () => {
    const mock = installFetchMock(ZAI_1261);
    try {
      const res = await makeHandler()(postMessages(messageBody(ZAI_MODEL)));
      expect(res.status).toBe(413);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        type: "error",
        error: {
          type: "request_too_large",
          message: expect.stringContaining("[1261][Prompt too long]"),
        },
      });
      expect(text).not.toContain('"code":"1261"');
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test("non-JSON context wording is preserved in the 413 message", async () => {
    const mock = installFetchMock({ status: 400, text: ALIBABA_CONTEXT_BODY });
    try {
      const res = await makeHandler()(postMessages(messageBody(DEEPSEEK_MODEL)));
      expect(res.status).toBe(413);
      const body = await errorBody(res);
      expect(body.error?.type).toBe("request_too_large");
      expect(body.error?.message).toContain("Range of input length");
    } finally {
      mock.restore();
    }
  });

  test("context-too-long on the first tier candidate still fails over to the next", async () => {
    const ok = {
      status: 200,
      text: readFixtureText("anthropic-text.json"),
      headers: { "content-type": "application/json" },
    };
    const mock = installFetchMock([ZAI_1261, ok]);
    try {
      const res = await makeHandler(makeConfig(TIER_CONFIG))(postMessages(messageBody(TIER)));
      expect(res.status).toBe(200);
      expect(mock.requests.map((r) => r.url)).toEqual([
        "https://api.z.ai/api/anthropic/v1/messages",
        "https://api.deepseek.com/anthropic/v1/messages",
      ]);
    } finally {
      mock.restore();
    }
  });

  test("context-too-long after failover exhaustion across a tier → 413", async () => {
    const mock = installFetchMock([ZAI_1261, ZAI_1261]);
    try {
      const res = await makeHandler(makeConfig(TIER_CONFIG))(postMessages(messageBody(TIER)));
      expect(res.status).toBe(413);
      const body = await errorBody(res);
      expect(body.error?.type).toBe("request_too_large");
      expect(body.error?.message).toContain("[1261][Prompt too long]");
      expect(mock.requests).toHaveLength(2);
    } finally {
      mock.restore();
    }
  });

  test("contextTooLongMessage extracts JSON error.message, top-level message, or bounded text", () => {
    const withNested = new UpstreamError(400, "Upstream 400", {
      upstreamBody: JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "[1261][Prompt too long][x]" },
      }),
    });
    expect(contextTooLongMessage(withNested)).toBe(
      "Request exceeds the model's context window (Upstream 400): [1261][Prompt too long][x]",
    );

    const topLevel = new UpstreamError(400, "Upstream 400", {
      upstreamBody: JSON.stringify({ message: "prompt is too long" }),
    });
    expect(contextTooLongMessage(topLevel)).toContain("prompt is too long");

    const noWording = new UpstreamError(400, "Upstream 400", {
      upstreamBody: JSON.stringify({ error: { code: "1261" } }),
    });
    expect(contextTooLongMessage(noWording)).toBe(
      "Request exceeds the model's context window (Upstream 400)",
    );

    const errorStringTopMessage = new UpstreamError(400, "Upstream 400", {
      upstreamBody: JSON.stringify({ error: "bad", message: "prompt too long" }),
    });
    expect(contextTooLongMessage(errorStringTopMessage)).toContain("prompt too long");

    const nonJson = new UpstreamError(400, "Upstream 400", {
      upstreamBody: "  prompt is too long  ",
    });
    expect(contextTooLongMessage(nonJson)).toBe(
      "Request exceeds the model's context window (Upstream 400): prompt is too long",
    );

    const missing = new UpstreamError(400, "Upstream 400");
    expect(contextTooLongMessage(missing)).toBe(
      "Request exceeds the model's context window (Upstream 400)",
    );
    const blank = new UpstreamError(400, "Upstream 400", { upstreamBody: "   \n" });
    expect(contextTooLongMessage(blank)).toBe(
      "Request exceeds the model's context window (Upstream 400)",
    );

    const long = new UpstreamError(400, "Upstream 400", { upstreamBody: "x".repeat(600) });
    const longMessage = contextTooLongMessage(long);
    expect(longMessage.endsWith("…")).toBe(true);
    expect(longMessage).toContain("x".repeat(500));
    expect(longMessage).not.toContain("x".repeat(501));
  });

  test("SSE-shaped bodies extract the data: JSON message instead of echoing the envelope", () => {
    const simpleSse = new UpstreamError(400, "Upstream 400", {
      upstreamBody: 'event:error\ndata:{"error":{"message":"prompt is too long"}}\n\n',
    });
    expect(contextTooLongMessage(simpleSse)).toBe(
      "Request exceeds the model's context window (Upstream 400): prompt is too long",
    );

    const wrappedSse = new UpstreamError(400, "Upstream 400", {
      upstreamBody:
        'event:error\ndata:{"request_id":"x","code":"InvalidParameter","message":"data: {\\"error\\":{\\"code\\":\\"invalid_parameter_error\\",\\"message\\":\\"Range of input length should be [1, 204800]\\"}}"}\n\n',
    });
    expect(contextTooLongMessage(wrappedSse)).toBe(
      "Request exceeds the model's context window (Upstream 400): Range of input length should be [1, 204800]",
    );

    const nestedNoMessage = new UpstreamError(400, "Upstream 400", {
      upstreamBody: 'data:{"message":"data: {}"}',
    });
    expect(contextTooLongMessage(nestedNoMessage)).toContain("data:");

    const malformedThenValid = new UpstreamError(400, "Upstream 400", {
      upstreamBody: 'data: {oops\ndata: {"message":"prompt too long"}',
    });
    expect(contextTooLongMessage(malformedThenValid)).toBe(
      "Request exceeds the model's context window (Upstream 400): prompt too long",
    );

    const primitiveThenValid = new UpstreamError(400, "Upstream 400", {
      upstreamBody: 'data: 42\ndata: {"message":"prompt too long"}',
    });
    expect(contextTooLongMessage(primitiveThenValid)).toContain("prompt too long");

    const dataWithoutMessage = new UpstreamError(400, "Upstream 400", {
      upstreamBody: 'data: {"error":{"code":"1261"}}',
    });
    expect(contextTooLongMessage(dataWithoutMessage)).toContain("data:");
  });

  test("opt-in upstream-error capture persists the final context-too-long upstream body (status 400)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-error-contract-capture-"));
    const config = makeConfig({
      logging: {
        enabled: true,
        dir,
        systemDir: "system",
        sessionDir: "sessions",
        capture: { systemPrompts: false, chatTurns: false, upstreamErrors: true },
      },
    });
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const mock = installFetchMock(ZAI_1261);
    try {
      const res = await makeHandler(
        config,
        new CredentialCooldownStore(),
        store,
      )(postMessages(messageBody(ZAI_MODEL)));
      // Client contract unchanged: 413 request_too_large preserving wording,
      // no raw JSON body in the client response.
      expect(res.status).toBe(413);
      const clientText = await res.text();
      expect(JSON.parse(clientText)).toEqual({
        type: "error",
        error: {
          type: "request_too_large",
          message: expect.stringContaining("[1261][Prompt too long]"),
        },
      });
      expect(clientText).not.toContain('"code":"1261"');

      await store.flush();
      const captureRoot = join(dir, "upstream-errors");
      const files = readdirSync(captureRoot).flatMap((day) =>
        readdirSync(join(captureRoot, day)).map((f) => join(day, f)),
      );
      expect(files).toHaveLength(1);
      const rec = JSON.parse(
        readFileSync(join(captureRoot, files[0] ?? ""), "utf8"),
      ) as UpstreamErrorRecord;
      // The capture reflects the ORIGINAL upstream error (400 + raw 1261 body),
      // not the wrapping 413.
      expect(rec.status).toBe(400);
      expect(rec.body).toContain("[1261][Prompt too long]");
      expect(rec.body).toContain('"code":"1261"');
      expect(rec.route).toBe("https://api.z.ai/api/anthropic/v1/messages");
      expect(JSON.stringify(rec)).not.toContain(KEY);
    } finally {
      mock.restore();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ==================================================================== *
 * R15 — transport failures: 504 timeout / 502 unreachable
 * ==================================================================== */

describe("R15: transport failures via real dispatch", () => {
  const TIMEOUT_BODY = {
    type: "error",
    error: { type: "api_error", message: "Upstream timeout (upstream_timeout)" },
  };
  const UNREACHABLE_BODY = {
    type: "error",
    error: { type: "api_error", message: "Upstream unreachable (upstream_unreachable)" },
  };

  test("connect error (ECONNREFUSED) → 502 Upstream unreachable", async () => {
    const mock = installFetchMock({ error: "connect ECONNREFUSED 127.0.0.1:443" });
    try {
      const res = await makeHandler()(postMessages(messageBody(DEEPSEEK_MODEL)));
      expect(res.status).toBe(502);
      expect(await errorBody(res)).toEqual(UNREACHABLE_BODY);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test("header-timeout rejection → 504 Upstream timeout", async () => {
    const mock = installFetchMock({ error: UPSTREAM_HEADER_TIMEOUT_MESSAGE });
    try {
      const res = await makeHandler()(postMessages(messageBody(DEEPSEEK_MODEL)));
      expect(res.status).toBe(504);
      expect(await errorBody(res)).toEqual(TIMEOUT_BODY);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test("TimeoutError rejection → 504 Upstream timeout", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    try {
      const res = await makeHandler()(postMessages(messageBody(DEEPSEEK_MODEL)));
      expect(res.status).toBe(504);
      expect(await errorBody(res)).toEqual(TIMEOUT_BODY);
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("failover still advances on a connect error: second pool key serves", async () => {
    const ok = {
      status: 200,
      text: readFixtureText("anthropic-text.json"),
      headers: { "content-type": "application/json" },
    };
    const config = makeConfig({
      deepseekPool: [
        { credential: "primary-key", label: "primary" },
        { credential: "secondary-key", label: "secondary" },
      ],
    });
    const mock = installFetchMock([{ error: "connect ECONNREFUSED" }, ok]);
    try {
      const res = await makeHandler(config)(postMessages(messageBody(DEEPSEEK_MODEL)));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(2);
      expect(mock.requests[1]?.headers["x-api-key"]).toBe("secondary-key");
    } finally {
      mock.restore();
    }
  });

  test("postJson header timeout is classified as timeout", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const fail = (): void =>
          reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
        if (signal?.aborted) {
          fail();
          return;
        }
        signal?.addEventListener("abort", fail, { once: true });
      });
    }) as unknown as typeof fetch;
    try {
      const err = await postJson("https://x.test/slow", {}, "{}", {
        maxRetries: 0,
        timeoutMs: 10,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UpstreamRequestError);
      expect(classifyTransportFailure(err)).toBe("timeout");
      const cause = (err as UpstreamRequestError).cause as Error;
      expect(cause.name).toBe("TimeoutError");
      expect(cause.message).toBe(UPSTREAM_HEADER_TIMEOUT_MESSAGE);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("client abort stays 499 (AbortError), never 504/502", async () => {
    const original = globalThis.fetch;
    const ac = new AbortController();
    let started: () => void = () => {};
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      started();
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const fail = (): void =>
          reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
        if (signal?.aborted) {
          fail();
          return;
        }
        signal?.addEventListener("abort", fail, { once: true });
      });
    }) as unknown as typeof fetch;
    try {
      const req = new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify(messageBody(DEEPSEEK_MODEL)),
        signal: ac.signal,
      });
      const pending = makeHandler()(req);
      await startedPromise;
      ac.abort();
      const res = await pending;
      expect(res.status).toBe(499);
      expect(await errorBody(res)).toEqual({
        type: "error",
        error: { type: "api_error", message: "Client closed request" },
      });
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("errorResponse converts a residual UpstreamRequestError via the classifier", async () => {
    const timeout = errorResponse(
      new UpstreamRequestError("https://x", 1, {
        cause: new Error(UPSTREAM_HEADER_TIMEOUT_MESSAGE),
      }),
    );
    expect(timeout.status).toBe(504);
    expect(await errorBody(timeout)).toEqual(TIMEOUT_BODY);

    const unreachable = errorResponse(
      new UpstreamRequestError("https://x", 1, { cause: new TypeError("fetch failed") }),
    );
    expect(unreachable.status).toBe(502);
    expect(await errorBody(unreachable)).toEqual(UNREACHABLE_BODY);
  });
});

/* ==================================================================== *
 * R16 — all keys in cooldown → 429 + Retry-After (exact integer seconds)
 * ==================================================================== */

describe("R16: all-keys-cooldown → 429 rate_limit_error + Retry-After", () => {
  test("ProviderCooldownError Retry-After is ceil(ms / 1000), floor 1", () => {
    const ceil = new ProviderCooldownError(["zai"], 123_001);
    expect(ceil.status).toBe(429);
    expect(ceil.type).toBe("rate_limit_error");
    expect(ceil.responseHeaders()).toEqual({ "Retry-After": "124" });
    expect(new ProviderCooldownError(["zai"], 123_000).responseHeaders()).toEqual({
      "Retry-After": "123",
    });
    expect(new ProviderCooldownError(["zai"], 1).responseHeaders()).toEqual({
      "Retry-After": "1",
    });
    expect(new ProviderCooldownError(["zai"]).responseHeaders()).toBeUndefined();
  });

  test("direct provider: every pool key cooled → 429 + Retry-After from earliest reinstatement", async () => {
    const store = new CredentialCooldownStore();
    const config = makeConfig({
      deepseekPool: [
        { credential: "k1", label: "primary" },
        { credential: "k2", label: "secondary" },
      ],
    });
    const now = Date.now();
    store.mark("deepseek", "primary", now + 60_000); // until ≈ now + 120s (reset margin)
    store.mark("deepseek", "secondary", now + 120_000); // until ≈ now + 180s
    const mock = installFetchMock({ status: 200, text: "{}" });
    try {
      const res = await makeHandler(config, store)(postMessages(messageBody(DEEPSEEK_MODEL)));
      expect(res.status).toBe(429);
      expect(mock.requests).toHaveLength(0);
      const retryAfter = res.headers.get("retry-after");
      expect(retryAfter).toMatch(/^\d+$/);
      const earliestMs = store.earliestReinstatementMs(["deepseek"]) ?? 0;
      const expected = Math.max(1, Math.ceil(earliestMs / 1000));
      expect(Math.abs(Number(retryAfter) - expected)).toBeLessThanOrEqual(1);
      const body = await errorBody(res);
      expect(body.error?.type).toBe("rate_limit_error");
      expect(body.error?.message).toContain("all credential-pool keys are in 429 cooldown");
      expect(body.error?.message).toContain("earliest key reinstates");
    } finally {
      mock.restore();
      store.clear();
    }
  });

  test("virtual tier: every candidate's keys cooled → 429 + Retry-After (earliest across providers)", async () => {
    const store = new CredentialCooldownStore();
    store.mark("zai", "primary", Date.now() + 60_000); // earliest ≈ +120s
    store.mark("deepseek", "primary", Date.now() + 120_000);
    const mock = installFetchMock({ status: 200, text: "{}" });
    try {
      const res = await makeHandler(
        makeConfig(TIER_CONFIG),
        store,
      )(postMessages(messageBody(TIER)));
      expect(res.status).toBe(429);
      expect(mock.requests).toHaveLength(0);
      const retryAfter = res.headers.get("retry-after");
      expect(retryAfter).toMatch(/^\d+$/);
      const earliestMs = store.earliestReinstatementMs(["zai", "deepseek"]) ?? 0;
      const expected = Math.max(1, Math.ceil(earliestMs / 1000));
      expect(Math.abs(Number(retryAfter) - expected)).toBeLessThanOrEqual(1);
      const body = await errorBody(res);
      expect(body.error?.type).toBe("rate_limit_error");
      expect(body.error?.message).toContain("zai");
      expect(body.error?.message).toContain("deepseek");
    } finally {
      mock.restore();
      store.clear();
    }
  });

  test("count_tokens direct provider: all keys cooled → 429 + Retry-After", async () => {
    const store = new CredentialCooldownStore();
    store.mark("deepseek", "primary", Date.now() + 60_000);
    const mock = installFetchMock({ status: 200, text: "{}" });
    try {
      const res = await makeHandler(
        makeConfig(),
        store,
      )(postCountTokens({ model: DEEPSEEK_MODEL, messages: [{ role: "user", content: "hi" }] }));
      expect(res.status).toBe(429);
      expect(mock.requests).toHaveLength(0);
      const retryAfter = res.headers.get("retry-after");
      expect(retryAfter).toMatch(/^\d+$/);
      const earliestMs = store.earliestReinstatementMs(["deepseek"]) ?? 0;
      const expected = Math.max(1, Math.ceil(earliestMs / 1000));
      expect(Math.abs(Number(retryAfter) - expected)).toBeLessThanOrEqual(1);
      expect((await errorBody(res)).error?.type).toBe("rate_limit_error");
    } finally {
      mock.restore();
      store.clear();
    }
  });

  test("count_tokens virtual tier: all keys cooled → 429 + Retry-After", async () => {
    const store = new CredentialCooldownStore();
    store.mark("zai", "primary", Date.now() + 60_000);
    store.mark("deepseek", "primary", Date.now() + 120_000);
    const mock = installFetchMock({ status: 200, text: "{}" });
    try {
      const res = await makeHandler(
        makeConfig(TIER_CONFIG),
        store,
      )(postCountTokens({ model: TIER, messages: [{ role: "user", content: "hi" }] }));
      expect(res.status).toBe(429);
      expect(mock.requests).toHaveLength(0);
      const retryAfter = res.headers.get("retry-after");
      expect(retryAfter).toMatch(/^\d+$/);
      const earliestMs = store.earliestReinstatementMs(["zai", "deepseek"]) ?? 0;
      const expected = Math.max(1, Math.ceil(earliestMs / 1000));
      expect(Math.abs(Number(retryAfter) - expected)).toBeLessThanOrEqual(1);
      expect((await errorBody(res)).error?.type).toBe("rate_limit_error");
    } finally {
      mock.restore();
      store.clear();
    }
  });
});
