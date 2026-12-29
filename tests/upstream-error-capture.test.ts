/**
 * Upstream-error capture (src/logging/upstream-errors.ts + the server hook +
 * the LogStore wiring). Opt-in (`logging.capture.upstreamErrors`, default OFF):
 * a surfaced UpstreamError is persisted as a self-describing JSON file under
 * `<logging.dir>/upstream-errors/<YYYY-MM-DD>/` so a future fixture capture can
 * record REAL provider error bodies (z.ai 1310/1313/1210/1261, …) instead of
 * hand-authored payloads.
 *
 * Covered here:
 *   - the redaction + context sanitizers keep credentials out of the file;
 *   - a capture lands as JSON with status/body/context/serving-LABEL;
 *   - the body is truncated at the cap and the per-day + retention bounds hold;
 *   - write failures are swallowed (logging never breaks the response path);
 *   - the LogStore wiring is a no-op when the flag is off;
 *   - the server error path records a capture WITHOUT ever reading headers.
 *
 * Hermetic: temp directories only, mocked fetch only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoggingConfig } from "../src/config.ts";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { PayloadTooLargeError, UpstreamError } from "../src/errors.ts";
import { LogStore } from "../src/logging/log-store.ts";
import {
  MAX_BODY_BYTES,
  redactSecrets,
  sanitizeContext,
  UpstreamErrorCapture,
  type UpstreamErrorRecord,
} from "../src/logging/upstream-errors.ts";
import { Catalog, type DiscoveredModel } from "../src/model/catalog.ts";
import { createFetchHandler, noteUpstreamError, type Runtime } from "../src/server.ts";
import { installFetchMock } from "./helpers/fetch-mock.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccpp-upstream-errors-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function err(
  status: number,
  over: {
    body?: string;
    message?: string;
    context?: Record<string, unknown>;
    errorClass?: string;
  } = {},
): UpstreamError {
  return new UpstreamError(status, over.message ?? `Upstream ${status}`, {
    ...(over.body !== undefined ? { upstreamBody: over.body } : {}),
    ...(over.context !== undefined ? { context: over.context } : {}),
    ...(over.errorClass !== undefined ? { upstreamErrorClass: over.errorClass } : {}),
  });
}

/** List capture files in the capture root (recursing the one day directory). */
function capturedFiles(captureRoot: string): string[] {
  if (!existsSync(captureRoot)) return [];
  const out: string[] = [];
  for (const day of readdirSync(captureRoot)) {
    const dayDir = join(captureRoot, day);
    for (const f of readdirSync(dayDir)) out.push(join(day, f));
  }
  return out;
}

describe("redactSecrets + sanitizeContext", () => {
  test("redacts userinfo and sensitive query values, leaving other text", () => {
    expect(
      redactSecrets("https://user:secret@host.example/v1?api_key=ABC&q=1&token=XYZ&fine=ok"),
    ).toBe("https://[redacted]@host.example/v1?api_key=[redacted]&q=1&token=[redacted]&fine=ok");
  });

  test("keeps scalar context entries (redacted + capped), drops objects and undefined", () => {
    const ctx = sanitizeContext({
      route: "mantle",
      model: "glm-5.3",
      code: 1210,
      retry: false,
      nil: null,
      nested: { secret: "x" },
      dropped: undefined,
      url: "https://u:p@host/x?key=K",
    });
    expect(ctx).toEqual({
      route: "mantle",
      model: "glm-5.3",
      code: 1210,
      retry: false,
      nil: null,
      url: "https://[redacted]@host/x?key=[redacted]",
    });
  });

  test("an undefined context sanitizes to an empty record", () => {
    expect(sanitizeContext(undefined)).toEqual({});
  });
});

