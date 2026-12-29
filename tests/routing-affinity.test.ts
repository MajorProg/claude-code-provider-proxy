/**
 * Session-sticky affinity + experiment arms + context-window guard
 * (docs/VIRTUAL_MODELS.md) — hermetic unit + engine tests.
 *
 * Store/hash/arm selection are unit-tested directly; ordering + recording
 * are tested through the REAL failover engine with an injected `exec`
 * (the pattern failover.test.ts uses for bedrock edge cases) and end-to-end
 * through `createFetchHandler` with sequenced fetch mocks (the only mocked
 * boundary, exactly like failover.test.ts).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type ProxyConfig, serializeConfig, validateConfig } from "../src/config.ts";
import { PayloadTooLargeError, UpstreamError } from "../src/errors.ts";
import {
  CredentialCooldownStore,
  estimateInputTokensFromBytes,
  executeWithFailover,
} from "../src/failover.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog } from "../src/model/catalog.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";
import {
  experimentArmBucket,
  OPTIMIZER_ARM_SCOPE,
  SessionAffinityStore,
  selectExperimentArm,
  selectOptimizerArm,
} from "../src/session-affinity.ts";
import { type FetchMock, installFetchMock } from "./helpers/fetch-mock.ts";

const KEY = "ccpp-affinity-key";
const ZAI_CANDIDATE = "zai.anthropic.global.glm-5.3";
const ALI_CANDIDATE = "alibaba.anthropic.global.qwen3-max";
const TIER = "virtual.anthropic.global.sonnet-like";

interface ConfigExtras {
  readonly stickySessions?: boolean;
  readonly experiments?: Record<string, Record<string, number>>;
  readonly zaiContextWindows?: { pattern: string; tokens: number }[];
  readonly aliContextWindows?: { pattern: string; tokens: number }[];
}

function makeConfig(extras: ConfigExtras = {}): ProxyConfig {
  return validateConfig({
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
        credentials: [
          { credential: "primary-key", label: "primary" },
          { credential: "secondary-key", label: "secondary" },
        ],
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/anthropic",
        countTokens: true,
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
        ...(extras.zaiContextWindows ? { contextWindows: extras.zaiContextWindows } : {}),
      },
      alibaba: {
        type: "anthropic",
        credential: "alibaba-key",
        auth: "x-api-key",
        baseUrl: "https://dashscope-intl.aliyuncs.com/apps/anthropic",
        countTokens: true,
        modelsUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
        ...(extras.aliContextWindows ? { contextWindows: extras.aliContextWindows } : {}),
      },
    },
    virtualModels: { "sonnet-like": [ZAI_CANDIDATE, ALI_CANDIDATE] },
    ...(extras.stickySessions !== undefined ? { stickySessions: extras.stickySessions } : {}),
    ...(extras.experiments ? { experiments: extras.experiments } : {}),
    logging: { enabled: false },
    chatPage: { enabled: false },
  });
}

/**
 * Run ONE engine request with an injected exec: providers in `failProviders`
 * throw a failover-eligible 401; everyone else serves. Returns the outcome
 * and the per-attempt provider order actually tried.
 */
async function runEngine(
  config: ProxyConfig,
  opts: {
    readonly sessionId?: string;
    readonly store?: SessionAffinityStore;
    readonly cooldownStore?: CredentialCooldownStore;
    readonly estimatedInputTokens?: number;
    readonly failProviders?: ReadonlySet<string>;
    readonly canonicalId?: string;
  } = {},
): Promise<{ servedModel: string; order: string[]; attempts: number }> {
  const order: string[] = [];
  const outcome = await executeWithFailover({
    config,
    catalog: new Catalog([]),
    tokenProvider: null,
    canonicalId: parseCanonicalId(opts.canonicalId ?? TIER),
    ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    ...(opts.store !== undefined ? { sessionAffinityStore: opts.store } : {}),
    ...(opts.cooldownStore !== undefined ? { cooldownStore: opts.cooldownStore } : {}),
    ...(opts.estimatedInputTokens !== undefined
      ? { estimatedInputTokens: opts.estimatedInputTokens }
      : {}),
    exec: async ({ target }) => {
      order.push(target.provider);
      if (opts.failProviders?.has(target.provider)) {
        throw new UpstreamError(401, "Upstream 401", { upstreamBody: "{}" });
      }
      return new Response("ok", { status: 200 });
    },
  });
  return { servedModel: outcome.servedModel, order, attempts: outcome.attempts };
}

