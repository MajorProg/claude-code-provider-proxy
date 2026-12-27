/**
 * Live-test lane helper.
 *
 * Live suites hit real provider endpoints (AWS Bedrock control-plane +
 * runtime, and external providers) using credentials from the environment.
 * They are inherently non-hermetic: they can fail on expired session tokens,
 * provider 429s, or network timeouts. To keep the merge gate (`bun run
 * test:unit`) deterministic, live suites are SKIPPED by default and only run
 * when explicitly opted in via `RUN_LIVE=1` (the `test:live` lane).
 *
 * Usage in a live suite:
 *
 *   import { describeLive, awsCreds } from "./helpers/live.ts";
 *   describeLive("route (against live catalog)", () => {
 *     // ... tests. Inside beforeAll, call awsCreds() for typed creds.
 *   });
 *
 * When live is not enabled (RUN_LIVE unset) the whole block is registered with
 * `describe.skip`, so no `beforeAll` runs and nothing hits the network — the
 * suite reports as skipped, never failed. When `RUN_LIVE=1` is set but the
 * required AWS credentials are missing, `describeLive`/`liveEnabled` FAIL
 * loudly instead of silently skipping every Bedrock suite.
 */
import { describe, test } from "bun:test";

const MISSING_AWS_CREDS_MESSAGE =
  "RUN_LIVE=1 requires AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY — " +
  "live suites must fail loudly instead of silently skipping " +
  "(unset RUN_LIVE for the hermetic lane).";

function hasAwsCreds(): boolean {
  return Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
}

/**
 * True when the live lane is explicitly enabled AND AWS creds are present.
 * Throws when `RUN_LIVE=1` is set without AWS credentials, so a misconfigured
 * live run fails loudly instead of silently skipping every Bedrock suite. With
 * `RUN_LIVE` unset (the hermetic lane) it simply returns false.
 */
export function liveEnabled(): boolean {
  if (process.env.RUN_LIVE !== "1") return false;
  if (!hasAwsCreds()) throw new Error(MISSING_AWS_CREDS_MESSAGE);
  return true;
}

/**
 * `describe` that runs only in the live lane; otherwise `describe.skip`.
 * Keeps live suites from failing the hermetic merge gate. In the live lane
 * (`RUN_LIVE=1`) missing AWS credentials register a FAILING test rather than a
 * skip — a misconfigured live run must be visible.
 */
export function describeLive(name: string, fn: () => void): void {
  if (process.env.RUN_LIVE !== "1") {
    describe.skip(name, fn);
    return;
  }
  if (!hasAwsCreds()) {
    describe(name, () => {
      test("live lane misconfigured: AWS credentials are missing", () => {
        throw new Error(MISSING_AWS_CREDS_MESSAGE);
      });
    });
    return;
  }
  describe(name, fn);
}

export interface AwsCreds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/**
 * Read AWS credentials from the environment for a live suite's `beforeAll`.
 * Only ever called inside a `describeLive` block, so if this throws the live
 * lane was misconfigured (RUN_LIVE=1 without creds) — fail loudly.
 */
export function awsCreds(): AwsCreds {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("Live tests require AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
  }
  const sessionToken = process.env.AWS_SESSION_TOKEN;
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

/**
 * True when a given external-provider API key is present. Live external-provider
 * suites use this to skip individually (a provider key is optional even in the
 * live lane — an operator may not hold an account for every provider).
 */
export function providerKeyPresent(envVar: string): boolean {
  return Boolean(process.env[envVar]);
}

/**
 * Gate for a LIVE suite that depends on ONE external provider's API key rather
 * than on AWS. Unlike {@link liveEnabled} — which requires AWS creds because it
 * gates Bedrock suites — this needs only the live lane flag plus this
 * provider's own key, so an operator holding just, say, a z.ai key can still
 * run the z.ai suite. Default-off is unchanged: with no `RUN_LIVE=1` nothing
 * runs. A provider-key suite skips individually when its own key is absent —
 * that is intentional (you may not hold an account for every provider), unlike
 * the all-suites silent skip that missing AWS creds once caused.
 *
 * Usage:
 *
 *   import { providerLiveEnabled } from "./helpers/live.ts";
 *   describe.if(providerLiveEnabled("ZAI_API_KEY"))("z.ai live", () => { ... });
 */
export function providerLiveEnabled(envVar: string): boolean {
  return process.env.RUN_LIVE === "1" && providerKeyPresent(envVar);
}
