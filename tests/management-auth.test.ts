/**
 * Auth regression tests for the split inference/admin surfaces (Task 2.3).
 *
 * Every management API route (config, logs, chat, metrics, /status.json) MUST
 * reject missing credentials AND the inference key (401), and be reachable with
 * a valid ADMIN key. Inference routes (/v1/messages, /v1/messages/count_tokens,
 * /v1/models, /v1/tiers) reject the admin key. The public HTML shells and the
 * /api/hello probe stay open (no secrets embedded; the browser attaches the
 * admin key on the subsequent same-origin API fetch).
 *
 * Also asserts the credential-redaction contract: an authenticated
 * /api/config/auth response never contains the raw minted SigV4 token.
 *
 * Drives the exported createFetchHandler with a stubbed Runtime — no Bun.serve,
 * no live discovery.
 */
import { describe, expect, test } from "bun:test";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";

const INFERENCE_KEY = "ccpp-test-inference-key";
const ADMIN_KEY = "ccpp-test-admin-key";

function makeConfig(): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [{ label: "client", key: INFERENCE_KEY }] },
    admin: { port: 8788, keys: [{ label: "owner", key: ADMIN_KEY }] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      bedrock: {
        // long-term key path -> describeAuth reports it (no minting), keeping
        // the test hermetic (no AWS calls).
        credential: "long-term-secret-key-value",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
      deepseek: {
        type: "anthropic",
        credential: "sk-deepseek-secret",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        countTokens: true,
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    },
    logging: { enabled: false, dir: "./logs", systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: true },
  });
}

/** Minimal Runtime stub: empty catalog, disabled log store. */
function makeRuntime(config: ProxyConfig): Runtime {
  const emptyCatalog = { models: [] as never[], sources: [] as never[] };
  const runtime = {
    config,
    tokenProvider: async () => "unused-in-these-tests",
    catalogManager: { current: () => emptyCatalog, stop: () => {} },
    logStore: { isEnabled: () => false, captureActive: () => false },
  };
  // Structural stub — only the members touched by the routes under test exist.
  return runtime as unknown as Runtime;
}

function adminHandler() {
  const runtime = makeRuntime(makeConfig());
  return createFetchHandler(
    () => runtime,
    async () => undefined,
    "admin",
  );
}

function inferenceHandler() {
  const runtime = makeRuntime(makeConfig());
  return createFetchHandler(
    () => runtime,
    async () => undefined,
    "inference",
  );
}

function req(
  method: string,
  path: string,
  key?: string,
  extra: Record<string, string> = {},
): Request {
  const headers: Record<string, string> = { ...extra };
  if (key !== undefined) headers.authorization = `Bearer ${key}`;
  return new Request(`http://localhost${path}`, { method, headers });
}

const MANAGEMENT_GET = [
  "/api/config",
  "/api/config/status",
  "/api/providers/status",
  "/api/config/auth",
  "/api/logs/system",
  "/api/logs/sessions",
  "/api/logs/export/system",
  "/api/logs/export/sessions?range=all",
  "/api/logs/system/deadbeef",
  "/api/logs/sessions/some-session",
  "/metrics",
  "/status.json",
];

describe("management surface requires the ADMIN key (never the inference key)", () => {
  test("every management GET returns 401 without a key or with the inference key", async () => {
    const h = adminHandler();
    for (const path of MANAGEMENT_GET) {
      expect((await h(req("GET", path))).status, `${path} unauth`).toBe(401);
      expect((await h(req("GET", path, INFERENCE_KEY))).status, `${path} inference`).toBe(401);
    }
  });

  test("POST /api/config returns 401 without a key or with the inference key", async () => {
    const h = adminHandler();
    for (const key of [undefined, INFERENCE_KEY]) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (key !== undefined) headers.authorization = `Bearer ${key}`;
      const res = await h(
        new Request("http://localhost/api/config", {
          method: "POST",
          headers,
          body: "{}",
        }),
      );
      expect(res.status).toBe(401);
    }
  });

  test("POST /api/chat returns 401 without a key or with the inference key", async () => {
    const h = adminHandler();
    for (const key of [undefined, INFERENCE_KEY]) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (key !== undefined) headers.authorization = `Bearer ${key}`;
      const res = await h(
        new Request("http://localhost/api/chat", {
          method: "POST",
          headers,
          body: JSON.stringify({ model: "x", messages: [] }),
        }),
      );
      expect(res.status).toBe(401);
    }
  });

  test("management GETs are reachable (not 401) with the admin key", async () => {
    const h = adminHandler();
    for (const path of [
      "/api/config",
      "/api/config/status",
      "/api/providers/status",
      "/api/config/auth",
      "/status.json",
      "/metrics",
    ]) {
      const res = await h(req("GET", path, ADMIN_KEY));
      expect(res.status, path).not.toBe(401);
    }
  });
});

