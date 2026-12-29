/**
 * Version + health surface (R26): src/version.ts, GET /api/hello JSON, HEAD
 * probe unchanged, and CLI `--version` / `version`.
 *
 * Drives the real version module, the real createFetchHandler with a minimal
 * Runtime stub, and the real CLI main() in-process (stdout captured).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, realCliEnv } from "../src/cli/index.ts";
import { validateConfig } from "../src/config.ts";
import { createFetchHandler, type Runtime } from "../src/server.ts";
import { commitSha, gitCommitSha, VERSION } from "../src/version.ts";

const KEY = "ccpp-version-test-key";

function handler() {
  const config = validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: [KEY] },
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
    logging: { enabled: false, dir: "./logs", systemDir: "system", sessionDir: "sessions" },
    chatPage: { enabled: true },
  });
  const runtime = {
    config,
    tokenProvider: async () => "unused-in-these-tests",
    catalogManager: { current: () => ({ models: [], sources: [] }), stop: () => {} },
    logStore: { isEnabled: () => false, captureActive: () => false },
  };
  return createFetchHandler(
    () => runtime as unknown as Runtime,
    async () => undefined,
    "inference",
  );
}

type WriteSink = { write: unknown };
function captureSink(target: NodeJS.WriteStream, sink: string[]): () => void {
  const original = target.write.bind(target);
  (target as unknown as WriteSink).write = (chunk: string) => {
    sink.push(String(chunk));
    return true;
  };
  return () => {
    (target as unknown as WriteSink).write = original;
  };
}

async function captureStdout(fn: () => Promise<unknown>): Promise<string> {
  const out: string[] = [];
  const restore = captureSink(process.stdout, out);
  try {
    await fn();
    return out.join("");
  } finally {
    restore();
  }
}

describe("version constants", () => {
  test("VERSION mirrors package.json (bumped to 0.2.0)", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
    expect(VERSION).toBe("0.2.0");
  });

  test("commitSha prefers CCPP_COMMIT from the env", () => {
    expect(commitSha({ CCPP_COMMIT: "deadbeef" })).toBe("deadbeef");
    expect(commitSha({ CCPP_COMMIT: "  cafebabe  " })).toBe("cafebabe");
  });

  test("commitSha falls back to the cached git short SHA", () => {
    const first = commitSha({});
    expect(first).toMatch(/^[0-9a-f]{7,40}$/);
    const originalSpawn = Bun.spawnSync;
    Bun.spawnSync = (() => {
      throw new Error("git spawn should not run once the SHA is cached");
    }) as typeof Bun.spawnSync;
    try {
      expect(commitSha({ CCPP_COMMIT: "" })).toBe(first);
    } finally {
      Bun.spawnSync = originalSpawn;
    }
  });

  test("gitCommitSha returns a short SHA in this repo and unknown elsewhere", () => {
    expect(gitCommitSha()).toMatch(/^[0-9a-f]{7,40}$/);
    const dir = mkdtempSync(join(tmpdir(), "ccpp-version-nogit-"));
    try {
      expect(gitCommitSha(dir)).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("gitCommitSha returns unknown when git cannot be spawned", () => {
    const parent = mkdtempSync(join(tmpdir(), "ccpp-version-missing-"));
    try {
      // A missing cwd makes Bun.spawnSync throw (ENOENT), exercising the
      // catch arm that keeps a missing/unusable git from crashing the proxy.
      expect(gitCommitSha(join(parent, "no-such-dir"))).toBe("unknown");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("GET /api/hello version JSON", () => {
  const savedCommit = process.env.CCPP_COMMIT;
  afterEach(() => {
    if (savedCommit === undefined) Reflect.deleteProperty(process.env, "CCPP_COMMIT");
    else process.env.CCPP_COMMIT = savedCommit;
  });

  test("GET /api/hello returns status, version and commit without auth", async () => {
    const res = await handler()(new Request("http://localhost/api/hello"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      status: "ok",
      version: VERSION,
      commit: commitSha(),
    });
  });

  test("GET /api/hello reports the CCPP_COMMIT env override", async () => {
    process.env.CCPP_COMMIT = "envsha123";
    const res = await handler()(new Request("http://localhost/api/hello"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      version: VERSION,
      commit: "envsha123",
    });
  });

  test("HEAD /api/hello remains a 204 probe", async () => {
    const res = await handler()(new Request("http://localhost/api/hello", { method: "HEAD" }));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });
});

describe("CLI version output", () => {
  const savedCommit = process.env.CCPP_COMMIT;
  afterEach(() => {
    if (savedCommit === undefined) Reflect.deleteProperty(process.env, "CCPP_COMMIT");
    else process.env.CCPP_COMMIT = savedCommit;
  });

  test("`--version` and `version` print ccpp <version> (<commit>)", async () => {
    process.env.CCPP_COMMIT = "abc1234";
    for (const argv of [["--version"], ["version"]]) {
      const stdout = await captureStdout(() => main(argv, realCliEnv));
      expect(stdout).toBe(`ccpp ${VERSION} (abc1234)\n`);
    }
  });

  test("help lists the version command", async () => {
    const stdout = await captureStdout(() => main(["help"], realCliEnv));
    expect(stdout).toContain("version");
  });
});