// ── SessionAffinityStore ──────────────────────────────────────────────────────

describe("SessionAffinityStore", () => {
  test("record/get round-trips per (sessionId, tier); sessions and tiers are independent", () => {
    const store = new SessionAffinityStore();
    store.record("s1", "sonnet-like", ALI_CANDIDATE);
    expect(store.get("s1", "sonnet-like")).toBe(ALI_CANDIDATE);
    expect(store.get("s1", "opus-like")).toBeUndefined();
    expect(store.get("s2", "sonnet-like")).toBeUndefined();
    store.record("s1", "sonnet-like", ZAI_CANDIDATE);
    expect(store.get("s1", "sonnet-like")).toBe(ZAI_CANDIDATE);
    expect(store.size).toBe(1);
    store.clear();
    expect(store.size).toBe(0);
    expect(store.get("s1", "sonnet-like")).toBeUndefined();
  });

  test("TTL expiry via the injectable clock", () => {
    let now = 1_000_000;
    const store = new SessionAffinityStore({ now: () => now, ttlMs: 1000 });
    store.record("s1", "t", ALI_CANDIDATE);
    now += 999;
    expect(store.get("s1", "t")).toBe(ALI_CANDIDATE);
    now += 2; // past the 1000ms TTL (anchored at the serve, get does not extend it)
    expect(store.get("s1", "t")).toBeUndefined();
  });

  test("LRU eviction at maxEntries; a get refreshes recency", () => {
    const store = new SessionAffinityStore({ maxEntries: 2 });
    store.record("a", "t", "cand-a");
    store.record("b", "t", "cand-b");
    expect(store.get("a", "t")).toBe("cand-a"); // a now most-recent
    store.record("c", "t", "cand-c"); // evicts b (least recent)
    expect(store.get("b", "t")).toBeUndefined();
    expect(store.get("a", "t")).toBe("cand-a");
    expect(store.get("c", "t")).toBe("cand-c");
    expect(store.size).toBe(2);
  });
});

// ── Hash + experiment arms ────────────────────────────────────────────────────

