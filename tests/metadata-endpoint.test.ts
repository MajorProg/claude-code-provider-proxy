/**
 * `/api/logs/metadata` admin endpoint tests (Task 5.5 / R21, R17–R20).
 *
 * Drives the real `createFetchHandler` on the admin listener with a stub
 * Runtime whose LogStore is the REAL store (inline writer, temp dir), seeded
 * through `recordRequestMetadata`:
 *   - admin auth gate (inference key rejected 401, admin key accepted);
 *   - query validation/clamping for days/limit/offset and key/tier filters;
 *   - response shape `{ days, limit, offset, rows, total, byKey }` with
 *     requested/effective effort on rows and summaries;
 *   - empty and disabled stores return an empty page/summary.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LoggingConfig, type ProxyConfig, validateConfig } from "../src/config.ts";
import { CredentialCooldownStore } from "../src/failover.ts";
import { LogStore } from "../src/logging/log-store.ts";
import type { RequestMetadataRecord } from "../src/logging/log-types.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";

const INFERENCE_KEY = "ccpp-metadata-inference-key";
const ADMIN_KEY = "ccpp-metadata-admin-key";

let root: string;
let store: LogStore;

function logConfig(over: Partial<LoggingConfig> = {}): LoggingConfig {
  return {
    enabled: true,
    dir: join(root, "logs"),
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

function makeConfig(logging: LoggingConfig): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [{ label: "inference", key: INFERENCE_KEY }] },
    admin: { port: 8788, keys: [{ label: "admin", key: ADMIN_KEY }] },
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
    logging: {
      enabled: logging.enabled,
      dir: logging.dir,
      systemDir: logging.systemDir,
      sessionDir: logging.sessionDir,
      capture: logging.capture,
      compression: logging.compression,
    },
    chatPage: { enabled: false },
  });
}

function makeHandler(targetStore: LogStore, logging: LoggingConfig) {
  const config = makeConfig(logging);
  const emptyCatalog = { models: [] as never[], sources: [] as never[] };
  const runtime = {
    config,
    tokenProvider: async () => "unused",
    catalogManager: { current: () => emptyCatalog, stop: () => {} },
    logStore: targetStore,
    cooldownStore: new CredentialCooldownStore(),
  } as unknown as Runtime;
  return createFetchHandler(
    () => runtime,
    async () => undefined,
    "admin",
  );
}

function get(path: string, key?: string): Request {
  const headers: Record<string, string> = {};
  if (key !== undefined) headers.authorization = `Bearer ${key}`;
  return new Request(`http://localhost${path}`, { method: "GET", headers });
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** ISO timestamp `minutesAgo` minutes before now (inside every default window). */
function ago(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

function record(over: Partial<RequestMetadataRecord> = {}): RequestMetadataRecord {
  return {
    requestId: "req-1",
    requestedAt: ago(10),
    callerKeyLabel: "key-a",
    modelRequested: "virtual.anthropic.global.opus-like",
    modelServed: "deepseek.anthropic.global.deepseek-flash",
    provider: "deepseek",
    backend: "anthropic",
    translationPath: "passthrough",
    tier: "opus-like",
    status: 200,
    failoverAttempts: 0,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 5,
    cacheCreationTokens: 3,
    thinkingTokens: 7,
    estimatedInputTokens: 110,
    ttfbMs: 30,
    latencyMs: 100,
    requestedEffort: "high",
    effectiveEffort: "max",
    ...over,
  };
}

/** Three rows: two for key-a/opus-like, one direct row for key-b. */
async function seed(): Promise<void> {
  store.recordRequestMetadata(
    record({ requestId: "req-a1", requestedAt: ago(30), requestedEffort: "high" }),
  );
  store.recordRequestMetadata(
    record({
      requestId: "req-a2",
      requestedAt: ago(20),
      status: 429,
      errorClass: "rate_limit",
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      thinkingTokens: null,
      ttfbMs: null,
      requestedEffort: "low",
      effectiveEffort: "low",
    }),
  );
  store.recordRequestMetadata(
    record({
      requestId: "req-b1",
      requestedAt: ago(10),
      callerKeyLabel: "key-b",
      tier: null,
      modelRequested: "deepseek.anthropic.global.deepseek-flash",
      requestedEffort: null,
      effectiveEffort: null,
    }),
  );
  await store.flush();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-metadata-endpoint-"));
  store = new LogStore(logConfig(), { writerMode: "inline" });
});

