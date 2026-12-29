/**
 * Meta Model API provider tests — `type: "anthropic"` on the native-Anthropic
 * passthrough path (api.meta.ai exposes an Anthropic-Messages-compatible
 * surface, incl. count_tokens; keys start with `LLM_…`).
 *
 * Unit (no network): router yields a passthrough target pointing at
 * {baseUrl}/v1/messages (+ count_tokens path); buildAnthropicHeaders emits
 * x-api-key.
 *
 * Live (gated on META_API_KEY): drives the REAL passthrough handlers
 * (handlePassthroughMessages / handlePassthroughCountTokens) against live
 * api.meta.ai. No mocks (AGENTS.md rule #1).
 */
import { describe, expect, test } from "bun:test";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { BadRequestError, UpstreamError } from "../src/errors.ts";
import { buildAnthropicHeaders } from "../src/http/upstream.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog } from "../src/model/catalog.ts";
import {
  handlePassthroughCountTokens,
  handlePassthroughMessages,
} from "../src/paths/passthrough.ts";
import { route } from "../src/router.ts";
import { providerLiveEnabled } from "./helpers/live.ts";

function metaConfig(
  mapThinkingDisabled: boolean,
  defaultEffort?: "low" | "medium" | "high" | "xhigh" | "max",
): ProxyConfig {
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
      meta: {
        type: "anthropic",
        credential: "test-meta-key",
        auth: "x-api-key",
        baseUrl: "https://api.meta.ai",
        countTokens: true,
        passthroughOutputConfig: true,
        sanitizeUnsupportedServerTools: true,
        ...(mapThinkingDisabled ? { mapThinkingDisabledToLow: true } : {}),
        ...(defaultEffort ? { defaultOutputConfigEffort: defaultEffort } : {}),
        modelsUrl: "https://api.meta.ai/v1/models",
      },
    },
  });
}

const CONFIG: ProxyConfig = metaConfig(true);
const CONFIG_NO_MAP: ProxyConfig = metaConfig(false);
const META_KEY = process.env.META_API_KEY;
const LIVE_MODEL = "muse-spark-1.3";
const EMBER_MODEL = "muse-ember-1.1";
const HDR = { get: () => null };

describe("Meta Model API routing (unit)", () => {
  test("native-Anthropic passthrough target from baseUrl", () => {
    const id = parseCanonicalId(`meta.anthropic.global.${LIVE_MODEL}`);
    const t = route(CONFIG, new Catalog([]), id);
    expect(t.provider).toBe("meta");
    expect(t.backend).toBe("anthropic");
    expect(t.translationPath).toBe("passthrough");
    expect(t.isAnthropic).toBe(true);
    expect(t.origin).toBe("https://api.meta.ai");
    expect(t.path).toBe("https://api.meta.ai/v1/messages");
    expect(t.streamPath).toBe("https://api.meta.ai/v1/messages");
    expect(t.countTokensPath).toBe("https://api.meta.ai/v1/messages/count_tokens");
    expect(t.invocationId).toBe(LIVE_MODEL);
    expect(t.externalAnthropic).toBe(true);
    // Capability flags ride the route (opt-in output_config passthrough + mapping).
    expect(t.passthroughOutputConfig).toBe(true);
    expect(t.mapThinkingDisabledToLow).toBe(true);
    expect(t.sanitizeUnsupportedServerTools).toBe(true);
    // No defaultOutputConfigEffort configured on CONFIG -> absent on the route.
    expect(t.defaultOutputConfigEffort).toBeUndefined();
  });

  test("defaultOutputConfigEffort rides the route when configured", () => {
    const t = route(
      metaConfig(true, "high"),
      new Catalog([]),
      parseCanonicalId(`meta.anthropic.global.${LIVE_MODEL}`),
    );
    expect(t.defaultOutputConfigEffort).toBe("high");
  });

  test("capability flags default off when omitted from the provider config", () => {
    const t = route(
      CONFIG_NO_MAP,
      new Catalog([]),
      parseCanonicalId(`meta.anthropic.global.${LIVE_MODEL}`),
    );
    expect(t.passthroughOutputConfig).toBe(true);
    expect(t.mapThinkingDisabledToLow).toBeUndefined();
  });

  test("buildAnthropicHeaders emits x-api-key for Meta", () => {
    const h = buildAnthropicHeaders(HDR, "test-meta-key", "x-api-key");
    expect(h["x-api-key"]).toBe("test-meta-key");
    expect(h.authorization).toBeUndefined();
    expect(h["content-type"]).toBe("application/json");
  });
});