describe("experimentArmBucket + selectExperimentArm", () => {
  test("keyed HMAC bucket: deterministic per salt, 32-bit range, varies with the salt", () => {
    const a1 = experimentArmBucket("sonnet-like", "sess-1", "salt-a");
    const a2 = experimentArmBucket("sonnet-like", "sess-1", "salt-a");
    expect(a1).toBe(a2);
    expect(Number.isInteger(a1)).toBe(true);
    expect(a1).toBeGreaterThanOrEqual(0);
    expect(a1).toBeLessThanOrEqual(0xffffffff);
    // The salt is the HMAC key: a different salt gives a different mapping
    // (so a client that does not know the key cannot predict/force the arm).
    let differences = 0;
    for (let i = 0; i < 20; i++) {
      const s = `sess-salt-${i}`;
      if (
        experimentArmBucket("sonnet-like", s, "salt-a") !==
        experimentArmBucket("sonnet-like", s, "salt-b")
      ) {
        differences++;
      }
    }
    expect(differences).toBeGreaterThan(0);
    // selectExperimentArm's optional salt is the same key.
    const weights = { [ZAI_CANDIDATE]: 1, [ALI_CANDIDATE]: 1 };
    const candidates = [ZAI_CANDIDATE, ALI_CANDIDATE];
    expect(selectExperimentArm("t", "s", candidates, weights, "k")).toBe(
      selectExperimentArm("t", "s", candidates, weights, "k"),
    );
  });

  test("deterministic: same (tier, sessionId) always picks the same arm", () => {
    const weights = { [ZAI_CANDIDATE]: 1, [ALI_CANDIDATE]: 1 };
    const candidates = [ZAI_CANDIDATE, ALI_CANDIDATE];
    for (let i = 0; i < 50; i++) {
      const s = `sess-${i}`;
      const first = selectExperimentArm("sonnet-like", s, candidates, weights);
      for (let r = 0; r < 5; r++) {
        expect(selectExperimentArm("sonnet-like", s, candidates, weights)).toBe(first);
      }
    }
  });

  test("distribution over many sessions tracks the weights (3:1 ≈ 75/25)", () => {
    const weights = { [ZAI_CANDIDATE]: 3, [ALI_CANDIDATE]: 1 };
    const candidates = [ZAI_CANDIDATE, ALI_CANDIDATE];
    const n = 4000;
    let zai = 0;
    for (let i = 0; i < n; i++) {
      if (
        selectExperimentArm("sonnet-like", `session-${i}`, candidates, weights) === ZAI_CANDIDATE
      ) {
        zai++;
      }
    }
    const share = zai / n;
    expect(share).toBeGreaterThan(0.68);
    expect(share).toBeLessThan(0.82);
  });

  test("zero weights never arm; no positive weight ⇒ undefined", () => {
    const candidates = [ZAI_CANDIDATE, ALI_CANDIDATE];
    for (let i = 0; i < 100; i++) {
      expect(
        selectExperimentArm("t", `s-${i}`, candidates, { [ZAI_CANDIDATE]: 0, [ALI_CANDIDATE]: 2 }),
      ).toBe(ALI_CANDIDATE);
    }
    expect(selectExperimentArm("t", "s", candidates, { [ZAI_CANDIDATE]: 0 })).toBeUndefined();
    expect(selectExperimentArm("t", "s", candidates, {})).toBeUndefined();
  });
});

describe("selectOptimizerArm (token-optimizer A/B arm)", () => {
  test("deterministic per (session, salt); reuses the keyed bucket under its own scope", () => {
    const a1 = selectOptimizerArm("sess-1", 1, 1, "salt-a");
    expect(selectOptimizerArm("sess-1", 1, 1, "salt-a")).toBe(a1);
    // The SAME HMAC machinery as the tier arms, over the namespaced scope —
    // so a (tier, session) experiment and the optimizer experiment can never
    // share a bucket input.
    const expected = selectExperimentArm(
      OPTIMIZER_ARM_SCOPE,
      "sess-1",
      ["active", "control"],
      {
        active: 1,
        control: 1,
      },
      "salt-a",
    );
    expect(a1).toBe(expected === "control" ? "control" : "active");
    expect(OPTIMIZER_ARM_SCOPE).not.toBe("sonnet-like");
    expect(
      selectExperimentArm(
        OPTIMIZER_ARM_SCOPE,
        "sess-1",
        ["active", "control"],
        {
          active: 1,
          control: 1,
        },
        "salt-a",
      ),
    ).toBe(
      experimentArmBucket(OPTIMIZER_ARM_SCOPE, "sess-1", "salt-a") % 2 === 0 ? "active" : "control",
    );
  });

  test("no session id ⇒ active (chat page / header-less clients never land in control)", () => {
    expect(selectOptimizerArm(undefined, 1, 1)).toBe("active");
    expect(selectOptimizerArm("", 0, 99)).toBe("active");
  });

  test("no experiment (0/0 or absent) ⇒ active for every session; all-zero falls back to active", () => {
    for (let i = 0; i < 50; i++) {
      expect(selectOptimizerArm(`s-${i}`, 0, 0, "k")).toBe("active");
    }
  });

  test("zero-weight rules: a zero control weight never arms control; a zero active weight is always control", () => {
    for (let i = 0; i < 100; i++) {
      expect(selectOptimizerArm(`s-${i}`, 5, 0, "k")).toBe("active");
      expect(selectOptimizerArm(`s-${i}`, 0, 5, "k")).toBe("control");
    }
  });

  test("distribution over many sessions tracks the weights (3:1 ≈ 75/25)", () => {
    const n = 4000;
    let control = 0;
    for (let i = 0; i < n; i++) {
      if (selectOptimizerArm(`session-${i}`, 3, 1, "salt-dist") === "control") control++;
    }
    const share = control / n;
    expect(share).toBeGreaterThan(0.18);
    expect(share).toBeLessThan(0.32);
  });

  test("the salt re-keys the assignment (unpredictable without it)", () => {
    let differences = 0;
    for (let i = 0; i < 20; i++) {
      if (
        selectOptimizerArm(`s-${i}`, 1, 1, "salt-a") !==
        selectOptimizerArm(`s-${i}`, 1, 1, "salt-b")
      ) {
        differences++;
      }
    }
    expect(differences).toBeGreaterThan(0);
  });
});