afterEach(async () => {
  await store.close();
  rmSync(root, { recursive: true, force: true });
});

interface MetadataResponse {
  days: number;
  limit: number;
  offset: number;
  rows: RequestMetadataRecord[];
  total: number;
  byKey: Array<Record<string, unknown>>;
}

describe("GET /api/logs/metadata: auth", () => {
  test("401 without a key and with the inference key; 200 with the admin key", async () => {
    await seed();
    const handler = makeHandler(store, logConfig());
    expect((await handler(get("/api/logs/metadata"))).status).toBe(401);
    expect((await handler(get("/api/logs/metadata", INFERENCE_KEY))).status).toBe(401);
    const ok = await handler(get("/api/logs/metadata", ADMIN_KEY));
    expect(ok.status).toBe(200);
    const body = await json<MetadataResponse>(ok);
    expect(body.rows).toHaveLength(3);
    expect(body.total).toBe(3);
  });
});

describe("GET /api/logs/metadata: response shape, rows and summaries", () => {
  test("returns { days, limit, offset, rows, total, byKey } with effort fields", async () => {
    await seed();
    const handler = makeHandler(store, logConfig());
    const res = await handler(get("/api/logs/metadata", ADMIN_KEY));
    expect(res.status).toBe(200);
    const body = await json<MetadataResponse>(res);
    expect(Object.keys(body).sort()).toEqual(["byKey", "days", "limit", "offset", "rows", "total"]);
    expect(body.days).toBe(7);
    expect(body.limit).toBe(500);
    expect(body.offset).toBe(0);
    expect(body.total).toBe(3);
    // Newest first (req-b1, req-a2, req-a1).
    expect(body.rows.map((r) => r.requestId)).toEqual(["req-b1", "req-a2", "req-a1"]);
    const a1 = body.rows.find((r) => r.requestId === "req-a1");
    expect(a1?.requestedEffort).toBe("high");
    expect(a1?.effectiveEffort).toBe("max");
    expect(a1?.inputTokens).toBe(100);
    expect(a1?.cacheCreationTokens).toBe(3);
    expect(a1?.estimatedInputTokens).toBe(110);
    expect(a1?.ttfbMs).toBe(30);

    const byKey = body.byKey;
    expect(byKey).toHaveLength(2);
    const bucketA = byKey.find((b) => b.keyLabel === "key-a");
    expect(bucketA).toMatchObject({
      keyLabel: "key-a",
      tier: "opus-like",
      requests: 2,
      inputTokens: 100,
      outputTokens: 20,
      errors: 1,
      requestedEffort: "high,low",
      effectiveEffort: "low,max",
    });
    const bucketB = byKey.find((b) => b.keyLabel === "key-b");
    expect(bucketB).toMatchObject({
      keyLabel: "key-b",
      tier: null,
      requests: 1,
      errors: 0,
      requestedEffort: null,
      effectiveEffort: null,
    });
  });

  test("key and tier exact filters narrow rows, total and byKey; empty values are ignored", async () => {
    await seed();
    const handler = makeHandler(store, logConfig());

    const byKeyA = await json<MetadataResponse>(
      await handler(get("/api/logs/metadata?key=key-a", ADMIN_KEY)),
    );
    expect(byKeyA.rows.map((r) => r.requestId).sort()).toEqual(["req-a1", "req-a2"]);
    expect(byKeyA.total).toBe(2);
    expect(byKeyA.byKey).toHaveLength(1);
    expect(byKeyA.byKey[0]?.keyLabel).toBe("key-a");

    const byTier = await json<MetadataResponse>(
      await handler(get("/api/logs/metadata?tier=opus-like", ADMIN_KEY)),
    );
    expect(byTier.total).toBe(2);
    expect(byTier.rows.every((r) => r.tier === "opus-like")).toBe(true);

    const both = await json<MetadataResponse>(
      await handler(get("/api/logs/metadata?key=key-a&tier=missing", ADMIN_KEY)),
    );
    expect(both.rows).toEqual([]);
    expect(both.total).toBe(0);
    expect(both.byKey).toEqual([]);

    const emptyFilters = await json<MetadataResponse>(
      await handler(get("/api/logs/metadata?key=&tier=", ADMIN_KEY)),
    );
    expect(emptyFilters.total).toBe(3);
    expect(emptyFilters.rows).toHaveLength(3);
  });
});