describe.if(providerLiveEnabled("META_API_KEY"))("Meta Model API live (api.meta.ai)", () => {
  const target = route(
    CONFIG,
    new Catalog([]),
    parseCanonicalId(`meta.anthropic.global.${LIVE_MODEL}`),
  );

  test("non-streaming: passthrough returns a well-formed Anthropic message", async () => {
    const res = await handlePassthroughMessages(
      target,
      HDR,
      META_KEY as string,
      {
        model: "ignored",
        max_tokens: 1024,
        messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
      },
      "x-api-key",
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      type?: string;
      content?: { type?: string }[];
      usage?: { input_tokens?: number };
    };
    expect(json.type).toBe("message");
    expect(Array.isArray(json.content)).toBe(true);
    expect(typeof json.usage?.input_tokens).toBe("number");
  }, 60_000);

  test("streaming: native Anthropic SSE is relayed", async () => {
    const res = await handlePassthroughMessages(
      target,
      HDR,
      META_KEY as string,
      {
        model: "ignored",
        max_tokens: 512,
        stream: true,
        messages: [{ role: "user", content: "say hi" }],
      },
      "x-api-key",
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toContain("event-stream");
    const text = await res.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("event: message_stop");
  }, 60_000);

  test("output_config.effort is forwarded and accepted (muse-ember-1.1)", async () => {
    const t = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`meta.anthropic.global.${EMBER_MODEL}`),
    );
    const res = await handlePassthroughMessages(
      t,
      HDR,
      META_KEY as string,
      {
        model: "ignored",
        max_tokens: 1024,
        output_config: { effort: "max" },
        messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
      },
      "x-api-key",
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { type?: string };
    expect(json.type).toBe("message");
  }, 60_000);

  test("invalid output_config.effort is rejected locally with 400 (not forwarded)", async () => {
    const t = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`meta.anthropic.global.${EMBER_MODEL}`),
    );
    let caught: unknown;
    try {
      await handlePassthroughMessages(
        t,
        HDR,
        META_KEY as string,
        {
          model: "ignored",
          max_tokens: 64,
          output_config: { effort: "bogus" },
          messages: [{ role: "user", content: "OK" }],
        },
        "x-api-key",
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BadRequestError);
    const err = caught as BadRequestError;
    expect(err.status).toBe(400);
    expect(err.type).toBe("invalid_request_error");
    expect(err.message).toContain("output_config.effort");
  }, 30_000);

  test("thinking disabled maps to effort low and succeeds (mapping on)", async () => {
    const t = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`meta.anthropic.global.${EMBER_MODEL}`),
    );
    const res = await handlePassthroughMessages(
      t,
      HDR,
      META_KEY as string,
      {
        model: "ignored",
        max_tokens: 1024,
        thinking: { type: "disabled" },
        messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
      },
      "x-api-key",
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { type?: string };
    expect(json.type).toBe("message");
  }, 60_000);

  test("thinking disabled without mapping: classified upstream 400, not 5xx", async () => {
    const t = route(
      CONFIG_NO_MAP,
      new Catalog([]),
      parseCanonicalId(`meta.anthropic.global.${EMBER_MODEL}`),
    );
    let caught: unknown;
    try {
      await handlePassthroughMessages(
        t,
        HDR,
        META_KEY as string,
        {
          model: "ignored",
          max_tokens: 64,
          thinking: { type: "disabled" },
          messages: [{ role: "user", content: "OK" }],
        },
        "x-api-key",
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    const err = caught as UpstreamError;
    expect(err.status).toBe(400);
    expect(err.upstreamErrorClass).toBe("reasoning_disabled_unsupported");
  }, 30_000);

  test("web_search server tool with max_uses is sanitized and accepted (live-verified fields)", async () => {
    const t = route(
      CONFIG,
      new Catalog([]),
      parseCanonicalId(`meta.anthropic.global.${EMBER_MODEL}`),
    );
    const res = await handlePassthroughMessages(
      t,
      HDR,
      META_KEY as string,
      {
        model: "ignored",
        max_tokens: 512,
        messages: [{ role: "user", content: "Reply with exactly one word: OK. Do not search." }],
        tools: [
          {
            type: "web_search_20250305",
            name: "web_search",
            max_uses: 3,
            allowed_domains: ["example.com"],
            blocked_domains: ["bad.example"],
          },
        ],
      },
      "x-api-key",
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { type?: string };
    expect(json.type).toBe("message");
  }, 60_000);

  test("count_tokens returns an input_tokens number", async () => {
    const res = await handlePassthroughCountTokens(
      target,
      HDR,
      META_KEY as string,
      {
        model: "ignored",
        messages: [{ role: "user", content: "how many tokens is this?" }],
      },
      "x-api-key",
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { input_tokens?: number };
    expect(typeof json.input_tokens).toBe("number");
    expect(json.input_tokens ?? 0).toBeGreaterThan(0);
  }, 30_000);
});