// ── Engine: sticky ordering ───────────────────────────────────────────────────

describe("sticky affinity in the failover engine", () => {
  test("success records the pin; the next request of the session tries it FIRST, failover intact", async () => {
    const store = new SessionAffinityStore();
    const config = makeConfig();
    // Request 1: zai keys 401 → alibaba serves; pin = alibaba candidate.
    const r1 = await runEngine(config, {
      sessionId: "sess-1",
      store,
      failProviders: new Set(["zai"]),
    });
    expect(r1.servedModel).toBe(ALI_CANDIDATE);
    expect(r1.order).toEqual(["zai", "zai", "alibaba"]);
    expect(store.get("sess-1", "sonnet-like")).toBe(ALI_CANDIDATE);

    // Request 2 (same session): pinned candidate first — serves on attempt 1.
    const r2 = await runEngine(config, { sessionId: "sess-1", store });
    expect(r2.order).toEqual(["alibaba"]);
    expect(r2.attempts).toBe(1);

    // Request 3 (same session): pinned candidate now fails → full fallback
    // behind it (zai serves), and the pin moves to zai.
    const r3 = await runEngine(config, {
      sessionId: "sess-1",
      store,
      failProviders: new Set(["alibaba"]),
    });
    expect(r3.order).toEqual(["alibaba", "zai"]);
    expect(r3.servedModel).toBe(ZAI_CANDIDATE);
    expect(store.get("sess-1", "sonnet-like")).toBe(ZAI_CANDIDATE);
  });

  test("a fully-cooled pin is ignored (cooldowns are never bypassed)", async () => {
    const store = new SessionAffinityStore();
    store.record("sess-1", "sonnet-like", ZAI_CANDIDATE);
    const cooldown = new CredentialCooldownStore();
    cooldown.mark("zai", "primary");
    cooldown.mark("zai", "secondary");
    const r = await runEngine(makeConfig(), {
      sessionId: "sess-1",
      store,
      cooldownStore: cooldown,
    });
    expect(r.order).toEqual(["alibaba"]); // zai skipped by cooldown, not attempted
    cooldown.clear();
  });

  test("stickySessions: false — no recording, no reordering (byte-identical to today)", async () => {
    const store = new SessionAffinityStore();
    const config = makeConfig({ stickySessions: false });
    const r1 = await runEngine(config, {
      sessionId: "sess-1",
      store,
      failProviders: new Set(["zai"]),
    });
    expect(r1.servedModel).toBe(ALI_CANDIDATE);
    expect(store.size).toBe(0); // never recorded
    // Even a pre-existing pin is ignored when sticky is off.
    store.record("sess-1", "sonnet-like", ALI_CANDIDATE);
    const r2 = await runEngine(config, { sessionId: "sess-1", store });
    expect(r2.order).toEqual(["zai"]); // config order, primary first
  });

  test("no session id — no pin, configured order (byte-identical to today)", async () => {
    const store = new SessionAffinityStore();
    const config = makeConfig();
    const r1 = await runEngine(config, { store, failProviders: new Set(["zai"]) });
    expect(r1.servedModel).toBe(ALI_CANDIDATE);
    expect(store.size).toBe(0);
    const r2 = await runEngine(config, { store });
    expect(r2.order).toEqual(["zai"]);
  });

  test("non-virtual ids never record a pin", async () => {
    const store = new SessionAffinityStore();
    const r = await runEngine(makeConfig(), {
      sessionId: "sess-1",
      store,
      canonicalId: ZAI_CANDIDATE,
    });
    expect(r.servedModel).toBe(ZAI_CANDIDATE);
    expect(store.size).toBe(0);
  });
});

