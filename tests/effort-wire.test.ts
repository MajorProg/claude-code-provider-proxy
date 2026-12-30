/**
 * Reasoning-effort path integration wire matrix (design §1.4, R4–R8).
 *
 * Drives the REAL passthrough / mantle / converse handlers (and the server
 * dispatch chain for the per-key default) with only `globalThis.fetch` mocked.
 * Captured fixtures are replayed for upstream responses.
 */
import { describe, expect, spyOn, test } from "bun:test";
import type { ZaiWireConfig } from "../src/config.ts";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import type { ReasoningEffort } from "../src/effort.ts";
import { BadRequestError } from "../src/errors.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog } from "../src/model/catalog.ts";
import { handleConverseMessages } from "../src/paths/converse.ts";
import { handleMantleMessages } from "../src/paths/mantle.ts";
import {
  handlePassthroughCountTokens,
  handlePassthroughMessages,
} from "../src/paths/passthrough.ts";
import { type RouteTarget, route } from "../src/router.ts";
import type { Runtime } from "../src/server.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";
import { createDualHandler } from "./helpers/surface.ts";

const HDR = { get: (n: string) => (n === "anthropic-version" ? "2023-06-01" : null) };

const ZAI_WIRE: ZaiWireConfig = {
  forcedThinkingModels: ["^glm-4\\.7(?![\\d])", "^glm-5\\.3(?![\\d])"],
  reasoningEffortModels: ["^glm-5\\.[2-9]", "^glm-[6-9]"],
};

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
      outcfg: {
        type: "anthropic",
        credential: "test-key",
        auth: "x-api-key",
        baseUrl: "https://outcfg.test",
        passthroughOutputConfig: true,
        mapThinkingDisabledToLow: true,
        modelsUrl: "https://outcfg.test/v1/models",
      },
      plain: {
        type: "anthropic",
        credential: "test-key",
        auth: "x-api-key",
        baseUrl: "https://plain.test",
        modelsUrl: "https://plain.test/v1/models",
      },
      zai: {
        type: "openai",
        credential: "test-zai-key",
        auth: "bearer",
        baseUrl: "https://zai.test/api/paas/v4",
        zaiWire: ZAI_WIRE,
        modelsUrl: "https://zai.test/api/paas/v4/models",
      },
      "openai-effort": {
        type: "openai",
        credential: "test-key",
        auth: "bearer",
        baseUrl: "https://openai-effort.test/v1",
        reasoning: { wire: "openai_reasoning_effort" },
        modelsUrl: "https://openai-effort.test/v1/models",
      },
      plainopenai: {
        type: "openai",
        credential: "test-key",
        auth: "bearer",
        baseUrl: "https://plainopenai.test/v1",
        modelsUrl: "https://plainopenai.test/v1/models",
      },
      ...extraProviders,
    },
  });
}

const CONFIG = configWith();

function targetFor(config: ProxyConfig, canonical: string): RouteTarget {
  return route(config, new Catalog([]), parseCanonicalId(canonical));
}

function passthroughRequest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "ignored",
    max_tokens: 64,
    messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
    ...extra,
  };
}

function openaiRequest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "ignored",
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
    ...extra,
  };
}

