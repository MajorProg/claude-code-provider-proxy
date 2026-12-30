/**
 * Request metadata observer + single metrics owner tests (Task 5.3 / R10, R17,
 * R20). Hermetic: temp dirs + captured fixtures, only `globalThis.fetch` is
 * mocked at the server boundary.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LoggingConfig, type ProxyConfig, validateConfig } from "../src/config.ts";
import { CredentialCooldownStore, estimateInputTokensFromBytes } from "../src/failover.ts";
import { UPSTREAM_HEADER_TIMEOUT_MESSAGE } from "../src/http/upstream.ts";
import {
  AnthropicStreamAccumulator,
  type CaptureContext,
  captureTurn,
  extractUsage,
  MAX_USAGE_SSE_LINE_CHARS,
  resetCaptureBudget,
  StreamUsageAccumulator,
} from "../src/logging/capture.ts";
import { LogStore } from "../src/logging/log-store.ts";
import type { PromptSurface, RequestMetadataRecord, TurnRecord } from "../src/logging/log-types.ts";
import { logger } from "../src/logging/logger.ts";
import { metricsRegistry, resetMetricsRegistryForTests } from "../src/logging/metrics.ts";
import { computePromptSurface } from "../src/logging/prompt-surface.ts";
import { type RequestServingInfo, requestContext } from "../src/logging/request-context.ts";
import {
  observeInferenceResponse,
  type RequestMetadataInput,
  recordFailedMetadata,
} from "../src/logging/request-metadata.ts";
import { Catalog } from "../src/model/catalog.ts";
import type { Runtime } from "../src/server.ts";
import { installFetchMock, readFixtureText, streamOf } from "./helpers/fetch-mock.ts";
import { createDualHandler } from "./helpers/surface.ts";

const KEY = "ccpp-meta-key";
const ADMIN_KEY = "ccpp-meta-admin";
const DEEPSEEK_MODEL = "deepseek.anthropic.global.deepseek-flash";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-request-metadata-"));
  resetMetricsRegistryForTests();
  resetCaptureBudget();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  resetMetricsRegistryForTests();
  resetCaptureBudget();
});

function logConfig(over: Partial<LoggingConfig> = {}): LoggingConfig {
  return {
    enabled: true,
    dir: root,
    systemDir: "system",
    sessionDir: "sessions",
    captureTimeoutMs: 120_000,
    compression: { enabled: false, minAgeMinutes: 10 },
    capture: { systemPrompts: false, chatTurns: false, upstreamErrors: false },
    retentionDays: 30,
    maxTurnBytes: 8 * 1024 * 1024,
    inFlightBudgetBytes: 256 * 1024 * 1024,
    indexFlushMs: 60_000,
    zstdLevel: 3,
    ...over,
  };
}

function makeStore(over: Partial<LoggingConfig> = {}): LogStore {
  return new LogStore(logConfig(over), { writerMode: "inline" });
}

async function metadataRows(store: LogStore, expected = 1) {
  const query = { days: 7, limit: 100, offset: 0 };
  for (let i = 0; i < 100; i++) {
    await store.flush();
    const list = await store.listRequestMetadata(query);
    if (list.rows.length >= expected) return list.rows;
    await new Promise((r) => setTimeout(r, 2));
  }
  await store.flush();
  return (await store.listRequestMetadata(query)).rows;
}

function input(over: Partial<RequestMetadataInput> = {}): RequestMetadataInput {
  return {
    requestId: "req-meta-1",
    requestedAt: new Date().toISOString(),
    callerKeyLabel: "key-a",
    modelRequested: DEEPSEEK_MODEL,
    modelServed: DEEPSEEK_MODEL,
    provider: "deepseek",
    backend: "anthropic",
    translationPath: "passthrough",
    streamed: false,
    failoverAttempts: 0,
    ...over,
  };
}

function sse(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

function sseResponse(bytes: Uint8Array, chunks = 1): Response {
  return new Response(streamOf(bytes, chunks), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function jsonResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

interface StubRec {
  turns: TurnRecord[];
  metas: RequestMetadataRecord[];
  prompts: PromptSurface[];
  systemPrompts: number;
  turnCalls: number;
  metaCalls: number;
}

function countingStore(
  rec: StubRec,
  opts: {
    capturesTurns?: boolean;
    metadataEnabled?: boolean;
    throwOnRecordTurn?: boolean;
    throwOnSystemPrompt?: boolean;
  } = {},
): LogStore {
  const capturesTurns = opts.capturesTurns ?? true;
  return {
    isEnabled: () => true,
    metadataEnabled: () => opts.metadataEnabled ?? true,
    capturesTurns: () => capturesTurns,
    capturesPrompts: () => true,
    recordPromptSurface: (surface: PromptSurface) => {
      rec.prompts.push(surface);
    },
    captureTimeoutMs: 120_000,
    recordSystemPrompt: async (_system: unknown) => {
      rec.systemPrompts++;
      if (opts.throwOnSystemPrompt === true) throw new Error("system prompt boom");
      return "hash";
    },
    recordTurn: async (turn: TurnRecord) => {
      rec.turnCalls++;
      if (opts.throwOnRecordTurn === true) throw new Error("record turn boom");
      rec.turns.push(turn);
    },
    recordRequestMetadata: (record: RequestMetadataRecord) => {
      rec.metaCalls++;
      rec.metas.push(record);
    },
  } as unknown as LogStore;
}

function emptyRec(): StubRec {
  return { turns: [], metas: [], prompts: [], systemPrompts: 0, turnCalls: 0, metaCalls: 0 };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate() && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 2));
  }
}

function captureCtx(over: Partial<CaptureContext> = {}): CaptureContext {
  return {
    sessionId: "sess-meta",
    canonicalModel: DEEPSEEK_MODEL,
    invocationModel: "deepseek-flash",
    backend: "anthropic",
    translationPath: "passthrough",
    system: "You are helpful.",
    messages: [{ role: "user", content: "hi" }],
    requestedAt: new Date().toISOString(),
    ...over,
  };
}

function serverConfig(
  over: {
    logging?: Record<string, unknown>;
    keys?: unknown[];
    chatEnabled?: boolean;
    virtualModels?: Record<string, readonly string[]>;
  } = {},
): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: over.keys ?? [{ label: "caller-a", key: KEY }] },
    admin: { port: 8788, keys: [{ label: "admin-a", key: ADMIN_KEY }] },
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
        countTokens: true,
        reasoning: { wire: "anthropic_reasoning_effort" },
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    },
    logging: {
      enabled: true,
      dir: root,
      systemDir: "system",
      sessionDir: "sessions",
      ...(over.logging ?? {}),
    },
    ...(over.virtualModels !== undefined ? { virtualModels: over.virtualModels } : {}),
    chatPage: { enabled: over.chatEnabled ?? true },
  });
}

function runtimeFor(
  config: ProxyConfig,
  store: LogStore,
  cooldownStore = new CredentialCooldownStore(),
): Runtime {
  const catalog = new Catalog([]);
  return {
    config,
    tokenProvider: null,
    catalogManager: { current: () => catalog, stop: () => {} },
    logStore: store,
    cooldownStore,
  } as unknown as Runtime;
}

function post(
  path: string,
  body: unknown,
  key = KEY,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

/* ==================================================================== *
 * Shared extraction helpers
 * ==================================================================== */