// ── Engine: experiment arms ───────────────────────────────────────────────────

describe("experiment arms in the failover engine", () => {
  const weights = { [ZAI_CANDIDATE]: 1, [ALI_CANDIDATE]: 1 };
  const candidates = [ZAI_CANDIDATE, ALI_CANDIDATE];

  function sessionArmed(candidate: string): string {
    for (let i = 0; i < 500; i++) {
      const s = `exp-${i}`;
      if (selectExperimentArm("sonnet-like", s, candidates, weights) === candidate) return s;
    }
    throw new Error(`no session armed to ${candidate} in 500 tries`);
  }

  test("the arm candidate is ordered first; failover still reaches the fallback when it fails pre-stream", async () => {
    const config = makeConfig({ experiments: { "sonnet-like": weights } });
    const sessionId = sessionArmed(ALI_CANDIDATE);
    const r = await runEngine(config, {
      sessionId,
      failProviders: new Set(["alibaba"]),
    });
    // Arm (alibaba) burns first, then the configured fallback (zai) serves.
    expect(r.order).toEqual(["alibaba", "zai"]);
    expect(r.servedModel).toBe(ZAI_CANDIDATE);
  });

  test("without a session id there is no split — configured order", async () => {
    const config = makeConfig({ experiments: { "sonnet-like": weights } });
    const r = await runEngine(config);
    expect(r.order).toEqual(["zai"]);
  });

  test("a sticky pin beats the experiment arm (session sticks to what served)", async () => {
    const config = makeConfig({ experiments: { "sonnet-like": weights } });
    const store = new SessionAffinityStore();
    const sessionId = sessionArmed(ALI_CANDIDATE); // arm = alibaba…
    store.record(sessionId, "sonnet-like", ZAI_CANDIDATE); // …but pin = zai
    const r = await runEngine(config, { sessionId, store });
    expect(r.order).toEqual(["zai"]); // pin first, arm not consulted
  });

  test("sticky naturally pins a session to its arm after the first serve", async () => {
    const config = makeConfig({ experiments: { "sonnet-like": weights } });
    const store = new SessionAffinityStore();
    const sessionId = sessionArmed(ALI_CANDIDATE);
    const r1 = await runEngine(config, { sessionId, store });
    expect(r1.servedModel).toBe(ALI_CANDIDATE); // arm served
    expect(store.get(sessionId, "sonnet-like")).toBe(ALI_CANDIDATE);
    const r2 = await runEngine(config, { sessionId, store });
    expect(r2.order).toEqual(["alibaba"]);
  });
});

// ── Engine: context-window guard ──────────────────────────────────────────────