describe("UpstreamErrorCapture: bounds, retention and best-effort writes", () => {
  function captureDir(): string {
    return join(root, "upstream-errors");
  }

  test("a record lands as self-describing JSON with the body, status and LABEL-only serving key", async () => {
    const cap = new UpstreamErrorCapture({ dir: captureDir(), maxFilesPerDay: 10 });
    cap.record(
      err(400, {
        body: '{"error":{"code":"1261","message":"Prompt too long"}}',
        context: { route: "mantle", model: "glm-5.3" },
        errorClass: "context_overflow",
      }),
      {
        requestId: "req-1",
        path: "/v1/messages",
        route: "mantle",
        provider: "zai",
        servingKey: "zai/secondary",
      },
    );
    await cap.flush();

    const files = capturedFiles(captureDir());
    expect(files).toHaveLength(1);
    const raw = readFileSync(join(captureDir(), files[0] ?? ""), "utf8");
    const rec = JSON.parse(raw) as UpstreamErrorRecord;
    expect(rec.status).toBe(400);
    expect(rec.errorClass).toBe("context_overflow");
    expect(rec.route).toBe("mantle");
    expect(rec.provider).toBe("zai");
    expect(rec.servingKey).toBe("zai/secondary");
    expect(rec.requestId).toBe("req-1");
    expect(rec.bodyTruncated).toBe(false);
    expect(rec.body).toContain("1261");
    await cap.close();
  });

  test("the body is truncated at the cap (with bodyTruncated set)", async () => {
    const cap = new UpstreamErrorCapture({
      dir: captureDir(),
      maxBodyBytes: 32,
      maxFilesPerDay: 10,
    });
    cap.record(err(502, { body: "x".repeat(100) }));
    await cap.flush();
    const f = capturedFiles(captureDir())[0] ?? "";
    const rec = JSON.parse(readFileSync(join(captureDir(), f), "utf8")) as UpstreamErrorRecord;
    expect(rec.bodyTruncated).toBe(true);
    expect(rec.body).toHaveLength(32);
    await cap.close();
  });

  test("the per-day cap is enforced and seeded from disk", async () => {
    const cap = new UpstreamErrorCapture({ dir: captureDir(), maxFilesPerDay: 2 });
    cap.record(err(400));
    cap.record(err(401));
    cap.record(err(403));
    await cap.flush();
    expect(capturedFiles(captureDir())).toHaveLength(2);
    await cap.close();

    // A fresh capture over the SAME day re-seeds the count from disk: still capped.
    const again = new UpstreamErrorCapture({ dir: captureDir(), maxFilesPerDay: 2 });
    again.record(err(500));
    await again.flush();
    expect(capturedFiles(captureDir())).toHaveLength(2);
    await again.close();
  });

  test("retention prunes old day directories on the first capture of a day", async () => {
    const old = join(captureDir(), "2000-01-01");
    const kept = join(captureDir(), "2099-01-01");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "stale.json"), "{}");
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, "future.json"), "{}");

    const cap = new UpstreamErrorCapture({
      dir: captureDir(),
      retentionDays: 1,
      maxFilesPerDay: 10,
    });
    cap.record(err(400));
    await cap.flush();

    expect(existsSync(old)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    await cap.close();
  });

  test("a write failure is swallowed (flush resolves; the chain never rejects)", async () => {
    // Occupy the day directory path with a FILE so mkdir fails for every capture.
    const day = new Date().toISOString().slice(0, 10);
    const capRoot = captureDir();
    mkdirSync(capRoot, { recursive: true });
    writeFileSync(join(capRoot, day), "not a directory");
    const cap = new UpstreamErrorCapture({ dir: capRoot, maxFilesPerDay: 10 });
    cap.record(err(500, { body: "boom" }));
    await expect(cap.flush()).resolves.toBeUndefined();
    await expect(cap.close()).resolves.toBeUndefined();
  });

  test("a body-write failure is cleaned up and rethrown into the chain (best-effort)", async () => {
    // A read-only day directory lets the day seed succeed but writeFile fail,
    // exercising the tmp-cleanup + rethrow branch inside #writeOne.
    const day = new Date().toISOString().slice(0, 10);
    const capRoot = captureDir();
    const dayDir = join(capRoot, day);
    mkdirSync(dayDir, { recursive: true });
    chmodSync(dayDir, 0o555);
    try {
      const cap = new UpstreamErrorCapture({ dir: capRoot, maxFilesPerDay: 10 });
      cap.record(err(500, { body: "boom" }));
      await expect(cap.flush()).resolves.toBeUndefined();
    } finally {
      chmodSync(dayDir, 0o755);
    }
  });

  test("record after close is a no-op", async () => {
    const cap = new UpstreamErrorCapture({ dir: captureDir(), maxFilesPerDay: 10 });
    await cap.close();
    cap.record(err(400));
    await cap.flush();
    expect(capturedFiles(captureDir())).toHaveLength(0);
  });
});

