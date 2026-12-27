/**
 * Live-lane helper semantics (hermetic): RUN_LIVE unset always skips; RUN_LIVE=1
 * without AWS creds fails loudly instead of silently skipping every Bedrock
 * suite. Provider-key suites still skip individually when their own key is
 * absent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { awsCreds, liveEnabled, providerKeyPresent, providerLiveEnabled } from "./helpers/live.ts";

const ENV_KEYS = [
  "RUN_LIVE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CCPP_TEST_UNSET_PROVIDER_KEY",
] as const;

let saved: Record<string, string | undefined> = {};

function snapshotEnv(): void {
  saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
}

function restoreEnv(): void {
  for (const k of ENV_KEYS) {
    const v = saved[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

describe("live helper gating", () => {
  afterEach(() => {
    restoreEnv();
  });

  test("RUN_LIVE unset: liveEnabled/providerLiveEnabled are false even without creds", () => {
    snapshotEnv();
    delete process.env.RUN_LIVE;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.CCPP_TEST_UNSET_PROVIDER_KEY;
    expect(liveEnabled()).toBe(false);
    expect(providerLiveEnabled("CCPP_TEST_UNSET_PROVIDER_KEY")).toBe(false);
    expect(providerKeyPresent("CCPP_TEST_UNSET_PROVIDER_KEY")).toBe(false);
  });

  test("RUN_LIVE=1 without AWS creds: liveEnabled throws loudly", () => {
    snapshotEnv();
    process.env.RUN_LIVE = "1";
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    expect(() => liveEnabled()).toThrow(/RUN_LIVE=1 requires AWS_ACCESS_KEY_ID/);
  });

  test("RUN_LIVE=1 with AWS creds: liveEnabled true and awsCreds returns them", () => {
    snapshotEnv();
    process.env.RUN_LIVE = "1";
    process.env.AWS_ACCESS_KEY_ID = "AKIA-test";
    process.env.AWS_SECRET_ACCESS_KEY = "secret-test";
    delete process.env.AWS_SESSION_TOKEN;
    expect(liveEnabled()).toBe(true);
    expect(awsCreds()).toEqual({ accessKeyId: "AKIA-test", secretAccessKey: "secret-test" });
  });

  test("RUN_LIVE=1 provider suites still gate on their own key individually", () => {
    snapshotEnv();
    process.env.RUN_LIVE = "1";
    delete process.env.CCPP_TEST_UNSET_PROVIDER_KEY;
    expect(providerLiveEnabled("CCPP_TEST_UNSET_PROVIDER_KEY")).toBe(false);
    process.env.CCPP_TEST_UNSET_PROVIDER_KEY = "provider-key";
    expect(providerLiveEnabled("CCPP_TEST_UNSET_PROVIDER_KEY")).toBe(true);
  });
});