describe("context-window guard in the failover engine", () => {
  test("estimateInputTokensFromBytes: ceil(bytes/2 × 1.1) — the calibrated shared estimate", () => {
    expect(estimateInputTokensFromBytes(0)).toBe(0);
    // 4,000 bytes: the OLD bytes/4 ruler said 1,100; calibrated at 2 bytes/token
    // (production JSON/code/base64 traffic measures ~1.85–2.2) it is 2,200 —
    // ~2.2x, the undercount the Opus review flagged for the optimizer threshold.
    expect(estimateInputTokensFromBytes(4000)).toBe(2200);
    expect(estimateInputTokensFromBytes(1)).toBe(1);
    expect(estimateInputTokensFromBytes(200_000)).toBe(110_000); // exact, no FP drift
    // The documented default threshold (150k) trips at ~273 KB of request JSON.
    expect(estimateInputTokensFromBytes(272_727)).toBeLessThanOrEqual(150_000);
    expect(estimateInputTokensFromBytes(272_728)).toBeGreaterThan(150_000);
  });

  test("a candidate whose window is below the estimate is skipped; the next serves", async () => {
    const config = makeConfig({
      zaiContextWindows: [{ pattern: "glm-5.3", tokens: 1000 }],
    });
    const r = await runEngine(config, { estimatedInputTokens: 5000 });
    expect(r.order).toEqual(["alibaba"]); // zai never attempted
    expect(r.servedModel).toBe(ALI_CANDIDATE);
  });

  test("without an estimate the guard is inert (classic behavior)", async () => {
    const config = makeConfig({
      zaiContextWindows: [{ pattern: "glm-5.3", tokens: 1000 }],
    });
    const r = await runEngine(config);
    expect(r.order).toEqual(["zai"]);
  });

  test("when NO candidate fits, a clean 413 naming the estimate (no attempt burned)", async () => {
    const config = makeConfig({
      zaiContextWindows: [{ pattern: "glm-5.3", tokens: 1000 }],
      aliContextWindows: [{ pattern: "qwen3-max", tokens: 2000 }],
    });
    let calls = 0;
    await expect(
      executeWithFailover({
        config,
        catalog: new Catalog([]),
        tokenProvider: null,
        canonicalId: parseCanonicalId(TIER),
        estimatedInputTokens: 5000,
        exec: async () => {
          calls++;
          return new Response("ok", { status: 200 });
        },
      }),
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
    await expect(
      executeWithFailover({
        config,
        catalog: new Catalog([]),
        tokenProvider: null,
        canonicalId: parseCanonicalId(TIER),
        estimatedInputTokens: 5000,
        exec: async () => new Response("ok", { status: 200 }),
      }),
    ).rejects.toThrow(/~5000 tokens/);
    expect(calls).toBe(0);
  });
});

// ── Server-level stickiness (real handler, fetch-mocked edge) ─────────────────

describe("session stickiness via createFetchHandler", () => {
  const ANTHROPIC_OK = {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "OK" }],
    usage: { input_tokens: 3, output_tokens: 1 },
  };

  function affinityHandler(config: ProxyConfig, store: SessionAffinityStore) {
    const runtime = {
      config,
      tokenProvider: null,
      catalogManager: { current: () => new Catalog([]), stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
      cooldownStore: new CredentialCooldownStore(),
      sessionAffinityStore: store,
    } as unknown as Runtime;
    return createFetchHandler(
      () => runtime,
      async () => undefined,
      "inference",
    );
  }

  function post(sessionId?: string): Request {
    const headers: Record<string, string> = {
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
    };
    if (sessionId !== undefined) headers["x-claude-code-session-id"] = sessionId;
    return new Request("http://localhost/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: TIER,
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
  }

  test("same session sticks to the serving candidate; a new session starts from primary", async () => {
    const store = new SessionAffinityStore();
    const handle = affinityHandler(makeConfig(), store);

    // Request 1 (sess-1): both zai keys 401 → alibaba serves → pin recorded.
    let mock: FetchMock = installFetchMock([
      { status: 401, json: {} },
      { status: 401, json: {} },
      { status: 200, json: ANTHROPIC_OK },
    ]);
    try {
      const res = await handle(post("sess-1"));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(3);
    } finally {
      mock.restore();
    }
    expect(store.get("sess-1", "sonnet-like")).toBe(ALI_CANDIDATE);

    // Request 2 (sess-1): pinned alibaba first — one fetch, alibaba origin.
    mock = installFetchMock([{ status: 200, json: ANTHROPIC_OK }]);
    try {
      const res = await handle(post("sess-1"));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.url).toContain("dashscope-intl.aliyuncs.com");
    } finally {
      mock.restore();
    }

    // Request 3 (sess-2): no pin — primary candidate first again.
    mock = installFetchMock([{ status: 200, json: ANTHROPIC_OK }]);
    try {
      const res = await handle(post("sess-2"));
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]?.url).toContain("api.z.ai");
    } finally {
      mock.restore();
    }

    // Request 4 (no header): primary first, nothing recorded.
    const before = store.size;
    mock = installFetchMock([{ status: 200, json: ANTHROPIC_OK }]);
    try {
      const res = await handle(post());
      expect(res.status).toBe(200);
      expect(mock.requests[0]?.url).toContain("api.z.ai");
    } finally {
      mock.restore();
    }
    expect(store.size).toBe(before);
  });

  test("stickySessions: false over HTTP — primary is retried every request", async () => {
    const store = new SessionAffinityStore();
    const handle = affinityHandler(makeConfig({ stickySessions: false }), store);
    let mock: FetchMock = installFetchMock([
      { status: 401, json: {} },
      { status: 401, json: {} },
      { status: 200, json: ANTHROPIC_OK },
    ]);
    try {
      await handle(post("sess-1"));
    } finally {
      mock.restore();
    }
    mock = installFetchMock([{ status: 200, json: ANTHROPIC_OK }]);
    try {
      const res = await handle(post("sess-1"));
      expect(res.status).toBe(200);
      expect(mock.requests[0]?.url).toContain("api.z.ai"); // primary again
    } finally {
      mock.restore();
    }
    expect(store.size).toBe(0);
  });
});