describe("LogStore.captureUpstreamError wiring", () => {
  function logConfig(over: Partial<LoggingConfig> = {}): LoggingConfig {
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
      ...over,
    };
  }

  test("off by default: captureUpstreamError writes nothing", async () => {
    const s = new LogStore(logConfig(), { writerMode: "inline" });
    s.captureUpstreamError(err(400, { body: "x" }), {});
    await s.flush();
    await s.close();
    expect(existsSync(join(root, "upstream-errors"))).toBe(false);
  });

  test("enabled: a captured error lands under <logging.dir>/upstream-errors", async () => {
    const s = new LogStore(
      logConfig({ capture: { systemPrompts: true, chatTurns: true, upstreamErrors: true } }),
      { writerMode: "inline" },
    );
    s.captureUpstreamError(err(400, { body: '{"error":{"code":"1313"}}' }), {
      requestId: "r1",
      servingKey: "zai/primary",
    });
    await s.flush();
    const dir = join(root, "upstream-errors");
    expect(existsSync(dir)).toBe(true);
    expect(capturedFiles(dir)).toHaveLength(1);
    await s.close();
  });
});

describe("server error path records an upstream capture", () => {
  const KEY = "ccpp-capture-key";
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

  function makeConfig(): ProxyConfig {
    return validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: [KEY] },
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
      logging: {
        enabled: true,
        dir: root,
        systemDir: "system",
        sessionDir: "sessions",
        capture: { systemPrompts: true, chatTurns: false, upstreamErrors: true },
      },
      chatPage: { enabled: false },
    });
  }

  function runtime(config: ProxyConfig, store: LogStore): Runtime {
    return {
      config,
      tokenProvider: async () => "test-bearer",
      catalogManager: { current: () => new Catalog([novaModel]), stop: () => {} },
      logStore: store,
    } as unknown as Runtime;
  }

  test("a relayed upstream 400 is captured (no request headers read), and the response still renders", async () => {
    const config = makeConfig();
    const store = new LogStore(config.logging, { writerMode: "inline" });
    const mock = installFetchMock({
      status: 400,
      text: '{"error":{"code":"1210","message":"bad"}}',
    });
    try {
      const handler = createFetchHandler(
        () => runtime(config, store),
        async () => undefined,
        "inference",
      );
      const res = await handler(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: {
            authorization: `Bearer ${KEY}`,
            "content-type": "application/json",
            "x-claude-code-session-id": "sess",
          },
          body: JSON.stringify({
            model: "bedrock.converse.us.amazon.nova-lite-v1:0",
            max_tokens: 64,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      );
      expect(res.status).toBe(400);
      await store.flush();

      const dir = join(root, "upstream-errors");
      const files = capturedFiles(dir);
      expect(files).toHaveLength(1);
      const rec = JSON.parse(
        readFileSync(join(dir, files[0] ?? ""), "utf8"),
      ) as UpstreamErrorRecord;
      expect(rec.status).toBe(400);
      expect(rec.body).toContain("1210");
      expect(rec.route).toContain("converse");
      // The inbound authorization header was never stored: only the status,
      // context and body are in the file.
      expect(JSON.stringify(rec)).not.toContain(KEY);
    } finally {
      mock.restore();
      await store.close();
    }
  });
});

