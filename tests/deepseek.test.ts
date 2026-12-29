/**
 * DeepSeek provider tests.
 *
 * Hermetic tests (no network): router produces the correct native-Anthropic
 * passthrough target for a DeepSeek canonical id, the Anthropic header builder
 * emits x-api-key, and the real passthrough handler emits the documented
 * reasoning-effort wire body per ladder level (captured `deepseek-effort-*.json`
 * responses replayed through the fetch mock — DeepSeek flash only).
 *
 * Live tests (gated on DEEPSEEK_API_KEY): real non-streaming + streaming
 * /v1/messages round-trips, a count_tokens round-trip, per-effort-level requests
 * and thinking enabled/disabled requests against api.deepseek.com (DeepSeek
 * flash only). No mocks (AGENTS.md rule #1).
 */
import { describe, expect, test } from "bun:test";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { REASONING_EFFORT_LADDER, type ReasoningEffort } from "../src/effort.ts";
import { BadRequestError } from "../src/errors.ts";
import { buildAnthropicHeaders } from "../src/http/upstream.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog } from "../src/model/catalog.ts";
import { handlePassthroughMessages } from "../src/paths/passthrough.ts";
import { route } from "../src/router.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";
import { providerLiveEnabled } from "./helpers/live.ts";

const MODEL = "deepseek-flash";

function configWith(extraProviders: Record<string, unknown> = {}): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["test"] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      bedrock: {
        credential: "unused",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
      deepseek: {
        type: "anthropic",
        credential: "test-deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        countTokens: true,
        reasoning: { wire: "anthropic_reasoning_effort" },
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
      ...extraProviders,
    },
  });
}

const CONFIG = configWith();
const DEEPSEEK_KEY = process.env.DEEPSEEK_API_KEY;
const HDR = { get: () => null };

function deepseekRequest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "ignored",
    max_tokens: 64,
    messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
    ...extra,
  };
}

async function expectBadRequest(promise: Promise<unknown>): Promise<BadRequestError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(BadRequestError);
  return caught as BadRequestError;
}

describe("DeepSeek routing (unit)", () => {
  test("native-Anthropic passthrough target from baseUrl", () => {
    const id = parseCanonicalId(`deepseek.anthropic.global.${MODEL}`);
    const t = route(CONFIG, new Catalog([]), id);
    expect(t.provider).toBe("deepseek");
    expect(t.backend).toBe("anthropic");
    expect(t.translationPath).toBe("passthrough");
    expect(t.isAnthropic).toBe(true);
    expect(t.origin).toBe("https://api.deepseek.com/anthropic");
    expect(t.path).toBe("https://api.deepseek.com/anthropic/v1/messages");
    expect(t.streamPath).toBe("https://api.deepseek.com/anthropic/v1/messages");
    // countTokens: true in config -> a count_tokens path is exposed.
    expect(t.countTokensPath).toBe("https://api.deepseek.com/anthropic/v1/messages/count_tokens");
    // The native model id is sent verbatim (no profile resolution).
    expect(t.invocationId).toBe(MODEL);
    // Resolved reasoning capability rides the target.
    expect(t.reasoning?.wire).toBe("anthropic_reasoning_effort");
  });

  test("buildAnthropicHeaders emits x-api-key for DeepSeek", () => {
    const h = buildAnthropicHeaders(HDR, "test-deepseek-key", "x-api-key");
    expect(h["x-api-key"]).toBe("test-deepseek-key");
    expect(h.authorization).toBeUndefined();
    expect(h["content-type"]).toBe("application/json");
  });
});