// ── Config: stickySessions / experiments / contextWindows ─────────────────────

function rawBase(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
        credential: "zai-key",
        auth: "bearer",
        baseUrl: "https://api.z.ai/api/anthropic",
        countTokens: true,
        modelsUrl: "https://api.z.ai/api/paas/v4/models",
      },
    },
    virtualModels: { "sonnet-like": [ZAI_CANDIDATE, ALI_CANDIDATE] },
    logging: { enabled: false },
    chatPage: { enabled: false },
    ...extra,
  };
}

describe("config: stickySessions", () => {
  test("absent ⇒ true; false ⇒ false; non-boolean fails fast", () => {
    expect(validateConfig(rawBase()).stickySessions).toBe(true);
    expect(validateConfig(rawBase({ stickySessions: true })).stickySessions).toBe(true);
    expect(validateConfig(rawBase({ stickySessions: false })).stickySessions).toBe(false);
    expect(() => validateConfig(rawBase({ stickySessions: "yes" }))).toThrow(
      /stickySessions must be a boolean/,
    );
  });

  test("serialize: false is written, default-true is omitted (byte-identical round-trip)", () => {
    const off = serializeConfig(validateConfig(rawBase({ stickySessions: false })));
    expect(off.stickySessions).toBe(false);
    const on = serializeConfig(validateConfig(rawBase({ stickySessions: true })));
    expect("stickySessions" in on).toBe(false);
    const absent = serializeConfig(validateConfig(rawBase()));
    expect("stickySessions" in absent).toBe(false);
    expect(validateConfig(off).stickySessions).toBe(false);
  });
});