function fixtureMock(fixture: string) {
  return installFetchMock({
    text: readFixtureText(fixture),
    headers: { "content-type": "application/json" },
  });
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

function sentBody(mock: ReturnType<typeof installFetchMock>, index = 0): Record<string, unknown> {
  return JSON.parse(mock.requests[index]?.body ?? "{}") as Record<string, unknown>;
}

function bedrockPassthroughRoute(): RouteTarget {
  const base = "https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages";
  return {
    provider: "bedrock",
    backend: "mantle",
    translationPath: "passthrough",
    awsRegion: "us-east-1",
    origin: "https://bedrock-mantle.us-east-1.api.aws",
    path: base,
    streamPath: base,
    countTokensPath: `${base}/count_tokens`,
    invocationId: "anthropic.claude-sonnet",
    isAnthropic: true,
    credentialScope: "bedrock",
  };
}

function bedrockMantleRoute(): RouteTarget {
  return {
    provider: "bedrock",
    backend: "mantle",
    translationPath: "mantle",
    awsRegion: "us-east-1",
    origin: "https://bedrock-mantle.us-east-1.api.aws",
    path: "https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions",
    streamPath: "https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions",
    countTokensPath: undefined,
    invocationId: "some.mantle-model",
    isAnthropic: false,
    credentialScope: "bedrock",
  };
}

function bedrockConverseRoute(): RouteTarget {
  return {
    provider: "bedrock",
    backend: "converse",
    translationPath: "converse",
    awsRegion: "us-east-1",
    origin: "https://bedrock-runtime.us-east-1.amazonaws.com",
    path: "https://bedrock-runtime.us-east-1.amazonaws.com/model/nova/converse",
    streamPath: "https://bedrock-runtime.us-east-1.amazonaws.com/model/nova/converse-stream",
    countTokensPath: undefined,
    invocationId: "amazon.nova-lite-v1:0",
    isAnthropic: false,
    credentialScope: "bedrock",
  };
}

/* ==================================================================== *
 * Path P — anthropic_reasoning_effort (DeepSeek wire)
 * ==================================================================== */

describe("Path P — anthropic_reasoning_effort wire", () => {
  const target = targetFor(CONFIG, "deepseek.anthropic.global.some-model");

  test("maps effort, removes output_config, passes thinking verbatim", async () => {
    const mock = fixtureMock("deepseek-effort-high.json");
    let effective: ReasoningEffort | undefined;
    try {
      const res = await handlePassthroughMessages(
        target,
        HDR,
        "test-deepseek-key",
        passthroughRequest({
          ccpp_reasoning_effort: "medium",
          output_config: { format: { type: "json_schema" } },
          thinking: { type: "enabled", budget_tokens: 1024 },
        }),
        "x-api-key",
        undefined,
        {
          onEffectiveEffort: (effort) => {
            effective = effort;
          },
        },
      );
      expect(res.status).toBe(200);
      const sent = sentBody(mock);
      expect(sent.reasoning_effort).toBe("high");
      expect("output_config" in sent).toBe(false);
      expect("ccpp_reasoning_effort" in sent).toBe(false);
      expect(sent.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
      expect(effective).toBe("high");
    } finally {
      mock.restore();
    }
  });

  test("provider default, key default, explicit cascading precedence", async () => {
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
    const maxTarget = targetFor(cfg, "deepseek-max.anthropic.global.some-model");
    const cases: Array<{
      body: Record<string, unknown>;
      keyDefault?: ReasoningEffort;
      expected: ReasoningEffort;
      fixture: string;
    }> = [
      { body: {}, expected: "max", fixture: "deepseek-effort-max.json" },
      {
        body: {},
        keyDefault: "low",
        expected: "low",
        fixture: "deepseek-effort-low.json",
      },
      {
        body: { ccpp_reasoning_effort: "high" },
        keyDefault: "low",
        expected: "high",
        fixture: "deepseek-effort-high.json",
      },
    ];
    for (const c of cases) {
      const mock = fixtureMock(c.fixture);
      try {
        const res = await handlePassthroughMessages(
          maxTarget,
          HDR,
          "test-deepseek-key",
          passthroughRequest(c.body),
          "x-api-key",
          undefined,
          {
            ...(c.keyDefault !== undefined ? { callerKey: { defaultEffort: c.keyDefault } } : {}),
          },
        );
        expect(res.status).toBe(200);
        expect(sentBody(mock).reasoning_effort).toBe(c.expected);
      } finally {
        mock.restore();
      }
    }
  });

  test("bedrock-style undefined capability keeps native behavior except ccpp rejection", async () => {
    const targetBedrock = bedrockPassthroughRoute();
    const mock = fixtureMock("anthropic-text.json");
    try {
      const valid = await expectBadRequest(
        handlePassthroughMessages(
          targetBedrock,
          HDR,
          "tok",
          passthroughRequest({ ccpp_reasoning_effort: "high" }),
        ),
      );
      expect(valid.status).toBe(400);
      expect(valid.message).toContain("bedrock");
      expect(valid.message).toContain("reasoning effort is not supported");

      const invalid = await expectBadRequest(
        handlePassthroughMessages(
          targetBedrock,
          HDR,
          "tok",
          passthroughRequest({ ccpp_reasoning_effort: "bogus" }),
        ),
      );
      expect(invalid.status).toBe(400);
      expect(invalid.message).toContain("ccpp_reasoning_effort");
      expect(mock.requests).toHaveLength(0);

      const res = await handlePassthroughMessages(
        targetBedrock,
        HDR,
        "tok",
        passthroughRequest({
          output_config: { effort: "high" },
          context_management: { edits: [] },
          thinking: { type: "disabled" },
        }),
      );
      expect(res.status).toBe(200);
      const sent = sentBody(mock);
      expect("output_config" in sent).toBe(false);
      expect("context_management" in sent).toBe(false);
      expect(sent.thinking).toEqual({ type: "disabled" });
      expect("reasoning_effort" in sent).toBe(false);
    } finally {
      mock.restore();
    }
  });

  test("thinkingDisabled reject refuses thinking disabled 400 naming provider", async () => {
    const cfg = configWith({
      "deepseek-reject": {
        type: "anthropic",
        credential: "test-deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        reasoning: { wire: "anthropic_reasoning_effort", thinkingDisabled: "reject" },
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    });
    const rejectTarget = targetFor(cfg, "deepseek-reject.anthropic.global.some-model");
    const mock = fixtureMock("deepseek-effort-thinking-enabled.json");
    try {
      const err = await expectBadRequest(
        handlePassthroughMessages(
          rejectTarget,
          HDR,
          "test-deepseek-key",
          passthroughRequest({ thinking: { type: "disabled" } }),
        ),
      );
      expect(err.status).toBe(400);
      expect(err.message).toContain("deepseek-reject");
      expect(err.message).toContain("thinking");
      expect(mock.requests).toHaveLength(0);

      const res = await handlePassthroughMessages(
        rejectTarget,
        HDR,
        "test-deepseek-key",
        passthroughRequest({ thinking: { type: "enabled" } }),
      );
      expect(res.status).toBe(200);
    } finally {
      mock.restore();
    }
  });

  test("count_tokens applies the key default effort and maps the wire", async () => {
    const mock = installFetchMock({
      text: readFixtureText("anthropic-count.json"),
      headers: { "content-type": "application/json" },
    });
    let effective: ReasoningEffort | undefined;
    try {
      const res = await handlePassthroughCountTokens(
        target,
        HDR,
        "test-deepseek-key",
        { model: "ignored", messages: [{ role: "user", content: "count me" }] },
        "x-api-key",
        undefined,
        {
          callerKey: { defaultEffort: "high" },
          onEffectiveEffort: (effort) => {
            effective = effort;
          },
        },
      );
      expect(res.status).toBe(200);
      const sent = sentBody(mock);
      expect(sent.model).toBe("some-model");
      expect(sent.reasoning_effort).toBe("high");
      expect(effective).toBe("high");
    } finally {
      mock.restore();
    }
  });
});

/* ==================================================================== *
 * Path P — output_config wire (legacy flags)
 * ==================================================================== */

describe("Path P — output_config wire (legacy flags)", () => {
  const target = targetFor(CONFIG, "outcfg.anthropic.global.some-model");

  test("keeps other output_config fields and maps minimal→low; output_config.effort wins", async () => {
    const mock = fixtureMock("meta-messages.json");
    let effective: ReasoningEffort | undefined;
    try {
      const res = await handlePassthroughMessages(
        target,
        HDR,
        "test-key",
        passthroughRequest({
          output_config: { format: { type: "json_schema" }, effort: "minimal" },
          ccpp_reasoning_effort: "max",
        }),
        "x-api-key",
        undefined,
        {
          onEffectiveEffort: (effort) => {
            effective = effort;
          },
        },
      );
      expect(res.status).toBe(200);
      const sent = sentBody(mock);
      expect(sent.output_config).toEqual({
        format: { type: "json_schema" },
        effort: "low",
      });
      expect("ccpp_reasoning_effort" in sent).toBe(false);
      expect(effective).toBe("low");
    } finally {
      mock.restore();
    }
  });

  test("thinking disabled to-low drops thinking and emits effort low unless explicit", async () => {
    const mock = fixtureMock("meta-messages.json");
    try {
      const a = await handlePassthroughMessages(
        target,
        HDR,
        "test-key",
        passthroughRequest({ thinking: { type: "disabled" } }),
      );
      expect(a.status).toBe(200);
      const sentA = sentBody(mock, 0);
      expect("thinking" in sentA).toBe(false);
      expect(sentA.output_config).toEqual({ effort: "low" });

      const b = await handlePassthroughMessages(
        target,
        HDR,
        "test-key",
        passthroughRequest({ thinking: { type: "disabled" }, ccpp_reasoning_effort: "high" }),
      );
      expect(b.status).toBe(200);
      const sentB = sentBody(mock, 1);
      expect("thinking" in sentB).toBe(false);
      expect(sentB.output_config).toEqual({ effort: "high" });
    } finally {
      mock.restore();
    }
  });

  test("legacy provider default applies (and to-low outranks it)", async () => {
    const cfg = configWith({
      "outcfg-default": {
        type: "anthropic",
        credential: "test-key",
        auth: "x-api-key",
        baseUrl: "https://outcfg.test",
        passthroughOutputConfig: true,
        mapThinkingDisabledToLow: true,
        defaultOutputConfigEffort: "max",
        modelsUrl: "https://outcfg.test/v1/models",
      },
      "outcfg-pass": {
        type: "anthropic",
        credential: "test-key",
        auth: "x-api-key",
        baseUrl: "https://outcfg.test",
        passthroughOutputConfig: true,
        modelsUrl: "https://outcfg.test/v1/models",
      },
      "outcfg-passdefault": {
        type: "anthropic",
        credential: "test-key",
        auth: "x-api-key",
        baseUrl: "https://outcfg.test",
        passthroughOutputConfig: true,
        defaultOutputConfigEffort: "max",
        modelsUrl: "https://outcfg.test/v1/models",
      },
    });
    const defaultTarget = targetFor(cfg, "outcfg-default.anthropic.global.some-model");
    const passTarget = targetFor(cfg, "outcfg-pass.anthropic.global.some-model");
    const passDefaultTarget = targetFor(cfg, "outcfg-passdefault.anthropic.global.some-model");
    const mock = fixtureMock("meta-messages.json");
    try {
      const a = await handlePassthroughMessages(
        defaultTarget,
        HDR,
        "test-key",
        passthroughRequest(),
      );
      expect(a.status).toBe(200);
      expect(sentBody(mock, 0).output_config).toEqual({ effort: "max" });

      const b = await handlePassthroughMessages(
        defaultTarget,
        HDR,
        "test-key",
        passthroughRequest({ thinking: { type: "disabled" } }),
      );
      expect(b.status).toBe(200);
      expect(sentBody(mock, 1).output_config).toEqual({ effort: "low" });

      // Passthrough thinking-disabled policy with a default still applies the
      // default effort; thinking itself stays verbatim (pinned precedence).
      const c = await handlePassthroughMessages(
        passDefaultTarget,
        HDR,
        "test-key",
        passthroughRequest({ thinking: { type: "disabled" } }),
      );
      expect(c.status).toBe(200);
      const sentC = sentBody(mock, 2);
      expect(sentC.thinking).toEqual({ type: "disabled" });
      expect(sentC.output_config).toEqual({ effort: "max" });

      const d = await handlePassthroughMessages(
        passTarget,
        HDR,
        "test-key",
        passthroughRequest({
          output_config: { format: { type: "json_schema" } },
          thinking: { type: "disabled" },
        }),
      );
      expect(d.status).toBe(200);
      const sentD = sentBody(mock, 3);
      expect(sentD.output_config).toEqual({ format: { type: "json_schema" } });
      expect(sentD.thinking).toEqual({ type: "disabled" });
    } finally {
      mock.restore();
    }
  });
});

/* ==================================================================== *
 * wire: none — explicit effort controls rejected 400 naming provider
 * ==================================================================== */

describe("wire none — explicit effort rejected 400 naming provider", () => {
  test("anthropic passthrough: 400 for explicit controls; plain request still stripped/working", async () => {
    const target = targetFor(CONFIG, "plain.anthropic.global.some-model");
    const mock = fixtureMock("deepseek-effort-default.json");
    try {
      for (const body of [
        passthroughRequest({ ccpp_reasoning_effort: "low" }),
        passthroughRequest({ output_config: { effort: "high" } }),
      ]) {
        const err = await expectBadRequest(
          handlePassthroughMessages(target, HDR, "test-key", body),
        );
        expect(err.status).toBe(400);
        expect(err.type).toBe("invalid_request_error");
        expect(err.message).toContain("plain");
        expect(err.message).toContain("reasoning effort is not supported");
      }
      const invalid = await expectBadRequest(
        handlePassthroughMessages(
          target,
          HDR,
          "test-key",
          passthroughRequest({ output_config: { effort: "bogus" } }),
        ),
      );
      expect(invalid.message).toContain("output_config.effort");
      expect(mock.requests).toHaveLength(0);

      const res = await handlePassthroughMessages(
        target,
        HDR,
        "test-key",
        passthroughRequest({ output_config: { format: { type: "json_schema" } } }),
      );
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
      const sent = sentBody(mock);
      expect("output_config" in sent).toBe(false);
      expect("reasoning_effort" in sent).toBe(false);
    } finally {
      mock.restore();
    }
  });

  test("mantle openai: 400 for explicit controls; plain request keeps legacy behavior", async () => {
    const target = targetFor(CONFIG, "plainopenai.openai.global.some-model");
    const mock = fixtureMock("openai-text.json");
    try {
      for (const body of [
        openaiRequest({ ccpp_reasoning_effort: "low" }),
        openaiRequest({ output_config: { effort: "high" } }),
      ]) {
        const err = await expectBadRequest(handleMantleMessages(target, "test-key", body));
        expect(err.status).toBe(400);
        expect(err.type).toBe("invalid_request_error");
        expect(err.message).toContain("plainopenai");
        expect(err.message).toContain("reasoning effort is not supported");
      }
      expect(mock.requests).toHaveLength(0);

      const res = await handleMantleMessages(
        target,
        "test-key",
        openaiRequest({ output_config: { format: { type: "json_schema" } } }),
      );
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
      const sent = sentBody(mock);
      expect("reasoning_effort" in sent).toBe(false);
      expect("thinking" in sent).toBe(false);
      expect("output_config" in sent).toBe(false);
    } finally {
      mock.restore();
    }
  });
});

/* ==================================================================== *
 * Path M — openai_reasoning_effort wire (zaiWire / generic OpenAI)
 * ==================================================================== */

describe("Path M — openai_reasoning_effort wire", () => {
  test("zaiWire: ladder maps to OpenAI reasoning_effort, preserves thinking activation + replay + request_id", async () => {
    const target = targetFor(CONFIG, "zai.openai.global.glm-5.3-flash");
    const cases: Array<[ReasoningEffort, ReasoningEffort]> = [
      ["minimal", "low"],
      ["low", "low"],
      ["medium", "high"],
      ["high", "high"],
      ["xhigh", "max"],
      ["max", "max"],
    ];
    for (const [client, wire] of cases) {
      const mock = fixtureMock("openai-text.json");
      let called = false;
      let effective: ReasoningEffort | undefined;
      try {
        const res = await handleMantleMessages(
          target,
          "test-zai-key",
          openaiRequest({
            ccpp_reasoning_effort: client,
            ccpp_request_id: "req_abc-123",
            messages: [
              { role: "user", content: "first" },
              {
                role: "assistant",
                content: [
                  { type: "thinking", thinking: "plan" },
                  { type: "text", text: "answer" },
                ],
              },
              { role: "user", content: "second" },
            ],
          }),
          undefined,
          {
            onEffectiveEffort: (effort) => {
              called = true;
              effective = effort;
            },
          },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("x-ccpp-upstream-request-id")).toBe("req_abc-123");
        const sent = sentBody(mock);
        expect(sent.reasoning_effort).toBe(wire);
        expect("ccpp_reasoning_effort" in sent).toBe(false);
        expect(sent.thinking).toEqual({ type: "enabled", clear_thinking: false });
        expect(sent.request_id).toBe("req_abc-123");
        const messages = sent.messages as Array<{ role: string; reasoning_content?: string }>;
        const assistant = messages.find((m) => m.role === "assistant");
        expect(assistant?.reasoning_content).toBe("plan");
        // Matching reasoningEffortModels model: callback reports the emitted value.
        expect(called).toBe(true);
        expect(effective).toBe(wire);
      } finally {
        mock.restore();
      }
    }
  });

  test("zaiWire: disabled thinking forwarded on optional model; reasoning_effort gated by model patterns", async () => {
    const optional = targetFor(CONFIG, "zai.openai.global.glm-5-turbo");
    const mock = fixtureMock("openai-text.json");
    let called = false;
    let effective: ReasoningEffort | undefined;
    try {
      const res = await handleMantleMessages(
        optional,
        "test-zai-key",
        openaiRequest({ thinking: { type: "disabled" }, ccpp_reasoning_effort: "high" }),
        undefined,
        {
          onEffectiveEffort: (effort) => {
            called = true;
            effective = effort;
          },
        },
      );
      expect(res.status).toBe(200);
      const sent = sentBody(mock);
      expect(sent.thinking).toEqual({ type: "disabled" });
      // glm-5-turbo is outside reasoningEffortModels (^glm-5.[2-9]) -> no effort.
      expect("reasoning_effort" in sent).toBe(false);
      // Nothing was emitted on the wire, so effective effort is undefined.
      expect(called).toBe(true);
      expect(effective).toBeUndefined();
    } finally {
      mock.restore();
    }
  });

  test("zaiWire: disabled thinking dropped on forced model, activation instead, effort emitted", async () => {
    const target = targetFor(CONFIG, "zai.openai.global.glm-5.3-flash");
    const mock = fixtureMock("openai-text.json");
    try {
      const res = await handleMantleMessages(
        target,
        "test-zai-key",
        openaiRequest({ thinking: { type: "disabled" }, ccpp_reasoning_effort: "low" }),
      );
      expect(res.status).toBe(200);
      const sent = sentBody(mock);
      expect(sent.thinking).toEqual({ type: "enabled", clear_thinking: false });
      expect(sent.reasoning_effort).toBe("low");
    } finally {
      mock.restore();
    }
  });

  test("zaiWire: provider default, key default, explicit precedence", async () => {
    const cfg = configWith({
      "zai-max": {
        type: "openai",
        credential: "test-zai-key",
        auth: "bearer",
        baseUrl: "https://zai.test/api/paas/v4",
        zaiWire: ZAI_WIRE,
        reasoning: { wire: "openai_reasoning_effort", defaultEffort: "max" },
        modelsUrl: "https://zai.test/api/paas/v4/models",
      },
    });
    const target = targetFor(cfg, "zai-max.openai.global.glm-5.3-flash");
    const cases: Array<{
      body: Record<string, unknown>;
      keyDefault?: ReasoningEffort;
      expected: ReasoningEffort;
    }> = [
      { body: {}, expected: "max" },
      { body: {}, keyDefault: "low", expected: "low" },
      { body: { ccpp_reasoning_effort: "high" }, keyDefault: "low", expected: "high" },
      {
        body: { output_config: { effort: "minimal" }, ccpp_reasoning_effort: "max" },
        keyDefault: "low",
        expected: "low",
      },
    ];
    for (const c of cases) {
      const mock = fixtureMock("openai-text.json");
      try {
        const res = await handleMantleMessages(
          target,
          "test-zai-key",
          openaiRequest(c.body),
          undefined,
          {
            ...(c.keyDefault !== undefined ? { callerKey: { defaultEffort: c.keyDefault } } : {}),
          },
        );
        expect(res.status).toBe(200);
        expect(sentBody(mock).reasoning_effort).toBe(c.expected);
      } finally {
        mock.restore();
      }
    }
  });

  test("zaiWire: explicit client effort dropped by model gate warns once; defaults and matching models stay silent", async () => {
    const dropTarget = targetFor(CONFIG, "zai.openai.global.glm-5-drop-explicit");
    const defaultTarget = targetFor(CONFIG, "zai.openai.global.glm-5-drop-default");
    const matchTarget = targetFor(CONFIG, "zai.openai.global.glm-5.3-flash");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const mock = fixtureMock("openai-text.json");
    try {
      // Explicit ccpp_reasoning_effort on a model outside reasoningEffortModels:
      // dropped and warned once (deduped across repeats and the equivalent
      // output_config.effort control).
      for (const extra of [
        { ccpp_reasoning_effort: "low" },
        { ccpp_reasoning_effort: "low" },
        { output_config: { effort: "low" } },
      ]) {
        const res = await handleMantleMessages(dropTarget, "test-zai-key", openaiRequest(extra));
        expect(res.status).toBe(200);
        const sent = sentBody(mock);
        expect("reasoning_effort" in sent).toBe(false);
      }
      const dropped = warn.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes("zai_reasoning_effort_dropped"));
      expect(dropped).toHaveLength(1);
      const droppedRecord = JSON.parse(dropped[0] as string) as Record<string, unknown>;
      expect(droppedRecord.msg).toBe("zai_reasoning_effort_dropped");
      expect(droppedRecord.model).toBe("glm-5-drop-explicit");
      expect(droppedRecord.reasoning_effort).toBe("low");

      // A key default dropped by the same gate stays silent.
      const defaultRes = await handleMantleMessages(
        defaultTarget,
        "test-zai-key",
        openaiRequest(),
        undefined,
        { callerKey: { defaultEffort: "low" } },
      );
      expect(defaultRes.status).toBe(200);
      expect("reasoning_effort" in sentBody(mock, 3)).toBe(false);

      // A matching model emits the effort and logs nothing.
      const matchRes = await handleMantleMessages(
        matchTarget,
        "test-zai-key",
        openaiRequest({ ccpp_reasoning_effort: "high" }),
      );
      expect(matchRes.status).toBe(200);
      expect(sentBody(mock, 4).reasoning_effort).toBe("high");
      expect(
        warn.mock.calls.filter((c) => String(c[0]).includes("zai_reasoning_effort_dropped")),
      ).toHaveLength(1);
    } finally {
      mock.restore();
      warn.mockRestore();
    }
  });

  test("generic openai_reasoning_effort provider (no zaiWire) emits reasoning_effort only", async () => {
    const target = targetFor(CONFIG, "openai-effort.openai.global.some-model");
    const mock = fixtureMock("openai-text.json");
    try {
      const a = await handleMantleMessages(
        target,
        "test-key",
        openaiRequest({ ccpp_reasoning_effort: "xhigh", thinking: { type: "disabled" } }),
      );
      expect(a.status).toBe(200);
      const sentA = sentBody(mock, 0);
      expect(sentA.reasoning_effort).toBe("max");
      expect("thinking" in sentA).toBe(false);

      const b = await handleMantleMessages(
        target,
        "test-key",
        openaiRequest({ output_config: { effort: "minimal" } }),
      );
      expect(b.status).toBe(200);
      expect(sentBody(mock, 1).reasoning_effort).toBe("low");
    } finally {
      mock.restore();
    }
  });

  test("invalid ladder values on mantle are rejected 400 before any fetch", async () => {
    const target = targetFor(CONFIG, "zai.openai.global.glm-5.3-flash");
    const mock = fixtureMock("openai-text.json");
    try {
      const e1 = await expectBadRequest(
        handleMantleMessages(
          target,
          "test-zai-key",
          openaiRequest({ ccpp_reasoning_effort: "bogus" }),
        ),
      );
      expect(e1.status).toBe(400);
      expect(e1.message).toContain("ccpp_reasoning_effort");
      const e2 = await expectBadRequest(
        handleMantleMessages(
          target,
          "test-zai-key",
          openaiRequest({ output_config: { effort: "bogus" } }),
        ),
      );
      expect(e2.status).toBe(400);
      expect(e2.message).toContain("output_config.effort");
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });
});

/* ==================================================================== *
 * Bedrock converse / mantle ccpp rejection
 * ==================================================================== */

describe("Bedrock converse + mantle ccpp rejection", () => {
  test("converse rejects ccpp_reasoning_effort 400; other fields stay native", async () => {
    const target = bedrockConverseRoute();
    const mock = fixtureMock("converse-text.json");
    try {
      const valid = await expectBadRequest(
        handleConverseMessages(
          target,
          "tok",
          passthroughRequest({ ccpp_reasoning_effort: "high" }),
        ),
      );
      expect(valid.status).toBe(400);
      expect(valid.message).toContain("bedrock");
      expect(valid.message).toContain("reasoning effort is not supported");

      const invalid = await expectBadRequest(
        handleConverseMessages(
          target,
          "tok",
          passthroughRequest({ ccpp_reasoning_effort: "bogus" }),
        ),
      );
      expect(invalid.status).toBe(400);
      expect(invalid.message).toContain("ccpp_reasoning_effort");
      expect(mock.requests).toHaveLength(0);

      const res = await handleConverseMessages(
        target,
        "tok",
        passthroughRequest({ output_config: { effort: "high" }, thinking: { type: "disabled" } }),
      );
      expect(res.status).toBe(200);
      expect(mock.requests).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test("bedrock mantle rejects ccpp_reasoning_effort 400", async () => {
    const target = bedrockMantleRoute();
    const mock = fixtureMock("openai-text.json");
    try {
      const err = await expectBadRequest(
        handleMantleMessages(target, "tok", openaiRequest({ ccpp_reasoning_effort: "high" })),
      );
      expect(err.status).toBe(400);
      expect(err.message).toContain("bedrock");
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });
});

/* ==================================================================== *
 * Server dispatch — per-key defaultEffort reaches the path handler
 * ==================================================================== */

describe("server dispatch — per-key defaultEffort (R6)", () => {
  const KEY = "ccpp-effort-key";

  function dispatchConfig(): ProxyConfig {
    return validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: [{ label: "role", key: KEY, defaultEffort: "high" }] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      logging: { enabled: false, dir: "./logs", systemDir: "system", sessionDir: "sessions" },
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
          reasoning: { wire: "anthropic_reasoning_effort" },
          modelsUrl: "https://api.deepseek.com/v1/models",
        },
      },
    });
  }

  function handlerFor(config: ProxyConfig) {
    const catalog = new Catalog([]);
    const runtime = {
      config,
      tokenProvider: async () => "unused",
      catalogManager: { current: () => catalog, stop: () => {} },
      logStore: { isEnabled: () => false, captureActive: () => false },
    };
    return createDualHandler(() => runtime as unknown as Runtime);
  }

  function postRequest(body: unknown): Request {
    return new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  test("inbound key defaultEffort applies; explicit effort overrides it", async () => {
    const handler = handlerFor(dispatchConfig());
    const lowMock = fixtureMock("deepseek-effort-low.json");
    try {
      const res = await handler(
        postRequest({
          model: "deepseek.anthropic.global.deepseek-flash",
          max_tokens: 32,
          messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
        }),
      );
      expect(res.status).toBe(200);
      const sent = JSON.parse(lowMock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect(sent.reasoning_effort).toBe("high");
      expect(sent.model).toBe("deepseek-flash");
      expect(lowMock.requests[0]?.headers["x-api-key"]).toBe("test-deepseek-key");
    } finally {
      lowMock.restore();
    }

    const explicitMock = fixtureMock("deepseek-effort-low.json");
    try {
      const res = await handler(
        postRequest({
          model: "deepseek.anthropic.global.deepseek-flash",
          max_tokens: 32,
          messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
          ccpp_reasoning_effort: "low",
        }),
      );
      expect(res.status).toBe(200);
      const sent = JSON.parse(explicitMock.requests[0]?.body ?? "{}") as Record<string, unknown>;
      expect(sent.reasoning_effort).toBe("low");
    } finally {
      explicitMock.restore();
    }
  });

  test("unsupported/invalid effort errors surface as 400 without fetching", async () => {
    const handler = handlerFor(dispatchConfig());
    const mock = fixtureMock("deepseek-effort-default.json");
    try {
      const res = await handler(
        postRequest({
          model: "deepseek.anthropic.global.deepseek-flash",
          max_tokens: 32,
          messages: [{ role: "user", content: "hi" }],
          ccpp_reasoning_effort: "bogus",
        }),
      );
      expect(res.status).toBe(400);
      const json = (await res.json()) as {
        type?: string;
        error?: { type?: string; message?: string };
      };
      expect(json.type).toBe("error");
      expect(json.error?.type).toBe("invalid_request_error");
      expect(json.error?.message ?? "").toContain("ccpp_reasoning_effort");
      expect(mock.requests).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });
});