describe("extractUsage + StreamUsageAccumulator", () => {
  test("extractUsage reads all token fields incl. cache_creation and guards garbage", () => {
    expect(
      extractUsage({
        input_tokens: 5,
        output_tokens: 7,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 50,
        output_tokens_details: { thinking_tokens: 4 },
      }),
    ).toEqual({
      inputTokens: 5,
      outputTokens: 7,
      cacheReadTokens: 900,
      cacheCreationTokens: 50,
      thinkingTokens: 4,
    });
    expect(extractUsage(null)).toEqual({});
    expect(extractUsage({ input_tokens: "bad", output_tokens: 3 })).toEqual({ outputTokens: 3 });
  });

  test("StreamUsageAccumulator parses SSE lines, ignores noise, bounds an oversized line", () => {
    const acc = new StreamUsageAccumulator();
    // Synthetic ping frames do not count as the first real data event.
    acc.push('event: ping\ndata: {"type":"ping"}\n\n');
    expect(acc.usage.hasNonPingEvent).toBe(false);
    acc.push("event: message_start\r\n");
    acc.push(
      `data: ${JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 5,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 3,
            output_tokens_details: { thinking_tokens: 4 },
          },
        },
      })}\r\n`,
    );
    acc.push("data:   \n");
    acc.push("data: not-json\n");
    acc.push(
      `data: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 7, input_tokens: 5, cache_read_input_tokens: 8 },
      })}\n`,
    );
    expect(acc.usage.inputTokens).toBe(5);
    expect(acc.usage.outputTokens).toBe(7);
    expect(acc.usage.cacheReadTokens).toBe(8);
    expect(acc.usage.cacheCreationTokens).toBe(3);
    expect(acc.usage.thinkingTokens).toBe(4);
    expect(acc.usage.stopReason).toBe("end_turn");
    expect(acc.usage.hasNonPingEvent).toBe(true);

    // Missing usage objects / non-positive delta input are tolerated.
    acc.push(`data: ${JSON.stringify({ type: "message_start" })}\n`);
    acc.push(`data: ${JSON.stringify({ type: "message_delta", delta: {} })}\n`);
    acc.push(`data: ${JSON.stringify({ type: "message_delta", usage: null })}\n`);
    acc.push(`data: ${JSON.stringify({ type: "message_delta", usage: { input_tokens: 0 } })}\n`);
    expect(acc.usage.inputTokens).toBe(5);
    expect(acc.usage.stopReason).toBe("end_turn");

    // Oversized un-terminated line is dropped; parsing resumes after newline.
    acc.push("x".repeat(MAX_USAGE_SSE_LINE_CHARS + 1));
    acc.push("tail\n");
    acc.push(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 9 } })}\n`);
    expect(acc.usage.outputTokens).toBe(9);
  });

  test("AnthropicStreamAccumulator exposes cacheCreationTokens (start and delta)", () => {
    const acc = new AnthropicStreamAccumulator();
    acc.push(
      sse("message_start", {
        message: { usage: { input_tokens: 1, cache_creation_input_tokens: 5 } },
      }),
    );
    expect(acc.cacheCreationTokens).toBe(5);
    acc.push(
      sse("message_delta", {
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 2, cache_creation_input_tokens: 6 },
      }),
    );
    expect(acc.cacheCreationTokens).toBe(6);
    expect(acc.outputTokens).toBe(2);
    acc.dispose();
  });
});

/* ==================================================================== *
 * observeInferenceResponse — success path
 * ==================================================================== */

describe("observeInferenceResponse — success (capture off, logging enabled)", () => {
  test("JSON response: one metadata row with usage, efforts, estimates, ttfb/latency + metrics once", async () => {
    const store = makeStore();
    const body = readFixtureText("anthropic-text.json");
    const startMs = Date.now() - 25;
    const resp = jsonResponse(body, 200, { "x-upstream": "yes" });
    const out = observeInferenceResponse(
      store,
      resp,
      input({
        requestId: "req-json-1",
        sessionId: "sess-json",
        tier: "opus-like",
        estimatedInputTokens: 1400,
        exactInputTokens: 1399,
        requestedEffort: "high",
        effectiveEffort: "max",
        servingKeyLabel: "primary",
        failoverAttempts: 2,
      }),
      undefined,
      startMs,
    );
    // Status/headers/bytes preserved byte-for-byte.
    expect(out.status).toBe(200);
    expect(out.headers.get("content-type")).toContain("application/json");
    expect(out.headers.get("x-upstream")).toBe("yes");
    expect(await out.text()).toBe(body);

    const rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.requestId).toBe("req-json-1");
    expect(row?.sessionId).toBe("sess-json");
    expect(row?.callerKeyLabel).toBe("key-a");
    expect(row?.servingKeyLabel).toBe("primary");
    expect(row?.modelRequested).toBe(DEEPSEEK_MODEL);
    expect(row?.modelServed).toBe(DEEPSEEK_MODEL);
    expect(row?.provider).toBe("deepseek");
    expect(row?.backend).toBe("anthropic");
    expect(row?.translationPath).toBe("passthrough");
    expect(row?.tier).toBe("opus-like");
    expect(row?.status).toBe(200);
    expect(row?.errorClass).toBeNull();
    expect(row?.requestedEffort).toBe("high");
    expect(row?.effectiveEffort).toBe("max");
    expect(row?.inputTokens).toBe(19);
    expect(row?.outputTokens).toBe(7);
    expect(row?.cacheReadTokens).toBe(0);
    expect(row?.cacheCreationTokens).toBe(0);
    expect(row?.thinkingTokens).toBe(0);
    expect(row?.estimatedInputTokens).toBe(1400);
    expect(row?.exactInputTokens).toBe(1399);
    expect(typeof row?.ttfbMs).toBe("number");
    expect(row?.ttfbMs ?? -1).toBeGreaterThanOrEqual(25);
    expect(typeof row?.latencyMs).toBe("number");
    expect(row?.latencyMs ?? -1).toBeGreaterThanOrEqual(row?.ttfbMs ?? 0);
    expect(row?.failoverAttempts).toBe(2);
    expect(row?.streamed).toBe(false);
    expect(row?.respondedAt).not.toBeNull();

    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="200",key_label="key-a",tier="opus-like"} 1',
    );
    expect(text).toContain(
      'ccpp_tokens_input_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="key-a",tier="opus-like"} 19',
    );
    expect(text).toContain(
      'ccpp_tokens_output_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="key-a",tier="opus-like"} 7',
    );
    expect(text).toContain(
      'ccpp_tokens_thinking_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="key-a",tier="opus-like"} 0',
    );
    expect(text).toContain("ccpp_ttfb_ms_count 1");
    expect(text).toContain("ccpp_request_latency_ms_count 1");
    expect(text).toContain(
      'ccpp_failover_attempts_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash"} 2',
    );
    await store.close();
  });

  test("SSE fixture: stream unchanged byte-for-byte, usage parsed, no content stored", async () => {
    const store = makeStore();
    const fixture = readFixtureText("anthropic-stream.sse");
    const bytes = new TextEncoder().encode(fixture);
    const out = observeInferenceResponse(
      store,
      sseResponse(bytes, 3),
      input({ streamed: true, requestId: "req-sse-1" }),
    );
    expect(await out.text()).toBe(fixture);

    const rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.streamed).toBe(true);
    expect(row?.status).toBe(200);
    expect(row?.inputTokens).toBe(19);
    expect(row?.outputTokens).toBe(7);
    expect(row?.cacheReadTokens).toBe(0);
    expect(row?.cacheCreationTokens).toBe(0);
    expect(row?.thinkingTokens).toBe(0);
    expect(typeof row?.ttfbMs).toBe("number");
    expect(JSON.stringify(row)).not.toContain("Hello");
    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_tokens_input_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="key-a",tier="direct"} 19',
    );
    expect(text).toContain("ccpp_ttfb_ms_count 1");
    await store.close();
  });

  test("custom SSE carries cache_creation/read/thinking counters; content never persisted", async () => {
    const store = makeStore();
    const stream =
      sse("message_start", {
        message: {
          usage: {
            input_tokens: 5,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 50,
            output_tokens_details: { thinking_tokens: 4 },
          },
        },
      }) +
      sse("content_block_start", { index: 0, content_block: { type: "text" } }) +
      sse("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "TOP-SECRET-CONTENT" },
      }) +
      sse("message_delta", {
        delta: { stop_reason: "end_turn" },
        usage: {
          output_tokens: 7,
          cache_read_input_tokens: 901,
          cache_creation_input_tokens: 51,
          output_tokens_details: { thinking_tokens: 9 },
        },
      });
    const out = observeInferenceResponse(
      store,
      sseResponse(new TextEncoder().encode(stream), 2),
      input({ streamed: true, requestId: "req-sse-2" }),
    );
    expect(await out.text()).toBe(stream);
    const rows = await metadataRows(store);
    const row = rows[0];
    expect(row?.inputTokens).toBe(5);
    expect(row?.outputTokens).toBe(7);
    expect(row?.cacheReadTokens).toBe(901);
    expect(row?.cacheCreationTokens).toBe(51);
    expect(row?.thinkingTokens).toBe(9);
    expect(JSON.stringify(row)).not.toContain("TOP-SECRET-CONTENT");
    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_tokens_cache_read_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="key-a",tier="direct"} 901',
    );
    expect(text).toContain(
      'ccpp_tokens_thinking_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="key-a",tier="direct"} 9',
    );
    await store.close();
  });

  test("JSON usage parsing incl. thinking and no content stored; optional fields stay null", async () => {
    const store = makeStore();
    const body = JSON.stringify({
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "TOP-SECRET-JSON" }],
      stop_reason: "end_turn",
      usage: {
        input_tokens: 2,
        output_tokens: 3,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 5,
        output_tokens_details: { thinking_tokens: 6 },
      },
    });
    const out = observeInferenceResponse(
      store,
      jsonResponse(body),
      input({ requestId: "req-json-2", provider: undefined, modelServed: undefined }),
    );
    expect(await out.text()).toBe(body);
    const rows = await metadataRows(store);
    const row = rows[0];
    expect(row?.inputTokens).toBe(2);
    expect(row?.outputTokens).toBe(3);
    expect(row?.cacheReadTokens).toBe(4);
    expect(row?.cacheCreationTokens).toBe(5);
    expect(row?.thinkingTokens).toBe(6);
    expect(row?.estimatedInputTokens).toBeNull();
    expect(row?.exactInputTokens).toBeNull();
    expect(row?.requestedEffort).toBeNull();
    expect(row?.effectiveEffort).toBeNull();
    expect(row?.sessionId).toBeNull();
    expect(row?.tier).toBeNull();
    expect(row?.servingKeyLabel).toBeNull();
    expect(row?.provider).toBe("deepseek");
    expect(JSON.stringify(row)).not.toContain("TOP-SECRET-JSON");
    await store.close();
  });

  test("derives tier from a virtual requested model and passes caller key label to metrics", async () => {
    const store = makeStore();
    const body = readFixtureText("anthropic-text.json");
    const out = observeInferenceResponse(
      store,
      jsonResponse(body),
      input({
        requestId: "req-tier-derived",
        callerKeyLabel: "caller-z",
        modelRequested: "virtual.anthropic.global.opus-like",
        modelServed: DEEPSEEK_MODEL,
        tier: undefined,
      }),
    );
    await out.text();
    const rows = await metadataRows(store);
    expect(rows[0]?.tier).toBe("opus-like");
    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="200",key_label="caller-z",tier="opus-like"} 1',
    );
    expect(text).toContain(
      'ccpp_tokens_input_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="caller-z",tier="opus-like"} 19',
    );
    expect(text).toContain("ccpp_ttfb_ms_count 1");
    await store.close();
  });

  test("measures ttfb at the first client chunk and updates request context", async () => {
    const store = makeStore();
    const startMs = Date.now() - 50;
    const record: RequestServingInfo = { requestId: "req-ttfb" };
    const resp = jsonResponse(readFixtureText("anthropic-text.json"));
    const out = requestContext.run(record, () =>
      observeInferenceResponse(
        store,
        resp,
        input({ requestId: "req-ttfb", requestedAt: new Date(startMs).toISOString() }),
        undefined,
        startMs,
      ),
    );
    await out.text();
    const rows = await metadataRows(store);
    expect(record.ttfbMs).toBeGreaterThanOrEqual(50);
    expect(rows[0]?.ttfbMs).toBe(record.ttfbMs ?? -1);
    await store.close();
  });

  test("TTFB ignores synthetic ping frames; measured at the first real SSE data event", async () => {
    const store = makeStore();
    const enc = new TextEncoder();
    const pingFrame = 'event: ping\ndata: {"type":"ping"}\n\n';
    let releaseReal: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseReal = resolve;
    });
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          pulls++;
          if (pulls === 1) {
            controller.enqueue(enc.encode(pingFrame));
            return;
          }
          if (pulls === 2) {
            await gate;
            controller.enqueue(
              enc.encode(sse("message_start", { message: { usage: { input_tokens: 5 } } })),
            );
            return;
          }
          controller.enqueue(
            enc.encode(
              sse("message_delta", {
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 2 },
              }),
            ),
          );
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const startMs = Date.now();
    const record: RequestServingInfo = { requestId: "req-ping-ttfb" };
    const out = requestContext.run(record, () =>
      observeInferenceResponse(
        store,
        new Response(stream, { headers: { "content-type": "text/event-stream" } }),
        input({
          streamed: true,
          requestId: "req-ping-ttfb",
          requestedAt: new Date(startMs).toISOString(),
        }),
        undefined,
        startMs,
      ),
    );
    const reader = out.body?.getReader();
    if (reader === undefined) throw new Error("expected a streamed body");
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe(pingFrame);
    // A ping-only prefix must not set TTFB.
    expect(record.ttfbMs).toBeUndefined();

    const pendingReal = reader.read();
    await new Promise((r) => setTimeout(r, 35));
    expect(record.ttfbMs).toBeUndefined();
    releaseReal?.();
    const second = await pendingReal;
    expect(second.done).toBe(false);
    expect(record.ttfbMs).toBeGreaterThanOrEqual(30);
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    const rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ttfbMs).toBe(record.ttfbMs ?? -1);
    expect(rows[0]?.ttfbMs ?? -1).toBeGreaterThanOrEqual(30);
    expect(rows[0]?.inputTokens).toBe(5);
    expect(rows[0]?.outputTokens).toBe(2);
    await store.close();
  });

  test("empty JSON body and null body still record a row/metrics with null usage", async () => {
    const store = makeStore();
    const emptyOut = observeInferenceResponse(
      store,
      jsonResponse(""),
      input({ requestId: "req-empty" }),
    );
    expect(await emptyOut.text()).toBe("");

    const nullResp = new Response(null, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const nullOut = observeInferenceResponse(store, nullResp, input({ requestId: "req-null" }));
    expect(nullOut).toBe(nullResp);

    const rows = await metadataRows(store, 2);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.inputTokens).toBeNull();
      expect(row.outputTokens).toBeNull();
      expect(row.ttfbMs).toBeNull();
      expect(row.status).toBe(200);
    }
    const text = metricsRegistry.render();
    expect(text).toContain('status="200",key_label="key-a",tier="direct"} 2');
    expect(text).not.toContain("ccpp_tokens_input_total{");
    expect(text).toContain("ccpp_ttfb_ms_count 0");
    await store.close();
  });

  test("unreadable JSON body: client still sees the error; metadata row recorded with null usage; warning logged", async () => {
    const store = makeStore();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failing = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("body boom"));
        },
      });
      const resp = new Response(failing, { headers: { "content-type": "application/json" } });
      const out = observeInferenceResponse(store, resp, input({ requestId: "req-body-error" }));
      await expect(out.text()).rejects.toThrow("body boom");
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.inputTokens).toBeNull();
      expect(rows[0]?.ttfbMs).toBeNull();
      expect(rows[0]?.status).toBe(200);
      expect(
        warn.mock.calls.some((c) =>
          String(c[0]).includes("request metadata failed to read response body"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
    await store.close();
  });

  test("malformed JSON body: client still gets exact bytes; metadata row has null usage; warning logged without body token", async () => {
    const store = makeStore();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const body = '{"secret": TOP-SECRET-TOKEN}';
      const out = observeInferenceResponse(
        store,
        jsonResponse(body),
        input({ requestId: "req-bad-json" }),
      );
      expect(await out.text()).toBe(body);
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.inputTokens).toBeNull();
      expect(rows[0]?.status).toBe(200);
      const logged = warn.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
      expect(logged).toContain("request metadata failed to parse response body");
      expect(logged).not.toContain("TOP-SECRET-TOKEN");
    } finally {
      warn.mockRestore();
    }
    await store.close();
  });

  test("captureTurn non-streaming JSON parse failure warn does not quote a body token", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rec = emptyRec();
      const store = countingStore(rec);
      const body = '{"secret": TOP-SECRET-TOKEN}';
      const out = captureTurn(store, captureCtx(), jsonResponse(body));
      expect(await out.text()).toBe(body);
      await waitFor(() =>
        warn.mock.calls.some((c) => String(c[0]).includes("log capture failed (non-streaming)")),
      );
      const logged = warn.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
      expect(logged).not.toContain("TOP-SECRET-TOKEN");
      expect(rec.turns).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });
});

/* ==================================================================== *
 * Client cancel / abort / upstream error
 * ==================================================================== */

describe("observeInferenceResponse — cancellation and errors", () => {
  test("client cancel mid-stream enqueues metadata (200, partial usage, ttfb) once", async () => {
    const store = makeStore();
    const stalling = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            sse("message_start", { message: { usage: { input_tokens: 11 } } }),
          ),
        );
      },
    });
    const out = observeInferenceResponse(
      store,
      new Response(stalling, { headers: { "content-type": "text/event-stream" } }),
      input({ streamed: true, requestId: "req-cancel" }),
    );
    const reader = out.body?.getReader();
    await reader?.read();
    await reader?.cancel(new Error("client hung up"));
    const rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe(200);
    expect(rows[0]?.streamed).toBe(true);
    expect(rows[0]?.inputTokens).toBe(11);
    expect(rows[0]?.outputTokens).toBeNull();
    expect(typeof rows[0]?.ttfbMs).toBe("number");
    const text = metricsRegistry.render();
    expect(text).toContain('status="200",key_label="key-a",tier="direct"} 1');
    expect(text).toContain("ccpp_ttfb_ms_count 1");
    await store.close();
  });

  test("a rejecting source cancel is swallowed (no unhandled rejection)", async () => {
    const store = makeStore();
    const rejectingCancel = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            sse("message_start", { message: { usage: { input_tokens: 2 } } }),
          ),
        );
      },
      cancel() {
        return Promise.reject(new Error("source cancel failed"));
      },
    });
    const out = observeInferenceResponse(
      store,
      new Response(rejectingCancel, { headers: { "content-type": "text/event-stream" } }),
      input({ streamed: true, requestId: "req-cancel-reject" }),
    );
    const reader = out.body?.getReader();
    await reader?.read();
    await reader?.cancel(new Error("client hung up"));
    const rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.inputTokens).toBe(2);
    // Let any rejected promise settle; Bun fails the test on unhandled rejections.
    await new Promise((r) => setTimeout(r, 5));
    await store.close();
  });

  test("upstream body read error mid-stream records metadata and still errors the client stream", async () => {
    const store = makeStore();
    let pulls = 0;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls === 1) {
          controller.enqueue(
            new TextEncoder().encode(
              sse("message_start", { message: { usage: { input_tokens: 3 } } }),
            ),
          );
          return;
        }
        controller.error(new Error("upstream reset"));
      },
    });
    const out = observeInferenceResponse(
      store,
      new Response(failing, { headers: { "content-type": "text/event-stream" } }),
      input({ streamed: true, requestId: "req-read-error" }),
    );
    const reader = out.body?.getReader();
    const first = await reader?.read();
    expect(first?.done).toBe(false);
    await expect(reader?.read()).rejects.toThrow("upstream reset");
    const rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe(200);
    expect(rows[0]?.inputTokens).toBe(3);
    await store.close();
  });

  test("inbound signal abort mid-stream records partial metadata; pre-aborted signal too", async () => {
    const store = makeStore();
    const stalling = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            sse("message_start", { message: { usage: { input_tokens: 4 } } }),
          ),
        );
      },
    });
    const controller = new AbortController();
    const out = observeInferenceResponse(
      store,
      new Response(stalling, { headers: { "content-type": "text/event-stream" } }),
      input({ streamed: true, requestId: "req-abort" }),
      controller.signal,
    );
    await out.body?.getReader().read();
    controller.abort();
    let rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.inputTokens).toBe(4);

    const preAborted = new AbortController();
    preAborted.abort();
    const preOut = observeInferenceResponse(
      store,
      sseResponse(new TextEncoder().encode("")),
      input({ streamed: true, requestId: "req-pre-abort" }),
      preAborted.signal,
    );
    await preOut.text();
    rows = await metadataRows(store, 2);
    expect(rows).toHaveLength(2);
    const preRow = rows.find((r) => r.requestId === "req-pre-abort");
    expect(preRow?.status).toBe(200);
    expect(preRow?.inputTokens).toBeNull();
    expect(preRow?.ttfbMs).toBeNull();
    const text = metricsRegistry.render();
    expect(text).toContain('status="200",key_label="key-a",tier="direct"} 2');
    await store.close();
  });
});

/* ==================================================================== *
 * Failure path: recordFailedMetadata
 * ==================================================================== */

describe("recordFailedMetadata", () => {
  test("logging enabled: failure row with status/error_class and null usage/ttfb + metrics once", async () => {
    const store = makeStore();
    recordFailedMetadata(
      store,
      input({
        requestId: "req-fail-1",
        failoverAttempts: 2,
        requestedEffort: "high",
        servingKeyLabel: "secondary",
      }),
      429,
      "rate_limit",
      42,
    );
    const rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.requestId).toBe("req-fail-1");
    expect(row?.status).toBe(429);
    expect(row?.errorClass).toBe("rate_limit");
    expect(row?.inputTokens).toBeNull();
    expect(row?.outputTokens).toBeNull();
    expect(row?.ttfbMs).toBeNull();
    expect(row?.latencyMs).toBe(42);
    expect(row?.failoverAttempts).toBe(2);
    expect(row?.requestedEffort).toBe("high");
    expect(row?.servingKeyLabel).toBe("secondary");
    expect(row?.respondedAt).not.toBeNull();

    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="429",key_label="key-a",tier="direct"} 1',
    );
    expect(text).toContain("ccpp_request_latency_ms_sum 42");
    expect(text).toContain("ccpp_request_latency_ms_count 1");
    expect(text).toContain(
      'ccpp_failover_attempts_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash"} 2',
    );
    expect(text).not.toContain("ccpp_tokens_input_total{");
    expect(text).toContain("ccpp_ttfb_ms_count 0");

    // Second call without errorClass/latency: nulls, no latency observation.
    recordFailedMetadata(store, input({ requestId: "req-fail-2" }), 500);
    const rows2 = await metadataRows(store, 2);
    expect(rows2).toHaveLength(2);
    const row2 = rows2.find((r) => r.requestId === "req-fail-2");
    expect(row2?.errorClass).toBeNull();
    expect(row2?.latencyMs).toBeNull();
    expect(metricsRegistry.render()).toContain("ccpp_request_latency_ms_count 1");
    await store.close();
  });

  test("failed request carries key_label and derives virtual tier; ttfb is absent", () => {
    recordFailedMetadata(
      undefined,
      input({
        requestId: "req-fail-tier",
        callerKeyLabel: "caller-fail",
        modelRequested: "virtual.anthropic.global.opus-like",
        modelServed: undefined,
        provider: "deepseek",
      }),
      503,
      "network",
      12,
    );
    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_requests_total{provider="deepseek",model="virtual.anthropic.global.opus-like",status="503",key_label="caller-fail",tier="opus-like"} 1',
    );
    expect(text).toContain("ccpp_ttfb_ms_count 0");
  });

  test("store undefined / logging disabled: metrics once, no persistence", async () => {
    recordFailedMetadata(
      undefined,
      input({
        requestId: "req-nostore",
        provider: undefined,
        modelServed: undefined,
        modelRequested: DEEPSEEK_MODEL,
      }),
      400,
      null,
      5,
    );
    recordFailedMetadata(
      undefined,
      input({
        requestId: "req-nolabel",
        provider: undefined,
        modelServed: undefined,
        modelRequested: "bare-model",
      }),
      503,
      null,
      1,
    );
    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="400",key_label="key-a",tier="direct"} 1',
    );
    expect(text).toContain(
      'ccpp_requests_total{provider="unknown",model="bare-model",status="503",key_label="key-a",tier="direct"} 1',
    );

    const disabled = new LogStore(logConfig({ enabled: false }), { writerMode: "inline" });
    recordFailedMetadata(disabled, input({ requestId: "req-disabled" }), 502, "network", 10);
    expect(
      (await disabled.listRequestMetadata({ days: 7, limit: 100, offset: 0 })).rows,
    ).toHaveLength(0);
    expect(metricsRegistry.render()).toContain('status="502",key_label="key-a",tier="direct"} 1');
    await disabled.close();
  });
});

/* ==================================================================== *
 * Logging disabled: observation still active (metrics), no SQLite row
 * ==================================================================== */

describe("logging disabled", () => {
  test("success: no metadata row, but request/tokens/ttfb metrics recorded once", async () => {
    const disabled = new LogStore(logConfig({ enabled: false }), { writerMode: "inline" });
    const bytes = new TextEncoder().encode(readFixtureText("anthropic-stream.sse"));
    const out = observeInferenceResponse(
      disabled,
      sseResponse(bytes, 2),
      input({ streamed: true, requestId: "req-off" }),
    );
    await out.text();
    expect(
      (await disabled.listRequestMetadata({ days: 7, limit: 100, offset: 0 })).rows,
    ).toHaveLength(0);
    const text = metricsRegistry.render();
    expect(text).toContain(
      'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="200",key_label="key-a",tier="direct"} 1',
    );
    expect(text).toContain(
      'ccpp_tokens_input_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="key-a",tier="direct"} 19',
    );
    expect(text).toContain("ccpp_ttfb_ms_count 1");
    await disabled.close();
  });
});

/* ==================================================================== *
 * Capture integration — one tee feeds both turn capture and metadata
 * ==================================================================== */

describe("capture integration (single tee)", () => {
  test("capture on SSE: client bytes identical, capture/metadata called once, metrics once", async () => {
    const rec = emptyRec();
    const store = countingStore(rec);
    const fixture = readFixtureText("anthropic-stream.sse");
    const bytes = new TextEncoder().encode(fixture);
    const out = observeInferenceResponse(
      store,
      sseResponse(bytes, 3),
      input({
        streamed: true,
        requestId: "req-cap-sse",
        capture: captureCtx({
          promptSurface: computePromptSurface({ system: "s", tools: [], messages: [] }),
        }),
      }),
    );
    expect(await out.text()).toBe(fixture);
    await waitFor(() => rec.turnCalls === 1);
    expect(rec.turnCalls).toBe(1);
    expect(rec.systemPrompts).toBe(1);
    expect(rec.metaCalls).toBe(1);
    expect(rec.metas).toHaveLength(1);
    expect(rec.metas[0]?.inputTokens).toBe(19);
    expect(rec.metas[0]?.outputTokens).toBe(7);
    expect(rec.turns).toHaveLength(1);
    expect(rec.turns[0]?.streamed).toBe(true);
    expect(rec.turns[0]?.usage.inputTokens).toBe(19);
    expect(rec.turns[0]?.usage.outputTokens).toBe(7);
    expect(rec.turns[0]?.usage.cacheCreationTokens).toBe(0);
    expect(rec.prompts).toHaveLength(0);
    const text = metricsRegistry.render();
    expect(text).toContain('status="200",key_label="key-a",tier="direct"} 1');
    expect(text).toContain("ccpp_ttfb_ms_count 1");
    expect(text).toContain("ccpp_request_latency_ms_count 1");
  });

  test("capture on JSON: one metadata row + one turn, metrics once", async () => {
    const store = makeStore({
      capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
    });
    const body = readFixtureText("anthropic-text.json");
    const out = observeInferenceResponse(
      store,
      jsonResponse(body),
      input({
        requestId: "req-cap-json",
        capture: captureCtx({
          promptSurface: computePromptSurface({ system: "s", tools: [], messages: [] }),
        }),
      }),
    );
    expect(await out.text()).toBe(body);
    const rows = await metadataRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.inputTokens).toBe(19);
    await waitFor(() => false, 20);
    await store.flush();
    const sessions = await store.listSessions();
    expect(sessions).toHaveLength(1);
    const turns = await store.listTurns(sessions[0]?.id ?? "");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.inputTokens).toBe(19);
    const text = metricsRegistry.render();
    expect(text).toContain('status="200",key_label="key-a",tier="direct"} 1');
    expect(text.split("\n").find((l) => l.startsWith("ccpp_tokens_input_total{"))).toContain(
      "} 19",
    );
    await store.close();
  });

  test("capture on with chatTurns off still records the prompt surface (prompt library only)", async () => {
    const rec = emptyRec();
    const store = countingStore(rec, { capturesTurns: false });
    const surface = computePromptSurface({
      system: "You are helpful.",
      tools: [],
      messages: [{ role: "user", content: "hi" }],
    });
    const out = observeInferenceResponse(
      store,
      jsonResponse(readFixtureText("anthropic-text.json")),
      input({
        requestId: "req-cap-prompt",
        capture: captureCtx({ promptSurface: surface }),
      }),
    );
    await out.text();
    expect(rec.prompts.map((p) => p.hash)).toEqual([surface.hash]);
    await waitFor(() => rec.metaCalls === 1);
    expect(rec.turnCalls).toBe(0);
    expect(rec.metaCalls).toBe(1);
    expect(metricsRegistry.render()).toContain('status="200",key_label="key-a",tier="direct"} 1');
  });

  test("capture failures are logged, never reject or disturb metadata/metrics", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const rec = emptyRec();
      const store = countingStore(rec, { throwOnSystemPrompt: true });
      const sseOut = observeInferenceResponse(
        store,
        sseResponse(new TextEncoder().encode(readFixtureText("anthropic-stream.sse"))),
        input({ streamed: true, requestId: "req-cap-fail-sse", capture: captureCtx() }),
      );
      await sseOut.text();
      const jsonOut = observeInferenceResponse(
        store,
        jsonResponse(readFixtureText("anthropic-text.json")),
        input({ requestId: "req-cap-fail-json", capture: captureCtx() }),
      );
      await jsonOut.text();
      await waitFor(() => warn.mock.calls.some((c) => String(c[0]).includes("log capture failed")));
      await waitFor(() => rec.metaCalls === 2);
      expect(rec.metaCalls).toBe(2);
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes("log capture failed (streaming)")),
      ).toBe(true);
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes("log capture failed (non-streaming)")),
      ).toBe(true);
      expect(metricsRegistry.render()).toContain('status="200",key_label="key-a",tier="direct"} 2');
    } finally {
      warn.mockRestore();
    }
  });
});

/* ==================================================================== *
 * Server dispatch integration
 * ==================================================================== */

describe("server dispatch metadata (single metrics owner)", () => {
  test("DeepSeek wire ccpp_reasoning_effort xhigh → requestedEffort xhigh / effectiveEffort max", async () => {
    const config = serverConfig();
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const mock = installFetchMock({
      text: readFixtureText("deepseek-effort-max.json"),
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await handler(
        post(
          "/v1/messages",
          {
            model: DEEPSEEK_MODEL,
            max_tokens: 64,
            messages: [{ role: "user", content: "hi" }],
            ccpp_reasoning_effort: "xhigh",
          },
          KEY,
          { "x-claude-code-session-id": "sess-meta-1" },
        ),
      );
      expect(res.status).toBe(200);
      await res.json();
      const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect(sent.reasoning_effort).toBe("max");

      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row?.callerKeyLabel).toBe("caller-a");
      expect(row?.sessionId).toBe("sess-meta-1");
      expect(row?.modelRequested).toBe(DEEPSEEK_MODEL);
      expect(row?.modelServed).toBe(DEEPSEEK_MODEL);
      expect(row?.provider).toBe("deepseek");
      expect(row?.backend).toBe("anthropic");
      expect(row?.translationPath).toBe("passthrough");
      expect(row?.tier).toBeNull();
      expect(row?.status).toBe(200);
      expect(row?.errorClass).toBeNull();
      expect(row?.requestedEffort).toBe("xhigh");
      expect(row?.effectiveEffort).toBe("max");
      expect(row?.inputTokens).toBe(37);
      expect(row?.outputTokens).toBe(15);
      expect(row?.cacheReadTokens).toBe(0);
      expect(row?.cacheCreationTokens).toBe(0);
      expect(row?.thinkingTokens).toBe(13);
      expect(typeof row?.estimatedInputTokens).toBe("number");
      expect(row?.estimatedInputTokens ?? 0).toBeGreaterThan(0);
      expect(row?.exactInputTokens).toBeNull();
      expect(typeof row?.ttfbMs).toBe("number");
      expect(typeof row?.latencyMs).toBe("number");
      expect(row?.failoverAttempts).toBe(0);
      expect(row?.streamed).toBe(false);

      const text = metricsRegistry.render();
      expect(text).toContain(
        'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="200",key_label="caller-a",tier="direct"} 1',
      );
      expect(text).toContain(
        'ccpp_tokens_input_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="caller-a",tier="direct"} 37',
      );
      expect(text).toContain("ccpp_ttfb_ms_count 1");
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("virtual tier dispatch records the tier name and caller key label on /metrics", async () => {
    const config = serverConfig({
      virtualModels: { "opus-like": [DEEPSEEK_MODEL] },
    });
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const mock = installFetchMock({
      text: readFixtureText("anthropic-text.json"),
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await handler(
        post(
          "/v1/messages",
          {
            model: "virtual.anthropic.global.opus-like",
            max_tokens: 16,
            messages: [{ role: "user", content: "hi" }],
          },
          KEY,
          { "x-claude-code-session-id": "sess-tier-metrics" },
        ),
      );
      expect(res.status).toBe(200);
      await res.json();
      const rows = await metadataRows(store);
      expect(rows[0]?.tier).toBe("opus-like");
      expect(rows[0]?.callerKeyLabel).toBe("caller-a");
      const text = metricsRegistry.render();
      expect(text).toContain(
        'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="200",key_label="caller-a",tier="opus-like"} 1',
      );
      expect(text).toContain(
        'ccpp_tokens_input_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",key_label="caller-a",tier="opus-like"} 19',
      );
      expect(text).toContain("ccpp_ttfb_ms_count 1");
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("near-limit exact count threads exactInputTokens + estimatedInputTokens into metadata", async () => {
    const body = {
      model: DEEPSEEK_MODEL,
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    };
    const estimate = estimateInputTokensFromBytes(
      new TextEncoder().encode(JSON.stringify(body)).byteLength,
    );
    const config = serverConfig({
      keys: [{ label: "limited", key: KEY, contextWindowTokens: estimate }],
    });
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const mock = installFetchMock([
      { json: { input_tokens: estimate }, headers: { "content-type": "application/json" } },
      {
        text: readFixtureText("anthropic-text.json"),
        headers: { "content-type": "application/json" },
      },
    ]);
    try {
      const res = await handler(post("/v1/messages", body));
      expect(res.status).toBe(200);
      await res.json();
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.exactInputTokens).toBe(estimate);
      expect(typeof rows[0]?.estimatedInputTokens).toBe("number");
      expect(rows[0]?.callerKeyLabel).toBe("limited");
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("server capture-on streaming: bytes identical, one metadata row, one turn, metrics once", async () => {
    const config = serverConfig({
      logging: { capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false } },
    });
    const store = makeStore({
      capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
    });
    const handler = createDualHandler(() => runtimeFor(config, store));
    const fixture = readFixtureText("anthropic-stream.sse");
    const mock = installFetchMock({
      stream: new TextEncoder().encode(fixture),
      chunks: 3,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
    try {
      const res = await handler(
        post(
          "/v1/messages",
          {
            model: DEEPSEEK_MODEL,
            max_tokens: 64,
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          },
          KEY,
          { "x-claude-code-session-id": "sess-srv-stream" },
        ),
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(fixture);
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.streamed).toBe(true);
      expect(rows[0]?.inputTokens).toBe(19);
      expect(rows[0]?.outputTokens).toBe(7);
      for (let i = 0; i < 200; i++) {
        await store.flush();
        if ((await store.listTurns("sess-srv-stream")).length >= 1) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const turns = await store.listTurns("sess-srv-stream");
      expect(turns).toHaveLength(1);
      const text = metricsRegistry.render();
      expect(text).toContain(
        'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="200",key_label="caller-a",tier="direct"} 1',
      );
      expect(text.split("\n").find((l) => l.startsWith("ccpp_tokens_input_total{"))).toContain(
        "} 19",
      );
      expect(text).toContain("ccpp_ttfb_ms_count 1");
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("/api/chat uses the matched admin key label as caller_key_label", async () => {
    const config = serverConfig();
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const mock = installFetchMock({
      text: readFixtureText("deepseek-effort-max.json"),
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await handler(
        post(
          "/api/chat",
          {
            model: DEEPSEEK_MODEL,
            max_tokens: 64,
            messages: [{ role: "user", content: "hi" }],
          },
          ADMIN_KEY,
          { "x-ccpp-csrf": "1" },
        ),
      );
      expect(res.status).toBe(200);
      await res.json();
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.callerKeyLabel).toBe("admin-a");
      expect(rows[0]?.sessionId).toBe("chat-ui");
      expect(rows[0]?.modelRequested).toBe(DEEPSEEK_MODEL);
      expect(rows[0]?.translationPath).toBe("passthrough");
      expect(rows[0]?.status).toBe(200);
      expect(metricsRegistry.render()).toContain(
        'status="200",key_label="admin-a",tier="direct"} 1',
      );
    } finally {
      mock.restore();
      await store.close();
    }
  });
});

describe("server dispatch failures — status/error_class mapping + metrics once", () => {
  test("429 upstream: failure row rate_limit, null usage/ttfb, metrics once", async () => {
    const config = serverConfig();
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const mock = installFetchMock({ status: 429, text: "rate limited" });
    try {
      const res = await handler(
        post("/v1/messages", {
          model: DEEPSEEK_MODEL,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      expect(res.status).toBe(429);
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe(429);
      expect(rows[0]?.errorClass).toBe("rate_limit");
      expect(rows[0]?.inputTokens).toBeNull();
      expect(rows[0]?.ttfbMs).toBeNull();
      expect(rows[0]?.modelRequested).toBe(DEEPSEEK_MODEL);
      expect(typeof rows[0]?.latencyMs).toBe("number");
      const text = metricsRegistry.render();
      expect(text).toContain(
        'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="429",key_label="caller-a",tier="direct"} 1',
      );
      expect(text).not.toContain("ccpp_tokens_input_total{");
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("429 cooldown (all keys benched): second request ProviderCooldownError recorded once", async () => {
    const config = serverConfig();
    const store = makeStore();
    const cooldown = new CredentialCooldownStore();
    const handler = createDualHandler(() => runtimeFor(config, store, cooldown));
    const mock = installFetchMock({ status: 429, text: "rate limited" });
    try {
      const body = {
        model: DEEPSEEK_MODEL,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      };
      const first = await handler(post("/v1/messages", body));
      expect(first.status).toBe(429);
      const second = await handler(post("/v1/messages", body));
      expect(second.status).toBe(429);
      const rows = await metadataRows(store, 2);
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.status === 429 && r.errorClass === "rate_limit")).toBe(true);
      const text = metricsRegistry.render();
      expect(text).toContain(
        'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="429",key_label="caller-a",tier="direct"} 2',
      );
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("413 key limit: context_overflow, metrics once, no upstream fetch", async () => {
    const config = serverConfig({
      keys: [{ label: "limited", key: KEY, contextWindowTokens: 1 }],
    });
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const body = {
      model: DEEPSEEK_MODEL,
      max_tokens: 16,
      messages: [{ role: "user", content: "hi there" }],
    };
    const rawEstimate = estimateInputTokensFromBytes(
      new TextEncoder().encode(JSON.stringify(body)).byteLength,
    );
    const mock = installFetchMock({ status: 200, text: "{}" });
    try {
      const res = await handler(post("/v1/messages", body));
      expect(res.status).toBe(413);
      expect(mock.requests).toHaveLength(0);
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe(413);
      expect(rows[0]?.errorClass).toBe("context_overflow");
      expect(rows[0]?.callerKeyLabel).toBe("limited");
      // Carry-over fix (Task 5.5): the canonical requested model is recorded
      // before key-limit enforcement, so the pre-routing failure row is
      // attributed to the requested model rather than "unknown".
      expect(rows[0]?.modelRequested).toBe(DEEPSEEK_MODEL);
      // The raw inbound estimate is threaded into the pre-routing failure row.
      expect(rows[0]?.estimatedInputTokens).toBe(rawEstimate);
      expect(rows[0]?.inputTokens).toBeNull();
      const rendered = metricsRegistry.render();
      expect(rendered).toContain(
        'ccpp_requests_total{provider="deepseek",model="deepseek.anthropic.global.deepseek-flash",status="413",key_label="limited",tier="direct"} 1',
      );
      // Exactly one request observation for the failed dispatch.
      expect(rendered.split("\n").filter((l) => l.startsWith("ccpp_requests_total{"))).toHaveLength(
        1,
      );
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("504 timeout and 502 unreachable map to network", async () => {
    const config = serverConfig();
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const body = {
      model: DEEPSEEK_MODEL,
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    };
    const timeoutMock = installFetchMock({ error: UPSTREAM_HEADER_TIMEOUT_MESSAGE });
    try {
      const res = await handler(post("/v1/messages", body));
      expect(res.status).toBe(504);
    } finally {
      timeoutMock.restore();
    }
    const refusedMock = installFetchMock({ error: "connect ECONNREFUSED 127.0.0.1:443" });
    try {
      const res = await handler(post("/v1/messages", body));
      expect(res.status).toBe(502);
    } finally {
      refusedMock.restore();
    }
    const rows = await metadataRows(store, 2);
    expect(rows).toHaveLength(2);
    const byStatus = new Map(rows.map((r) => [r.status, r]));
    expect(byStatus.get(504)?.errorClass).toBe("network");
    expect(byStatus.get(502)?.errorClass).toBe("network");
    const text = metricsRegistry.render();
    expect(text).toContain('status="504",key_label="caller-a",tier="direct"} 1');
    expect(text).toContain('status="502",key_label="caller-a",tier="direct"} 1');
    await store.close();
  });

  test("400 invalid effort: BadRequest recorded with null error_class and model context", async () => {
    const config = serverConfig();
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const mock = installFetchMock({ status: 200, text: "{}" });
    try {
      const res = await handler(
        post("/v1/messages", {
          model: DEEPSEEK_MODEL,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
          ccpp_reasoning_effort: "bogus",
        }),
      );
      expect(res.status).toBe(400);
      expect(mock.requests).toHaveLength(0);
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe(400);
      expect(rows[0]?.errorClass).toBeNull();
      expect(rows[0]?.modelRequested).toBe(DEEPSEEK_MODEL);
      expect(metricsRegistry.render()).toContain(
        'status="400",key_label="caller-a",tier="direct"} 1',
      );
    } finally {
      mock.restore();
      await store.close();
    }
  });

  test("non-thrown error Response (chat disabled 404) recorded once", async () => {
    const config = serverConfig({ chatEnabled: false });
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    try {
      const res = await handler(
        post(
          "/api/chat",
          {
            model: DEEPSEEK_MODEL,
            max_tokens: 16,
            messages: [{ role: "user", content: "hi" }],
          },
          ADMIN_KEY,
          { "x-ccpp-csrf": "1" },
        ),
      );
      expect(res.status).toBe(404);
      const rows = await metadataRows(store);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe(404);
      expect(rows[0]?.errorClass).toBeNull();
      expect(metricsRegistry.render()).toContain(
        'status="404",key_label="admin-a",tier="direct"} 1',
      );
    } finally {
      await store.close();
    }
  });

  test("auth 401 on /v1/messages: metrics once, no persisted row; non-inference routes untouched", async () => {
    const config = serverConfig();
    const store = makeStore();
    const handler = createDualHandler(() => runtimeFor(config, store));
    const unauth = await handler(
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: DEEPSEEK_MODEL,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );
    expect(unauth.status).toBe(401);
    const rows = await metadataRows(store, 0);
    expect(rows).toHaveLength(0);
    expect(metricsRegistry.render()).toContain(
      'ccpp_requests_total{provider="unknown",model="unknown",status="401",key_label="unknown",tier="direct"} 1',
    );

    // Non-inference route: no request metric and no metadata row.
    resetMetricsRegistryForTests();
    const models = await handler(
      new Request("http://localhost/v1/models", {
        headers: { authorization: `Bearer ${KEY}` },
      }),
    );
    expect(models.status).toBe(200);
    expect(metricsRegistry.render()).not.toContain("ccpp_requests_total{");
    expect(await metadataRows(store, 0)).toHaveLength(0);
    await store.close();
  });
});