describe("config: experiments", () => {
  test("valid weights kept verbatim (incl. zero) and round-trip through serialize", () => {
    const experiments = {
      "sonnet-like": { [ZAI_CANDIDATE]: 3, [ALI_CANDIDATE]: 0 },
    };
    const cfg = validateConfig(rawBase({ experiments }));
    expect(cfg.experiments).toEqual(experiments);
    const out = serializeConfig(cfg);
    expect(out.experiments).toEqual(experiments);
    expect(validateConfig(out).experiments).toEqual(experiments);
  });

  test("unknown tier / unknown candidate / invalid weight are dropped, not fatal", () => {
    const cfg = validateConfig(
      rawBase({
        experiments: {
          "no-such-tier": { [ZAI_CANDIDATE]: 1 },
          "sonnet-like": {
            [ZAI_CANDIDATE]: 2,
            "bogus.anthropic.global.nope": 5, // not a tier candidate
            [ALI_CANDIDATE]: -1, // invalid weight
          },
        },
      }),
    );
    expect(cfg.experiments).toEqual({ "sonnet-like": { [ZAI_CANDIDATE]: 2 } });
  });

  test("a tier with no positive weight is dropped entirely", () => {
    const cfg = validateConfig(
      rawBase({ experiments: { "sonnet-like": { [ZAI_CANDIDATE]: 0, [ALI_CANDIDATE]: 0 } } }),
    );
    expect(cfg.experiments).toBeUndefined();
  });

  test("structural type errors fail fast (non-object block, non-number weight)", () => {
    expect(() => validateConfig(rawBase({ experiments: [] }))).toThrow(
      /experiments must be an object/,
    );
    expect(() =>
      validateConfig(rawBase({ experiments: { "sonnet-like": { [ZAI_CANDIDATE]: "3" } } })),
    ).toThrow(/must be a number/);
  });

  test("dropped entries surface as load warnings through loadConfig", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccpp-exp-"));
    try {
      const path = join(dir, "config.local.jsonc");
      writeFileSync(
        path,
        JSON.stringify(
          rawBase({
            experiments: {
              "no-such-tier": { [ZAI_CANDIDATE]: 1 },
              "sonnet-like": { [ZAI_CANDIDATE]: 1, [ALI_CANDIDATE]: 1.5 },
            },
          }),
        ),
      );
      const cfg = await loadConfig(path, {});
      expect(cfg.experiments).toEqual({ "sonnet-like": { [ZAI_CANDIDATE]: 1 } });
      const warnings = cfg.loadWarnings ?? [];
      expect(warnings.some((w) => w.includes("no-such-tier"))).toBe(true);
      expect(warnings.some((w) => w.includes(ALI_CANDIDATE))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("config: contextWindows", () => {
  function rawWithWindows(rules: unknown) {
    const raw = rawBase();
    const providers = raw.providers as Record<string, Record<string, unknown>>;
    const zai = providers.zai as Record<string, unknown>;
    zai.contextWindows = rules;
    return raw;
  }

  test("valid rules kept and round-trip verbatim", () => {
    const rules = [{ pattern: "^glm-5\\.3", tokens: 128000 }];
    const cfg = validateConfig(rawWithWindows(rules));
    expect(cfg.providers.external.zai?.contextWindows).toEqual(rules);
    const out = serializeConfig(cfg);
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers.zai?.contextWindows).toEqual(rules);
    expect(validateConfig(out).providers.external.zai?.contextWindows).toEqual(rules);
  });

  test("bad RegExp / non-positive tokens / wrong shapes fail fast", () => {
    expect(() => validateConfig(rawWithWindows([{ pattern: "([", tokens: 10 }]))).toThrow(
      /not a valid RegExp/,
    );
    expect(() => validateConfig(rawWithWindows([{ pattern: "x", tokens: 0 }]))).toThrow(
      /positive integer/,
    );
    expect(() => validateConfig(rawWithWindows([{ pattern: "x", tokens: 1.5 }]))).toThrow(
      /positive integer/,
    );
    expect(() => validateConfig(rawWithWindows("nope"))).toThrow(/must be an array/);
    expect(() => validateConfig(rawWithWindows([{ tokens: 10 }]))).toThrow(/pattern/);
  });

  test("absent contextWindows stays absent (no guard, no serialize churn)", () => {
    const cfg = validateConfig(rawBase());
    expect(cfg.providers.external.zai?.contextWindows).toBeUndefined();
    const out = serializeConfig(cfg);
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect("contextWindows" in (providers.zai ?? {})).toBe(false);
  });
});