describe("DeepSeek effort wire (hermetic, captured fixtures)", () => {
  const LADDER: Array<[ReasoningEffort, ReasoningEffort, string]> = [
    ["minimal", "low", "deepseek-effort-low.json"],
    ["low", "low", "deepseek-effort-low.json"],
    ["medium", "high", "deepseek-effort-high.json"],
    ["high", "high", "deepseek-effort-high.json"],
    ["xhigh", "max", "deepseek-effort-max.json"],
    ["max", "max", "deepseek-effort-max.json"],
  ];

  test("each ladder level maps to the documented top-level reasoning_effort", async () => {
    const target = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`deepseek.anthropic.global.${MODEL}`),
    );
    for (const [client, wire, fixture] of LADDER) {
      const fixtureText = readFixtureText(fixture);
      const mock = installFetchMock({
        text: fixtureText,
        headers: { "content-type": "application/json" },
      });
      let effective: ReasoningEffort | undefined;
      try {
        const res = await handlePassthroughMessages(
          target,
          HDR,
          "test-deepseek-key",
          deepseekRequest({ ccpp_reasoning_effort: client }),
          "x-api-key",
          undefined,
          {
            onEffectiveEffort: (effort) => {
              effective = effort;
            },
          },
        );
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(fixtureText);
        expect(mock.requests).toHaveLength(1);
        const req = mock.requests[0];
        expect(req?.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
        expect(req?.headers["x-api-key"]).toBe("test-deepseek-key");
        expect(req?.headers.authorization).toBeUndefined();
        const sent = JSON.parse(req?.body ?? "{}") as Record<string, unknown>;
        expect(sent.model).toBe(MODEL);
        expect(sent.reasoning_effort).toBe(wire);
        expect("ccpp_reasoning_effort" in sent).toBe(false);
        expect("output_config" in sent).toBe(false);
        expect(effective).toBe(wire);
      } finally {
        mock.restore();
      }
    }
  });

  test("output_config.effort is accepted as input, mapped, and always removed (wins over ccpp)", async () => {
    const target = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`deepseek.anthropic.global.${MODEL}`),
    );
    const fixtureText = readFixtureText("deepseek-effort-low.json");
    const mock = installFetchMock({
      text: fixtureText,
      headers: { "content-type": "application/json" },
    });
    try {
      const res = await handlePassthroughMessages(
        target,
        HDR,
        "test-deepseek-key",
        deepseekRequest({
          output_config: { effort: "minimal", format: { type: "json_schema" } },
          ccpp_reasoning_effort: "max",
        }),
      );
      expect(res.status).toBe(200);
      const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect(sent.reasoning_effort).toBe("low");
      expect("output_config" in sent).toBe(false);
      expect("ccpp_reasoning_effort" in sent).toBe(false);
    } finally {
      mock.restore();
    }
  });

  test("output_config without effort is still removed; no effort emitted", async () => {
    const target = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`deepseek.anthropic.global.${MODEL}`),
    );
    const fixtureText = readFixtureText("deepseek-effort-default.json");
    const mock = installFetchMock({ text: fixtureText });
    try {
      const res = await handlePassthroughMessages(
        target,
        HDR,
        "test-deepseek-key",
        deepseekRequest({ output_config: { format: { type: "json_schema" } } }),
      );
      expect(res.status).toBe(200);
      const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect("output_config" in sent).toBe(false);
      expect("reasoning_effort" in sent).toBe(false);
    } finally {
      mock.restore();
    }
  });

  test("provider default applies (clone behavior), key default outranks it, explicit outranks key", async () => {
    const cfg = configWith({
      "deepseek-max": {
        type: "anthropic",
        credential: "test-deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        countTokens: true,
        reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    });
    const target = route(
      cfg,
      new Catalog([]),
      parseCanonicalId(`deepseek-max.anthropic.global.${MODEL}`),
    );
    const cases: Array<{
      name: string;
      body: Record<string, unknown>;
      callerKey?: { defaultEffort?: ReasoningEffort };
      expected: ReasoningEffort;
      fixture: string;
    }> = [
      {
        name: "provider default when nothing else is set",
        body: {},
        expected: "max",
        fixture: "deepseek-effort-max.json",
      },
      {
        name: "key default over provider default",
        body: {},
        callerKey: { defaultEffort: "low" },
        expected: "low",
        fixture: "deepseek-effort-low.json",
      },
      {
        name: "explicit client effort over key default",
        body: { ccpp_reasoning_effort: "high" },
        callerKey: { defaultEffort: "low" },
        expected: "high",
        fixture: "deepseek-effort-high.json",
      },
    ];
    for (const c of cases) {
      const fixtureText = readFixtureText(c.fixture);
      const mock = installFetchMock({ text: fixtureText });
      let effective: ReasoningEffort | undefined;
      try {
        const res = await handlePassthroughMessages(
          target,
          HDR,
          "test-deepseek-key",
          deepseekRequest(c.body),
          "x-api-key",
          undefined,
          {
            ...(c.callerKey !== undefined ? { callerKey: c.callerKey } : {}),
            onEffectiveEffort: (effort) => {
              effective = effort;
            },
          },
        );
        expect(res.status).toBe(200);
        const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
        expect(sent.reasoning_effort).toBe(c.expected);
        expect(effective).toBe(c.expected);
      } finally {
        mock.restore();
      }
    }
  });

  test("thinking disabled with a non-to-low policy still applies provider default effort (pinned)", async () => {
    // Documented precedence: explicit effort > key default > provider default.
    // The thinkingDisabled policy only changes the effort when it is "to-low";
    // a passthrough policy forwards thinking untouched and the defaults chain
    // still selects the provider default effort.
    const cfg = configWith({
      "deepseek-max": {
        type: "anthropic",
        credential: "test-deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max" },
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    });
    const target = route(
      cfg,
      new Catalog([]),
      parseCanonicalId(`deepseek-max.anthropic.global.${MODEL}`),
    );
    const mock = installFetchMock({
      text: readFixtureText("deepseek-effort-thinking-disabled.json"),
    });
    try {
      const res = await handlePassthroughMessages(
        target,
        HDR,
        "test-deepseek-key",
        deepseekRequest({ thinking: { type: "disabled" } }),
      );
      expect(res.status).toBe(200);
      const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect(sent.reasoning_effort).toBe("max");
      expect(sent.thinking).toEqual({ type: "disabled" });
    } finally {
      mock.restore();
    }
  });

  test("thinking disabled with thinkingDisabled to-low maps to low (drops thinking) even over a default", async () => {
    const cfg = configWith({
      "deepseek-tolow": {
        type: "anthropic",
        credential: "test-deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        reasoning: {
          wire: "anthropic_reasoning_effort",
          defaultEffort: "max",
          thinkingDisabled: "to-low",
        },
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    });
    const target = route(
      cfg,
      new Catalog([]),
      parseCanonicalId(`deepseek-tolow.anthropic.global.${MODEL}`),
    );
    const mock = installFetchMock({ text: readFixtureText("deepseek-effort-low.json") });
    try {
      const res = await handlePassthroughMessages(
        target,
        HDR,
        "test-deepseek-key",
        deepseekRequest({ thinking: { type: "disabled" } }),
      );
      expect(res.status).toBe(200);
      const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect("thinking" in sent).toBe(false);
      expect(sent.reasoning_effort).toBe("low");
    } finally {
      mock.restore();
    }
  });

  test("thinking enabled/disabled pass through verbatim (captured fixtures)", async () => {
    const target = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`deepseek.anthropic.global.${MODEL}`),
    );
    const variants: Array<[string, string]> = [
      ["enabled", "deepseek-effort-thinking-enabled.json"],
      ["disabled", "deepseek-effort-thinking-disabled.json"],
    ];
    for (const [type, fixture] of variants) {
      const fixtureText = readFixtureText(fixture);
      const mock = installFetchMock({ text: fixtureText });
      try {
        const res = await handlePassthroughMessages(
          target,
          HDR,
          "test-deepseek-key",
          deepseekRequest({ thinking: { type } }),
        );
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(fixtureText);
        const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
        expect(sent.thinking).toEqual({ type });
        expect("reasoning_effort" in sent).toBe(false);
      } finally {
        mock.restore();
      }
    }
  });

  test("invalid effort values in either client field are rejected 400 before any fetch", async () => {
    const target = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`deepseek.anthropic.global.${MODEL}`),
    );
    const mock = installFetchMock({ text: readFixtureText("deepseek-effort-default.json") });
    try {
      for (const bad of ["bogus", "", "LOW", 42, null] as unknown[]) {
        const e1 = await expectBadRequest(
          handlePassthroughMessages(
            target,
            HDR,
            "test-deepseek-key",
            deepseekRequest({ ccpp_reasoning_effort: bad }),
          ),
        );
        expect(e1.status).toBe(400);
        expect(e1.type).toBe("invalid_request_error");
        expect(e1.message).toContain("ccpp_reasoning_effort");

        const e2 = await expectBadRequest(
          handlePassthroughMessages(
            target,
            HDR,
            "test-deepseek-key",
            deepseekRequest({ output_config: { effort: bad } }),
          ),
        );
        expect(e2.status).toBe(400);
        expect(e2.message).toContain("output_config.effort");
      }
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });

  test("a wire:none provider rejects explicit effort 400 naming the provider; plain requests work", async () => {
    const cfg = configWith({
      "deepseek-plain": {
        type: "anthropic",
        credential: "test-deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    });
    const target = route(
      cfg,
      new Catalog([]),
      parseCanonicalId(`deepseek-plain.anthropic.global.${MODEL}`),
    );
    const fixtureText = readFixtureText("deepseek-effort-default.json");
    const mock = installFetchMock({ text: fixtureText });
    try {
      for (const body of [
        deepseekRequest({ ccpp_reasoning_effort: "low" }),
        deepseekRequest({ output_config: { effort: "high" } }),
      ]) {
        const e = await expectBadRequest(
          handlePassthroughMessages(target, HDR, "test-deepseek-key", body),
        );
        expect(e.status).toBe(400);
        expect(e.type).toBe("invalid_request_error");
        expect(e.message).toContain("deepseek-plain");
        expect(e.message).toContain("reasoning effort is not supported");
      }
      expect(mock.requests).toHaveLength(0);

      // Same without an effort field: output_config non-effort fields are
      // stripped as today and the request succeeds.
      const res = await handlePassthroughMessages(
        target,
        HDR,
        "test-deepseek-key",
        deepseekRequest({ output_config: { format: { type: "json_schema" } } }),
      );
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
      const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect("output_config" in sent).toBe(false);
      expect("reasoning_effort" in sent).toBe(false);
    } finally {
      mock.restore();
    }
  });
});

describe.if(providerLiveEnabled("DEEPSEEK_API_KEY"))("DeepSeek live (api.deepseek.com)", () => {
  const base = "https://api.deepseek.com/anthropic";
  const headers = {
    "content-type": "application/json",
    "x-api-key": DEEPSEEK_KEY as string,
    "anthropic-version": "2023-06-01",
  };

  test("non-streaming /v1/messages returns a well-formed Anthropic message", async () => {
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 64,
        messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      type?: string;
      content?: { type?: string }[];
      usage?: { input_tokens?: number };
    };
    expect(json.type).toBe("message");
    expect(Array.isArray(json.content)).toBe(true);
    expect(typeof json.usage?.input_tokens).toBe("number");
  });

  test("streaming /v1/messages emits native Anthropic SSE", async () => {
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 32,
        stream: true,
        messages: [{ role: "user", content: "count 1 2 3" }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toContain("event-stream");
    const text = await res.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("event: message_stop");
  });

  test("count_tokens returns an input_tokens number", async () => {
    const res = await fetch(`${base}/v1/messages/count_tokens`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: "how many tokens is this?" }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { input_tokens?: number };
    expect(typeof json.input_tokens).toBe("number");
    expect(json.input_tokens ?? 0).toBeGreaterThan(0);
  });

  test("each reasoning-effort ladder level succeeds through the proxy handler", async () => {
    const target = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`deepseek.anthropic.global.${MODEL}`),
    );
    for (const level of REASONING_EFFORT_LADDER) {
      const res = await handlePassthroughMessages(
        target,
        HDR,
        DEEPSEEK_KEY as string,
        {
          model: "ignored",
          max_tokens: 64,
          messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
          ccpp_reasoning_effort: level,
        },
        "x-api-key",
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(DEEPSEEK_KEY as string);
      const json = JSON.parse(text) as { type?: string; error?: unknown };
      expect(json.type).toBe("message");
      expect(json.error).toBeUndefined();
    }
  }, 120_000);

  test("thinking disabled succeeds through the proxy handler", async () => {
    const target = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`deepseek.anthropic.global.${MODEL}`),
    );
    const res = await handlePassthroughMessages(
      target,
      HDR,
      DEEPSEEK_KEY as string,
      {
        model: "ignored",
        max_tokens: 64,
        messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
        thinking: { type: "disabled" },
      },
      "x-api-key",
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(DEEPSEEK_KEY as string);
    const json = JSON.parse(text) as { type?: string; error?: unknown };
    expect(json.type).toBe("message");
    expect(json.error).toBeUndefined();
  });

  test("thinking enabled succeeds through the proxy handler", async () => {
    const target = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`deepseek.anthropic.global.${MODEL}`),
    );
    const res = await handlePassthroughMessages(
      target,
      HDR,
      DEEPSEEK_KEY as string,
      {
        model: "ignored",
        max_tokens: 64,
        messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
        thinking: { type: "enabled" },
      },
      "x-api-key",
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(DEEPSEEK_KEY as string);
    const json = JSON.parse(text) as { type?: string; error?: unknown };
    expect(json.type).toBe("message");
    expect(json.error).toBeUndefined();
  });
});