describe("inference surface requires the INFERENCE key (never the admin key)", () => {
  test("/v1/models, /v1/tiers, messages and count_tokens reject missing/admin keys", async () => {
    const h = inferenceHandler();
    for (const path of ["/v1/models", "/v1/tiers"]) {
      expect((await h(req("GET", path))).status, path).toBe(401);
      expect((await h(req("GET", path, ADMIN_KEY))).status, path).toBe(401);
      expect((await h(req("GET", path, INFERENCE_KEY))).status, path).toBe(200);
    }
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const mk = (key?: string) =>
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(key !== undefined ? { authorization: `Bearer ${key}` } : {}),
          },
          body: "{}",
        });
      expect((await h(mk())).status, path).toBe(401);
      expect((await h(mk(ADMIN_KEY))).status, path).toBe(401);
      // Inference key passes auth (invalid body -> 400).
      expect((await h(mk(INFERENCE_KEY))).status, path).toBe(400);
    }
  });
});

describe("public surface stays open without a key", () => {
  test("admin HTML shells and /api/hello are not 401", async () => {
    const h = adminHandler();
    for (const path of ["/", "/config", "/logs", "/chat", "/providers"]) {
      expect((await h(req("GET", path))).status, path).not.toBe(401);
    }
    expect((await h(req("HEAD", "/api/hello"))).status).toBe(204);
    expect((await h(req("GET", "/api/hello"))).status).toBe(200);
  });

  test("/status.json and /v1/models are closed without a key on every listener", async () => {
    expect((await adminHandler()(req("GET", "/status.json"))).status).toBe(401);
    expect((await inferenceHandler()(req("GET", "/v1/models"))).status).toBe(401);
    expect((await inferenceHandler()(req("GET", "/status.json"))).status).toBe(404);
  });
});

describe("credential redaction (Task 1)", () => {
  test("/api/config/auth never leaks a raw minted SigV4 token", async () => {
    const h = adminHandler();
    const res = await h(req("GET", "/api/config/auth", ADMIN_KEY));
    expect(res.status).toBe(200);
    const body = await res.text();
    // The minted short-lived token is prefixed 'bedrock-api-key-'; it must never
    // appear in the auth response (metadata only).
    expect(body.includes("bedrock-api-key-")).toBe(false);
  });
});

describe("CSRF protection on POST /api/config (Task 33)", () => {
  test("authenticated POST without the CSRF header is rejected (401)", async () => {
    const h = adminHandler();
    const res = await h(
      new Request("http://localhost/api/config", {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(401);
  });

  test("authenticated POST with the CSRF header passes the gate (not 401)", async () => {
    const h = adminHandler();
    const res = await h(
      new Request("http://localhost/api/config", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          "content-type": "application/json",
          "x-ccpp-csrf": "1",
        },
        body: "{}",
      }),
    );
    // reloadRuntime is a no-op stub here, so the gated handler returns 200.
    expect(res.status).not.toBe(401);
  });

  test("a cross-origin Origin header is rejected even with key + CSRF header", async () => {
    const h = adminHandler();
    const res = await h(
      new Request("http://localhost/api/config", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          "content-type": "application/json",
          "x-ccpp-csrf": "1",
          origin: "https://evil.example",
        },
        body: "{}",
      }),
    );
    expect(res.status).toBe(401);
  });
});

describe("CSRF protection on POST /api/chat (Task 3)", () => {
  test("authenticated POST without the CSRF header is rejected (401)", async () => {
    const h = adminHandler();
    const res = await h(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "x", messages: [] }),
      }),
    );
    expect(res.status).toBe(401);
  });

  test("authenticated POST with the CSRF header passes the CSRF gate (not 401)", async () => {
    const h = adminHandler();
    const res = await h(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          "content-type": "application/json",
          "x-ccpp-csrf": "1",
        },
        body: JSON.stringify({ model: "x", messages: [] }),
      }),
    );
    // Passes auth + CSRF; downstream routing/inference may fail on the stub
    // catalog, but the request is no longer rejected at the CSRF gate.
    expect(res.status).not.toBe(401);
  });
});

describe("Content-Security-Policy on HTML pages (Task 33)", () => {
  test("served HTML shells carry a CSP header", async () => {
    const h = adminHandler();
    for (const path of ["/", "/config", "/logs"]) {
      const res = await h(new Request(`http://localhost${path}`, { method: "GET" }));
      expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });
});
