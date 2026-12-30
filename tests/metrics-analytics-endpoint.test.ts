/**
 * `/metrics` + `/api/logs/analytics` route tests (hermetic).
 *
 * Drives the real `createFetchHandler` with a stub Runtime whose LogStore is
 * the REAL store (inline writer, temp dir) seeded through `recordTurn`, and a
 * real CredentialCooldownStore. Asserts:
 *   - both routes are management-auth gated (401 without the inbound key);
 *   - `/metrics` returns Prometheus text with the right content-type and the
 *     cooldown gauge reflects the live cooldown store;
 *   - `/api/logs/analytics` parses/clamps `days` and returns the documented
 *     bucket shape over turns written by the real writer.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggingConfig, ProxyConfig } from "../src/config.ts";
import { validateConfig } from "../src/config.ts";
import { CredentialCooldownStore } from "../src/failover.ts";
import { LogStore, type TurnRecord } from "../src/logging/log-store.ts";
import { metricsRegistry, resetMetricsRegistryForTests } from "../src/logging/metrics.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";

const KEY = "ccpp-test-inbound-key";

let root: string;
let store: LogStore;
let cooldownStore: CredentialCooldownStore;

function logConfig(): LoggingConfig {
  return {
    enabled: true,
    dir: root,
    systemDir: "system",
    sessionDir: "sessions",
    captureTimeoutMs: 120_000,
    compression: { enabled: false, minAgeMinutes: 10 },
    capture: { systemPrompts: true, chatTurns: true, upstreamErrors: false },
    retentionDays: 30,
    maxTurnBytes: 8 * 1024 * 1024,
    inFlightBudgetBytes: 256 * 1024 * 1024,
    indexFlushMs: 60_000,
    zstdLevel: 3,
  };
}

function makeConfig(): ProxyConfig {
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
        credential: "long-term-secret-key-value",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
    },
    logging: { enabled: true, dir: root, systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: true },
  });
}

function handler() {
  const config = makeConfig();
  const emptyCatalog = { models: [] as never[], sources: [] as never[] };
  const runtime = {
    config,
    tokenProvider: async () => "unused",
    catalogManager: { current: () => emptyCatalog, stop: () => {} },
    logStore: store,
    cooldownStore,
  } as unknown as Runtime;
  return createFetchHandler(
    () => runtime,
    async () => undefined,
    "admin",
  );
}

function req(path: string, withKey: boolean): Request {
  const headers: Record<string, string> = {};
  if (withKey) headers.authorization = `Bearer ${KEY}`;
  return new Request(`http://localhost${path}`, { method: "GET", headers });
}

function turn(sessionId: string, _seq: number, over: Partial<TurnRecord> = {}): TurnRecord {
  const now = new Date().toISOString();
  return {
    sessionId,
    canonicalModel: "virtual.anthropic.global.cheap",
    invocationModel: "deepseek-flash",
    modelServed: "deepseek.anthropic.global.deepseek-flash",
    backend: "anthropic",
    translationPath: "passthrough",
    streamed: false,
    systemHash: null,
    messages: [],
    responseContent: [],
    stopReason: "end_turn",
    usage: { inputTokens: 10, outputTokens: 5 },
    cacheReadTokens: 2,
    latencyMs: 100,
    telemetry: { thinkingTokens: 7, effort: "high", thinkingType: "enabled", toolUseCount: 1 },
    requestedAt: now,
    respondedAt: now,
    ...over,
  };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "ccpp-metrics-endpoint-"));
  store = new LogStore(logConfig(), { writerMode: "inline" });
  cooldownStore = new CredentialCooldownStore();
  resetMetricsRegistryForTests();
});

afterEach(async () => {
  await store.close();
  rmSync(root, { recursive: true, force: true });
});

describe("GET /metrics", () => {
  test("401 without the inbound key; 200 Prometheus text with it", async () => {
    metricsRegistry.observeTurn({
      provider: "meta",
      model: "meta.anthropic.global.muse-ember-1.1",
      status: 200,
      keyLabel: "key-a",
      tier: "haiku-like",
      inputTokens: 16,
      outputTokens: 59,
      thinkingTokens: 50,
      latencyMs: 10,
      ttfbMs: 4,
    });
    const h = handler();
    expect((await h(req("/metrics", false))).status).toBe(401);

    const res = await h(req("/metrics", true));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await res.text();
    expect(text).toContain("# TYPE ccpp_requests_total counter");
    expect(text).toContain(
      'ccpp_requests_total{provider="meta",model="meta.anthropic.global.muse-ember-1.1",status="200",key_label="key-a",tier="haiku-like"} 1',
    );
    expect(text).toContain(
      'ccpp_tokens_thinking_total{provider="meta",model="meta.anthropic.global.muse-ember-1.1",key_label="key-a",tier="haiku-like"} 50',
    );
    expect(text).toContain("ccpp_ttfb_ms_sum 4");
    expect(text).toContain("ccpp_ttfb_ms_count 1");
    expect(text).toContain("ccpp_cooldown_keys 0");
  });

  test("cooldown gauge reflects live benched keys", async () => {
    cooldownStore.mark("zai", "primary");
    const res = await handler()(req("/metrics", true));
    const text = await res.text();
    expect(text).toContain("ccpp_cooldown_keys 1");
  });
});

describe("GET /api/logs/analytics", () => {
  test("401 without key; buckets from real writer-backed turns with it", async () => {
    await store.recordTurn(turn("sess-a", 1));
    await store.recordTurn(turn("sess-a", 2));
    await store.flush();
    const h = handler();
    expect((await h(req("/api/logs/analytics?days=7", false))).status).toBe(401);

    const res = await h(req("/api/logs/analytics?days=7", true));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      days: number;
      data: Array<Record<string, unknown>>;
      optimizer: { arms: unknown[] };
    };
    expect(body.days).toBe(7);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      tier: "cheap",
      provider: "deepseek",
      requests: 2,
      inputTokens: 20,
      outputTokens: 10,
      cacheReadTokens: 4,
      thinkingTokens: 14,
      toolUseCount: 2,
      avgLatencyMs: 100,
      errors: 0,
    });
    expect(typeof body.data[0]?.day).toBe("string");
    // Additive member: the turns above carry no optimizer row (optimizer
    // disabled), so the A/B readout is present but empty — never a 404/500.
    expect(body.optimizer).toEqual({ arms: [] });
  });

  test("optimizer member: per-arm A/B readout over turns written by the real writer", async () => {
    const active = {
      arm: "active" as const,
      triggered: true,
      estimatedTokens: 160_000,
      bytesBefore: 300_000,
      bytesAfter: 240_000,
      thinkingBlocksRemoved: 2,
      toolResultsPruned: 1,
      frontier: 5,
    };
    const control = {
      arm: "control" as const,
      triggered: false,
      estimatedTokens: 160_000,
      bytesBefore: 300_000,
      bytesAfter: 300_000,
      thinkingBlocksRemoved: 0,
      toolResultsPruned: 0,
      frontier: 0,
    };
    await store.recordTurn(turn("sess-a", 1, { optimizer: active }));
    await store.recordTurn(turn("sess-b", 1, { optimizer: control }));
    await store.recordTurn(turn("sess-c", 1, { optimizer: control, cacheReadTokens: 0 }));
    await store.flush();
    const res = await handler()(req("/api/logs/analytics?days=7", true));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      optimizer: { arms: Array<Record<string, unknown>> };
    };
    expect(body.optimizer.arms).toEqual([
      {
        arm: "active",
        requests: 1,
        triggered: 1,
        pruned: 1,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        avgLatencyMs: 100,
        avgEstimatedTokens: 160_000,
        bytesBefore: 300_000,
        bytesAfter: 240_000,
        thinkingBlocksRemoved: 2,
        toolResultsPruned: 1,
      },
      {
        arm: "control",
        requests: 2,
        triggered: 0,
        pruned: 0,
        inputTokens: 20,
        outputTokens: 10,
        cacheReadTokens: 2,
        avgLatencyMs: 100,
        avgEstimatedTokens: 160_000,
        bytesBefore: 600_000,
        bytesAfter: 600_000,
        thinkingBlocksRemoved: 0,
        toolResultsPruned: 0,
      },
    ]);
  });

  test("days defaults to 7 and clamps to 1..90", async () => {
    const h = handler();
    const dflt = (await (await h(req("/api/logs/analytics", true))).json()) as { days: number };
    expect(dflt.days).toBe(7);
    const huge = (await (await h(req("/api/logs/analytics?days=9999", true))).json()) as {
      days: number;
    };
    expect(huge.days).toBe(90);
    const tiny = (await (await h(req("/api/logs/analytics?days=0", true))).json()) as {
      days: number;
    };
    expect(tiny.days).toBe(1);
    const junk = (await (await h(req("/api/logs/analytics?days=abc", true))).json()) as {
      days: number;
    };
    expect(junk.days).toBe(7);
    // An EMPTY days parameter is the default (7), not a clamped 1 (Number("") === 0).
    const empty = (await (await h(req("/api/logs/analytics?days=", true))).json()) as {
      days: number;
    };
    expect(empty.days).toBe(7);
  });
});