describe("noteUpstreamError: the server-side capture hook", () => {
  interface Captured {
    err: UpstreamError;
    meta: Record<string, unknown>;
  }

  test("fills route/provider/servedModel/servingKey from the error context and serving info", () => {
    const calls: Captured[] = [];
    const store = {
      captureUpstreamError: (e: UpstreamError, m: Record<string, unknown>) => {
        calls.push({ err: e, meta: m });
      },
    };
    const e = new UpstreamError(429, "Upstream 429", {
      context: { route: "mantle", model: "glm-5.3", provider: "zai" },
      upstreamErrorClass: "rate_limit",
    });
    noteUpstreamError(
      store as never,
      e,
      {
        requestedModel: "virtual.anthropic.global.fable",
        servedModel: "glm-5.3",
        provider: "zai",
        keyLabel: "secondary",
      },
      "rid",
      "/v1/messages",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.err).toBe(e);
    expect(calls[0]?.meta).toMatchObject({
      requestId: "rid",
      path: "/v1/messages",
      route: "mantle",
      provider: "zai",
      requestedModel: "virtual.anthropic.global.fable",
      servedModel: "glm-5.3",
      servingKey: "zai/secondary",
    });
  });

  test("degrades to nulls with no context and no serving info", () => {
    const calls: Captured[] = [];
    const store = {
      captureUpstreamError: (e: UpstreamError, m: Record<string, unknown>) => {
        calls.push({ err: e, meta: m });
      },
    };
    noteUpstreamError(
      store as never,
      new UpstreamError(502, "Upstream 502"),
      undefined,
      "r2",
      "/v1/messages",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.meta).toEqual({
      requestId: "r2",
      path: "/v1/messages",
      route: null,
      provider: null,
      requestedModel: null,
      servedModel: null,
      servingKey: null,
    });
  });

  test("a non-UpstreamError and a store without the method are both ignored", () => {
    const calls: Captured[] = [];
    const store = {
      captureUpstreamError: (e: UpstreamError, m: Record<string, unknown>) => {
        calls.push({ err: e, meta: m });
      },
    };
    noteUpstreamError(store as never, new Error("not upstream"), undefined, "r", "/");
    expect(calls).toHaveLength(0);
    noteUpstreamError({} as never, new UpstreamError(500, "x"), undefined, "r", "/");
    expect(calls).toHaveLength(0);
  });

  test("unwraps a context-too-long PayloadTooLargeError cause and captures the upstream error", () => {
    const calls: Captured[] = [];
    const store = {
      captureUpstreamError: (e: UpstreamError, m: Record<string, unknown>) => {
        calls.push({ err: e, meta: m });
      },
    };
    const upstream = new UpstreamError(400, "Upstream 400", {
      upstreamBody: '{"error":{"code":"1261","message":"Prompt too long"}}',
      context: { route: "https://api.z.ai/api/anthropic/v1/messages", model: "glm-5.3" },
    });
    noteUpstreamError(
      store as never,
      new PayloadTooLargeError("Request exceeds the model's context window", { cause: upstream }),
      { requestedModel: "virtual.anthropic.global.fable", provider: "zai", keyLabel: "primary" },
      "r3",
      "/v1/messages",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.err).toBe(upstream);
    expect(calls[0]?.meta).toMatchObject({
      requestId: "r3",
      path: "/v1/messages",
      route: "https://api.z.ai/api/anthropic/v1/messages",
      provider: "zai",
      requestedModel: "virtual.anthropic.global.fable",
      servedModel: "glm-5.3",
      servingKey: "zai/primary",
    });
  });

  test("does not unwrap a PayloadTooLargeError without a context-too-long UpstreamError cause", () => {
    const calls: Captured[] = [];
    const store = {
      captureUpstreamError: (e: UpstreamError, m: Record<string, unknown>) => {
        calls.push({ err: e, meta: m });
      },
    };
    noteUpstreamError(store as never, new PayloadTooLargeError("too big"), undefined, "r", "/");
    noteUpstreamError(
      store as never,
      new PayloadTooLargeError("too big", { cause: new Error("not upstream") }),
      undefined,
      "r",
      "/",
    );
    noteUpstreamError(
      store as never,
      new PayloadTooLargeError("too big", {
        cause: new UpstreamError(400, "Upstream 400", {
          upstreamBody: '{"error":{"message":"unknown model"}}',
        }),
      }),
      undefined,
      "r",
      "/",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("MAX_BODY_BYTES", () => {
  test("the default cap is the documented 256 KiB", () => {
    expect(MAX_BODY_BYTES).toBe(256 * 1024);
  });
});
