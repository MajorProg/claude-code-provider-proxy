/**
 * blockedModels glob enforcement (R2) — unit tests for the blocklist module
 * and the catalog-discovery listing filter.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import {
  compileModelBlocklist,
  isBlockedCanonicalId,
  MAX_BLOCKLIST_PATTERN_LENGTH,
} from "../src/model/blocklist.ts";
import {
  type DiscoveryClient,
  discoverCatalog,
  discoverExternalCatalog,
} from "../src/model/catalog.ts";
import { type FetchMock, installFetchMock, type MockResponseSpec } from "./helpers/fetch-mock.ts";

describe("compileModelBlocklist glob semantics", () => {
  test("'*' matches any sequence; '?' matches exactly one character", () => {
    const blocked = compileModelBlocklist(["meta.*", "*muse-ember*"]);
    expect(blocked("meta.anthropic.global.muse-ember-1.1")).toBe(true);
    expect(blocked("deepseek.anthropic.global.deepseek-chat")).toBe(false);

    const single = compileModelBlocklist(["zai.anthropic.global.glm-?.?"]);
    expect(single("zai.anthropic.global.glm-5.3")).toBe(true);
    expect(single("zai.anthropic.global.glm-5.30")).toBe(false);
    expect(single("zai.anthropic.global.glm-50.3")).toBe(false);
  });

  test("'*' can match the empty sequence", () => {
    const blocked = compileModelBlocklist(["foo*bar"]);
    expect(blocked("foobar")).toBe(true);
    expect(blocked("foo-x-bar")).toBe(true);
  });

  test("match is anchored to the full canonical id", () => {
    const blocked = compileModelBlocklist(["meta.*", "anthropic.global"]);
    expect(blocked("xmeta.anthropic.global.muse-ember-1.1")).toBe(false);
    expect(blocked("anthropic.global")).toBe(true);
    // A suffix-only pattern never matches a longer id.
    expect(compileModelBlocklist(["muse-ember-1.1"])("meta.anthropic.global.muse-ember-1.1")).toBe(
      false,
    );
    // A trailing newline is not a full-string match.
    expect(compileModelBlocklist(["a.b"])("a.b\n")).toBe(false);
  });

  test("match is case-sensitive", () => {
    const blocked = compileModelBlocklist(["meta.*"]);
    expect(blocked("Meta.anthropic.global.muse-ember-1.1")).toBe(false);
  });

  test("regex metacharacters in a pattern are literal", () => {
    const dot = compileModelBlocklist(["a.b"]);
    expect(dot("a.b")).toBe(true);
    expect(dot("axb")).toBe(false);

    const plus = compileModelBlocklist(["a+b"]);
    expect(plus("a+b")).toBe(true);
    expect(plus("aab")).toBe(false);

    const brackets = compileModelBlocklist(["[x]"]);
    expect(brackets("[x]")).toBe(true);
    expect(brackets("x")).toBe(false);
  });

  test("an empty pattern list blocks nothing", () => {
    const blocked = compileModelBlocklist([]);
    expect(blocked("meta.anthropic.global.muse-ember-1.1")).toBe(false);
  });

  test("pattern length is capped at 256 characters and must be non-empty string", () => {
    const max = "a".repeat(MAX_BLOCKLIST_PATTERN_LENGTH);
    expect(compileModelBlocklist([max])(max)).toBe(true);
    expect(() => compileModelBlocklist(["a".repeat(MAX_BLOCKLIST_PATTERN_LENGTH + 1)])).toThrow(
      /config\.blockedModels\[0\]/,
    );
    expect(() => compileModelBlocklist([""])).toThrow(/config\.blockedModels\[0\]/);
    expect(() => compileModelBlocklist([42 as unknown as string])).toThrow(
      /config\.blockedModels\[0\]/,
    );
  });

  test("a frozen glob array hits the compiled cache; an unfrozen one does not", () => {
    const frozen = Object.freeze(["meta.*"]);
    expect(compileModelBlocklist(frozen)).toBe(compileModelBlocklist(frozen));
    const mutable = ["meta.*"];
    expect(compileModelBlocklist(mutable)).not.toBe(compileModelBlocklist(mutable));
  });
});

describe("isBlockedCanonicalId", () => {
  test("undefined or empty globs never block", () => {
    expect(isBlockedCanonicalId("meta.anthropic.global.muse-ember-1.1", undefined)).toBe(false);
    expect(isBlockedCanonicalId("meta.anthropic.global.muse-ember-1.1", [])).toBe(false);
  });

  test("reports matching and non-matching canonical ids", () => {
    const globs = ["meta.*", "*muse-ember*"];
    expect(isBlockedCanonicalId("meta.anthropic.global.muse-ember-1.1", globs)).toBe(true);
    expect(isBlockedCanonicalId("zai.anthropic.global.glm-5.3", globs)).toBe(false);
  });
});

function discoveryConfig(blockedModels?: readonly string[]): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["k"] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      bedrock: {
        credential: "bedrock-api-key-test",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
      ext: {
        type: "anthropic",
        credential: "ext-key",
        auth: "x-api-key",
        baseUrl: "https://api.example.com/v1",
        modelsUrl: "https://api.example.com/v1/models",
      },
    },
    ...(blockedModels !== undefined ? { blockedModels } : {}),
    logging: { enabled: false, dir: "./logs", systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: false },
  });
}

/** Stub Bedrock discovery client returning two foundation models per region. */
function fakeClient(): DiscoveryClient {
  const client = {
    async listFoundationModels(): Promise<unknown[]> {
      return [
        {
          modelId: "vendor.muse-ember-1.1",
          inferenceTypesSupported: ["ON_DEMAND"],
          modelLifecycle: { status: "ACTIVE" },
        },
        {
          modelId: "vendor.keep-me",
          inferenceTypesSupported: ["ON_DEMAND"],
          modelLifecycle: { status: "ACTIVE" },
        },
      ];
    },
    async listInferenceProfiles(): Promise<unknown[]> {
      return [];
    },
    async listMantleModels(): Promise<unknown[]> {
      return [];
    },
  };
  return client as unknown as DiscoveryClient;
}

let mock: FetchMock | undefined;
afterEach(() => {
  mock?.restore();
  mock = undefined;
});

function useMock(spec: MockResponseSpec): FetchMock {
  mock = installFetchMock(spec);
  return mock;
}

describe("catalog discovery filters blocked models out of listings", () => {
  test("discoverExternalCatalog drops models matched by blockedModels", async () => {
    useMock({
      status: 200,
      json: { data: [{ id: "models/muse-ember-1.1" }, { id: "models/keep-me" }] },
    });
    const { models } = await discoverExternalCatalog(
      discoveryConfig(["ext.anthropic.global.muse-*"]),
    );
    expect(models.map((m) => m.nativeModelId)).toEqual(["keep-me"]);
  });

  test("discoverCatalog drops blocked Bedrock and external models", async () => {
    useMock({ status: 200, json: { data: [{ id: "muse-ember-1.1" }, { id: "ext-keep" }] } });
    const catalog = await discoverCatalog(
      discoveryConfig(["ext.anthropic.global.muse-*", "bedrock.converse.us.vendor.muse-*"]),
      fakeClient(),
    );
    expect(catalog.models.map((m) => m.nativeModelId).sort()).toEqual([
      "ext-keep",
      "vendor.keep-me",
    ]);
  });
});