describe("GET /api/logs/metadata: query validation and clamping", () => {
  test("days defaults to 7 and clamps to 1..90 (floor)", async () => {
    await seed();
    const handler = makeHandler(store, logConfig());
    const cases: Array<[string, number]> = [
      ["", 7],
      ["?days=", 7],
      ["?days=abc", 7],
      ["?days=0", 1],
      ["?days=-5", 1],
      ["?days=1.9", 1],
      ["?days=30", 30],
      ["?days=1000", 90],
    ];
    for (const [query, expected] of cases) {
      const body = await json<MetadataResponse>(
        await handler(get(`/api/logs/metadata${query}`, ADMIN_KEY)),
      );
      expect(body.days).toBe(expected);
    }
  });

  test("limit defaults to 500, clamps to 1..5000, and pages with offset", async () => {
    await seed();
    const handler = makeHandler(store, logConfig());
    const cases: Array<[string, number]> = [
      ["", 500],
      ["?limit=", 500],
      ["?limit=abc", 500],
      ["?limit=0", 1],
      ["?limit=-4", 1],
      ["?limit=2", 2],
      ["?limit=99999", 5000],
    ];
    for (const [query, expected] of cases) {
      const body = await json<MetadataResponse>(
        await handler(get(`/api/logs/metadata${query}`, ADMIN_KEY)),
      );
      expect(body.limit).toBe(expected);
    }
    const page = await json<MetadataResponse>(
      await handler(get("/api/logs/metadata?limit=1&offset=1", ADMIN_KEY)),
    );
    expect(page.limit).toBe(1);
    expect(page.offset).toBe(1);
    expect(page.rows.map((r) => r.requestId)).toEqual(["req-a2"]);
    expect(page.total).toBe(3);
  });

  test("offset defaults to 0 and clamps negative/non-numeric to 0", async () => {
    await seed();
    const handler = makeHandler(store, logConfig());
    const cases: Array<[string, number]> = [
      ["", 0],
      ["?offset=", 0],
      ["?offset=abc", 0],
      ["?offset=-3", 0],
      ["?offset=2", 2],
      ["?offset=1.9", 1],
    ];
    for (const [query, expected] of cases) {
      const body = await json<MetadataResponse>(
        await handler(get(`/api/logs/metadata${query}`, ADMIN_KEY)),
      );
      expect(body.offset).toBe(expected);
    }
    const beyond = await json<MetadataResponse>(
      await handler(get("/api/logs/metadata?offset=50", ADMIN_KEY)),
    );
    expect(beyond.rows).toEqual([]);
    expect(beyond.total).toBe(3);
  });
});

describe("GET /api/logs/metadata: empty and disabled stores", () => {
  test("an enabled store with no rows returns an empty page and summary", async () => {
    const handler = makeHandler(store, logConfig());
    const body = await json<MetadataResponse>(
      await handler(get("/api/logs/metadata?days=5", ADMIN_KEY)),
    );
    expect(body).toEqual({
      days: 5,
      limit: 500,
      offset: 0,
      rows: [],
      total: 0,
      byKey: [],
    });
  });

  test("a disabled store returns an empty page and summary", async () => {
    const disabledLogging = logConfig({ enabled: false, dir: join(root, "disabled-logs") });
    const disabled = new LogStore(disabledLogging, { writerMode: "inline" });
    const handler = makeHandler(disabled, disabledLogging);
    try {
      const body = await json<MetadataResponse>(
        await handler(get("/api/logs/metadata", ADMIN_KEY)),
      );
      expect(body).toEqual({
        days: 7,
        limit: 500,
        offset: 0,
        rows: [],
        total: 0,
        byKey: [],
      });
    } finally {
      await disabled.close();
    }
  });
});
