/**
 * CLI index.ts pure-seam tests (hermetic; temp files, no process spawns).
 *
 * Covers argument parsing, env-derived helpers, and local-mode pid/path logic.
 * The spawn/orchestration functions (cmdUp/localUp/compose/…) are intentionally
 * not unit-tested here — they shell out to bun/docker and are covered by the
 * live/manual run modes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeModels,
  configDiagnostics,
  isProxyCommandLine,
  localPaths,
  normalizeClaudeBaseUrl,
  parseArgs,
  pidAlive,
  portValue,
  processCommandLineFor,
  readPid,
  resolveBindIp,
  resolveClaudeBaseUrl,
  resolveSoundPlayer,
} from "../src/cli/index.ts";
import { validateConfig } from "../src/config.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ccpp-cli-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("parseArgs", () => {
  test("defaults to the help command with no mode/rotate", () => {
    expect(parseArgs([])).toEqual({
      command: "help",
      mode: undefined,
      rotate: false,
      arg: undefined,
      baseUrl: undefined,
      configPath: undefined,
    });
  });

  test("first positional is the command; --local/--docker set mode; --rotate flag", () => {
    expect(parseArgs(["up", "--local"])).toEqual({
      command: "up",
      mode: "local",
      rotate: false,
      arg: undefined,
      baseUrl: undefined,
      configPath: undefined,
    });
    expect(parseArgs(["setup", "--docker", "--rotate"])).toEqual({
      command: "setup",
      mode: "docker",
      rotate: true,
      arg: undefined,
      baseUrl: undefined,
      configPath: undefined,
    });
  });

  test("later mode flag wins; extra positionals are ignored", () => {
    expect(parseArgs(["status", "--local", "--docker", "extra"])).toEqual({
      command: "status",
      mode: "docker",
      rotate: false,
      arg: "extra",
      baseUrl: undefined,
      configPath: undefined,
    });
  });

  test("unknown dash-flags are ignored (not treated as the command)", () => {
    expect(parseArgs(["--rotate", "restart"])).toEqual({
      command: "restart",
      mode: undefined,
      rotate: true,
      arg: undefined,
      baseUrl: undefined,
      configPath: undefined,
    });
  });

  test("--base-url accepts both '--base-url <url>' and '--base-url=<url>' forms", () => {
    expect(parseArgs(["config-claude", "--base-url", "http://192.168.1.90:8787"])).toEqual({
      command: "config-claude",
      mode: undefined,
      rotate: false,
      arg: undefined,
      baseUrl: "http://192.168.1.90:8787",
      configPath: undefined,
    });
    expect(parseArgs(["config-claude", "--base-url=http://192.168.1.90:8787"])).toEqual({
      command: "config-claude",
      mode: undefined,
      rotate: false,
      arg: undefined,
      baseUrl: "http://192.168.1.90:8787",
      configPath: undefined,
    });
    // The value is consumed, not mistaken for a positional.
    expect(
      parseArgs(["config-claude", "--base-url", "https://nas.example:8787", "sound.wav"]).arg,
    ).toBe("sound.wav");
  });

  test("--base-url without a value yields '' (resolution dies on it); last occurrence wins", () => {
    expect(parseArgs(["config-claude", "--base-url"]).baseUrl).toBe("");
    expect(parseArgs(["config-claude", "--base-url="]).baseUrl).toBe("");
    expect(parseArgs(["config-claude", "--base-url", "--rotate"]).baseUrl).toBe("");
    expect(
      parseArgs([
        "config-claude",
        "--base-url=http://a.example:1",
        "--base-url",
        "http://b.example:2",
      ]).baseUrl,
    ).toBe("http://b.example:2");
  });
});

describe("normalizeClaudeBaseUrl / resolveClaudeBaseUrl", () => {
  test("normalize trims, strips trailing slashes, and keeps the rest exact", () => {
    expect(normalizeClaudeBaseUrl("http://192.168.1.90:8787")).toBe("http://192.168.1.90:8787");
    expect(normalizeClaudeBaseUrl("http://192.168.1.90:8787/")).toBe("http://192.168.1.90:8787");
    expect(normalizeClaudeBaseUrl("  https://nas.example:8787///  ")).toBe(
      "https://nas.example:8787",
    );
    expect(normalizeClaudeBaseUrl("http://nas.example:8787/proxy/")).toBe(
      "http://nas.example:8787/proxy",
    );
  });

  test("normalize rejects empty, non-http(s), hostless, and whitespace-bearing values", () => {
    for (const bad of [
      "",
      "   ",
      "192.168.1.90:8787",
      "ftp://192.168.1.90:8787",
      "http://",
      "https://",
      "http://a b:8787",
      "not a url",
      "http://host:99999",
    ]) {
      expect(normalizeClaudeBaseUrl(bad)).toBeNull();
    }
  });

  test("strips trailing slashes from the pathname only, preserving query and fragment", () => {
    expect(normalizeClaudeBaseUrl("http://nas.example:8787/proxy/?a=b#frag")).toBe(
      "http://nas.example:8787/proxy?a=b#frag",
    );
    expect(normalizeClaudeBaseUrl("http://nas.example:8787/?q=http://x/")).toBe(
      "http://nas.example:8787?q=http://x/",
    );
    expect(normalizeClaudeBaseUrl("https://nas.example:8787/path/?x=1#y/")).toBe(
      "https://nas.example:8787/path?x=1#y/",
    );
    expect(normalizeClaudeBaseUrl("http://nas.example:8787/a//b///?z=1")).toBe(
      "http://nas.example:8787/a//b?z=1",
    );
  });

  test("rejects embedded credentials in the base URL", () => {
    expect(normalizeClaudeBaseUrl("http://user:pass@nas.example:8787")).toBeNull();
    expect(normalizeClaudeBaseUrl("http://user@nas.example:8787")).toBeNull();
  });

  test("precedence: flag > .env CLAUDE_BASE_URL > http://127.0.0.1:<PORT> default", () => {
    const env = join(dir, ".env");
    writeFileSync(env, "PORT=9999\nCLAUDE_BASE_URL=http://192.168.1.90:8787/\n");
    // Flag wins over the .env value (and is normalized).
    expect(resolveClaudeBaseUrl("https://flag.example:1234/", env)).toBe(
      "https://flag.example:1234",
    );
    // No flag -> .env value.
    expect(resolveClaudeBaseUrl(undefined, env)).toBe("http://192.168.1.90:8787");

    // Blank .env value -> default with the .env PORT.
    writeFileSync(env, "PORT=9999\nCLAUDE_BASE_URL=  \n");
    expect(resolveClaudeBaseUrl(undefined, env)).toBe("http://127.0.0.1:9999");

    // No CLAUDE_BASE_URL and no PORT -> default port.
    writeFileSync(env, "OTHER=1\n");
    expect(resolveClaudeBaseUrl(undefined, env)).toBe("http://127.0.0.1:8787");
  });
});

describe("portValue", () => {
  test("returns PORT from .env when set", () => {
    const env = join(dir, ".env");
    writeFileSync(env, "PORT=9999\n");
    expect(portValue(env)).toBe("9999");
  });

  test("falls back to the default when PORT is unset/empty", () => {
    const env = join(dir, ".env");
    writeFileSync(env, "OTHER=1\n");
    expect(portValue(env)).toBe("8787");
    // Missing file -> default too.
    expect(portValue(join(dir, "nope.env"))).toBe("8787");
  });

  test("rejects non-integer / out-of-range / injected PORT values and falls back", () => {
    const env = join(dir, ".env");
    for (const bad of [
      "0",
      "65536",
      "abc",
      "8787@evil.com",
      "-1",
      "80.5",
      "1e4",
      "999999999999999999999",
    ]) {
      writeFileSync(env, `PORT=${bad}\n`);
      expect(portValue(env)).toBe("8787");
    }
    // Whitespace and leading zeros are normalized to the canonical integer.
    writeFileSync(env, 'PORT=" 9999 "\n');
    expect(portValue(env)).toBe("9999");
    writeFileSync(env, "PORT=0080\n");
    expect(portValue(env)).toBe("80");
  });

  test("resolveClaudeBaseUrl fallback port is validated (no host injection)", () => {
    const env = join(dir, ".env");
    writeFileSync(env, "PORT=8787@evil.com\n");
    expect(resolveClaudeBaseUrl(undefined, env)).toBe("http://127.0.0.1:8787");
  });
});

describe("process identity helpers", () => {
  test("isProxyCommandLine recognizes the spawned server command line", () => {
    expect(isProxyCommandLine("bun run /srv/app/src/server.ts")).toBe(true);
    expect(isProxyCommandLine("bun src\\server.ts")).toBe(true);
    expect(isProxyCommandLine("node unrelated.js")).toBe(false);
    expect(isProxyCommandLine(null)).toBe(false);
  });

  test("processCommandLineFor uses ps on POSIX and powershell on Windows", () => {
    const seen: { cmd: string; args: string[] }[] = [];
    const fake = (cmd: string, args: string[]) => {
      seen.push({ cmd, args });
      return "bun run /srv/app/src/server.ts";
    };
    expect(processCommandLineFor(123, "linux", fake)).toBe("bun run /srv/app/src/server.ts");
    expect(seen[0]?.cmd).toBe("ps");
    expect(seen[0]?.args).toEqual(["-p", "123", "-o", "command="]);

    expect(processCommandLineFor(456, "win32", fake)).toBe("bun run /srv/app/src/server.ts");
    expect(seen[1]?.cmd).toBe("powershell");
    expect(seen[1]?.args.join(" ")).toContain("Win32_Process");
    expect(seen[1]?.args.join(" ")).toContain("ProcessId=456");
  });

  test("processCommandLineFor returns null on empty output or a throwing probe", () => {
    expect(processCommandLineFor(1, "linux", () => null)).toBeNull();
    expect(processCommandLineFor(1, "linux", () => "")).toBeNull();
    expect(
      processCommandLineFor(1, "linux", () => {
        throw new Error("ps failed");
      }),
    ).toBeNull();
  });
});

describe("claudeModels", () => {
  test("reads the family from .env with fallbacks; legacy SMALL_FAST flagged", () => {
    const env = join(dir, ".env");
    writeFileSync(
      env,
      "ANTHROPIC_MODEL= bedrock.converse.global.anthropic.claude-x \nANTHROPIC_SMALL_FAST_MODEL=bedrock.mantle.us.qwen.q\n",
    );
    expect(claudeModels(env)).toEqual({
      mainModel: "bedrock.converse.global.anthropic.claude-x",
      fastModel: "bedrock.mantle.us.qwen.q",
      sonnetModel: "bedrock.converse.global.anthropic.claude-x",
      haikuModel: "bedrock.mantle.us.qwen.q",
      opusModel: "bedrock.converse.global.anthropic.claude-x",
      fableModel: "bedrock.converse.global.anthropic.claude-x",
      defaultModel: "bedrock.converse.global.anthropic.claude-x",
      subagentModel: "bedrock.mantle.us.qwen.q",
      legacySmallFast: true,
      maxContextTokens: undefined,
      customModelOption: undefined,
      customModelOptionName: undefined,
      customModelOptionDescription: undefined,
      aliasMeta: {},
      extraEnv: {},
    });
  });

  test("explicit alias pins win; legacySmallFast clears when HAIKU is explicit", () => {
    const env = join(dir, ".env");
    writeFileSync(
      env,
      [
        "ANTHROPIC_MODEL=bedrock.converse.global.anthropic.claude-x",
        "ANTHROPIC_SMALL_FAST_MODEL=bedrock.mantle.us.qwen.q",
        "ANTHROPIC_DEFAULT_SONNET_MODEL= bedrock.mantle.eu.anthropic.claude-sonnet-5 ",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL=bedrock.mantle.eu.anthropic.claude-haiku-4-5",
        "ANTHROPIC_DEFAULT_OPUS_MODEL=virtual.anthropic.global.opus-like",
        "ANTHROPIC_DEFAULT_FABLE_MODEL=virtual.anthropic.global.fable-like",
        "ANTHROPIC_DEFAULT_MODEL=virtual.anthropic.global.sonnet-like",
        "CLAUDE_CODE_SUBAGENT_MODEL=virtual.anthropic.global.haiku-like",
        "",
      ].join("\n"),
    );
    expect(claudeModels(env)).toEqual({
      mainModel: "bedrock.converse.global.anthropic.claude-x",
      fastModel: "bedrock.mantle.us.qwen.q",
      sonnetModel: "bedrock.mantle.eu.anthropic.claude-sonnet-5",
      haikuModel: "bedrock.mantle.eu.anthropic.claude-haiku-4-5",
      opusModel: "virtual.anthropic.global.opus-like",
      fableModel: "virtual.anthropic.global.fable-like",
      defaultModel: "virtual.anthropic.global.sonnet-like",
      subagentModel: "virtual.anthropic.global.haiku-like",
      legacySmallFast: false,
      maxContextTokens: undefined,
      customModelOption: undefined,
      customModelOptionName: undefined,
      customModelOptionDescription: undefined,
      aliasMeta: {},
      extraEnv: {},
    });
  });

  test("reads per-alias display/capability metadata into aliasMeta", () => {
    const env = join(dir, ".env");
    writeFileSync(
      env,
      [
        "ANTHROPIC_MODEL=virtual.anthropic.global.sonnet-like",
        "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME= Opus tier ",
        "ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES=thinking,effort",
        "ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION=GLM-first",
        "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME=Sonnet tier",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES=thinking",
        "",
      ].join("\n"),
    );
    expect(claudeModels(env).aliasMeta).toEqual({
      opus: { name: "Opus tier", capabilities: "thinking,effort" },
      fable: { description: "GLM-first" },
      sonnet: { name: "Sonnet tier" },
      haiku: { capabilities: "thinking" },
    });
  });

  test("blank metadata vars are ignored and omit the alias entry", () => {
    const env = join(dir, ".env");
    writeFileSync(
      env,
      "ANTHROPIC_MODEL=virtual.anthropic.global.sonnet-like\nANTHROPIC_DEFAULT_OPUS_MODEL_NAME=   \n",
    );
    expect(claudeModels(env).aliasMeta).toEqual({});
  });

  test("reads the custom-model-option family when present", () => {
    const env = join(dir, ".env");
    writeFileSync(
      env,
      [
        "ANTHROPIC_MODEL=virtual.anthropic.global.sonnet-like",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL=virtual.anthropic.global.haiku-like",
        "ANTHROPIC_CUSTOM_MODEL_OPTION=virtual.anthropic.global.opus-like",
        "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME=Opus-like tier",
        "",
      ].join("\n"),
    );
    const models = claudeModels(env);
    expect(models.customModelOption).toBe("virtual.anthropic.global.opus-like");
    expect(models.customModelOptionName).toBe("Opus-like tier");
    expect(models.customModelOptionDescription).toBeUndefined();
    expect(models.legacySmallFast).toBe(false);
  });

  test("reads CLAUDE_CODE_MAX_CONTEXT_TOKENS when set (trimmed)", () => {
    const env = join(dir, ".env");
    writeFileSync(
      env,
      [
        "ANTHROPIC_MODEL=zai.anthropic.global.glm-5.3",
        "ANTHROPIC_SMALL_FAST_MODEL=zai.anthropic.global.glm-5.3-flash",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS= 1000000 ",
        "",
      ].join("\n"),
    );
    expect(claudeModels(env).maxContextTokens).toBe("1000000");
  });

  test("reads optional Claude Code client switches into extraEnv (trimmed, blanks skipped)", () => {
    const env = join(dir, ".env");
    writeFileSync(
      env,
      [
        "ANTHROPIC_MODEL=virtual.anthropic.global.sonnet-like",
        "ENABLE_TOOL_SEARCH= true ",
        "CLAUDE_CODE_AUTO_MODE_SERVER=0",
        "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=",
        "",
      ].join("\n"),
    );
    expect(claudeModels(env).extraEnv).toEqual({
      ENABLE_TOOL_SEARCH: "true",
      CLAUDE_CODE_AUTO_MODE_SERVER: "0",
    });
  });

  test("maxContextTokens is undefined when the key is absent or blank", () => {
    const env = join(dir, ".env");
    writeFileSync(
      env,
      [
        "ANTHROPIC_MODEL=zai.anthropic.global.glm-5.3",
        "ANTHROPIC_SMALL_FAST_MODEL=zai.anthropic.global.glm-5.3-flash",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS=",
        "",
      ].join("\n"),
    );
    expect(claudeModels(env).maxContextTokens).toBeUndefined();
  });
});

describe("resolveBindIp", () => {
  const saved = process.env.BIND_IP;
  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, "BIND_IP");
    else process.env.BIND_IP = saved;
  });

  test("an existing .env BIND_IP is returned AND mirrored into process.env", () => {
    // Regression: a first-run setup wrote BIND_IP to .env but never exported it,
    // so the docker-compose child (which interpolates ${BIND_IP} from the env)
    // failed until a second run. resolveBindIp must populate process.env too.
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "BIND_IP=192.168.1.50\nPORT=8787\n");
    Reflect.deleteProperty(process.env, "BIND_IP");

    const result = resolveBindIp(envPath);

    expect(result).toBe("192.168.1.50");
    expect(process.env.BIND_IP).toBe("192.168.1.50");
  });

  test("trims surrounding whitespace before exporting", () => {
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "BIND_IP=  10.0.0.7  \n");
    Reflect.deleteProperty(process.env, "BIND_IP");

    expect(resolveBindIp(envPath)).toBe("10.0.0.7");
    expect(process.env.BIND_IP).toBe("10.0.0.7");
  });
});

describe("localPaths", () => {
  test("derives pid/log/logDir under <root>/logs", () => {
    const p = localPaths("/srv/app");
    expect(p.logDir).toBe(join("/srv/app", "logs"));
    expect(p.pid).toBe(join("/srv/app", "logs", "proxy.pid"));
    expect(p.log).toBe(join("/srv/app", "logs", "proxy.local.log"));
  });
});

describe("readPid", () => {
  test("returns null when the pid file is absent", () => {
    expect(readPid(join(dir, "proxy.pid"))).toBeNull();
  });

  test("parses a positive integer pid", () => {
    const f = join(dir, "proxy.pid");
    writeFileSync(f, "12345\n");
    expect(readPid(f)).toBe(12345);
  });

  test("rejects non-positive / non-integer contents", () => {
    const f = join(dir, "proxy.pid");
    writeFileSync(f, "not-a-number");
    expect(readPid(f)).toBeNull();
    writeFileSync(f, "0");
    expect(readPid(f)).toBeNull();
    writeFileSync(f, "-9");
    expect(readPid(f)).toBeNull();
  });
});

describe("pidAlive", () => {
  test("the current process is alive", () => {
    expect(pidAlive(process.pid)).toBe(true);
  });

  test("an unused high pid is not alive", () => {
    // 2^30-ish pid that won't exist; process.kill(pid,0) -> ESRCH.
    expect(pidAlive(1_073_741_823)).toBe(false);
  });
});

describe("configDiagnostics (doctor's config check)", () => {
  const BASE = {
    server: { host: "127.0.0.1", port: 8787 },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {},
    logging: { enabled: false },
    chatPage: { enabled: false },
  };

  test("flags an ephemeral inbound key and load warnings", () => {
    const cfg = validateConfig({ ...BASE, inboundAuth: { keys: [] } });
    const lines = configDiagnostics(Object.freeze({ ...cfg, loadWarnings: ["SOME_VAR"] }));
    const text = lines.map((l) => `${l.level}: ${l.line}`).join("\n");
    expect(text).toContain("EPHEMERAL");
    expect(text).toContain("SOME_VAR");
    expect(lines.every((l) => l.level === "warn")).toBe(true);
  });

  test("reports a persistent-key provider as ok and an inactive provider with its reason", () => {
    const cfg = validateConfig({
      ...BASE,
      inboundAuth: { keys: ["k"] },
      providers: {
        zai: {
          type: "anthropic",
          credential: "zai-key",
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          countTokens: true,
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
        alibaba: {
          type: "anthropic",
          credential: "sk",
          auth: "x-api-key",
          countTokens: true,
          regions: {
            "eu-central-1": {
              hostTemplate: "{workspaceId}.eu-central-1.maas.aliyuncs.com",
              workspaceId: "",
              modelsUrl: "https://.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
            },
          },
        },
      },
    });
    const lines = configDiagnostics(cfg);
    const zai = lines.find((l) => l.line.includes("zai"));
    const eu = lines.find((l) => l.line.includes("alibaba:eu-central-1"));
    expect(zai?.level).toBe("ok");
    expect(eu?.level).toBe("warn");
    expect(eu?.line).toContain("workspaceId is empty");
  });

  test("warns for a non-region provider whose credential is a placeholder", () => {
    const cfg = validateConfig({
      ...BASE,
      inboundAuth: { keys: ["k"] },
      providers: {
        zai: {
          type: "anthropic",
          credential: "REPLACE_ME",
          auth: "bearer",
          baseUrl: "https://api.z.ai/api/anthropic",
          modelsUrl: "https://api.z.ai/api/paas/v4/models",
        },
      },
    });
    const lines = configDiagnostics(cfg);
    expect(
      lines.some((l) => l.level === "warn" && l.line.includes("zai: skipped — credential")),
    ).toBe(true);
  });

  test("warns for a region whose inherited credential is a placeholder", () => {
    const cfg = validateConfig({
      ...BASE,
      inboundAuth: { keys: ["k"] },
      providers: {
        alibaba: {
          type: "anthropic",
          credential: "REPLACE_ME",
          auth: "x-api-key",
          countTokens: true,
          regions: {
            "eu-central-1": {
              hostTemplate: "{workspaceId}.eu-central-1.maas.aliyuncs.com",
              workspaceId: "ws-1",
              region: "eu-central-1",
              modelsUrl: "https://ws-1.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/models",
            },
          },
        },
      },
    });
    const lines = configDiagnostics(cfg);
    expect(
      lines.some(
        (l) => l.level === "warn" && l.line.includes("alibaba:eu-central-1: skipped — credential"),
      ),
    ).toBe(true);
  });
});

describe("resolveSoundPlayer (ping watcher)", () => {
  test("macOS always resolves to afplay (no existence probe needed)", () => {
    expect(resolveSoundPlayer("macos")).toEqual({ cmd: "afplay", baseArgs: [] });
    expect(resolveSoundPlayer("macos", () => false)).toEqual({ cmd: "afplay", baseArgs: [] });
  });

  test("Linux picks the first available player with quiet flags", () => {
    expect(resolveSoundPlayer("linux", (c) => c === "paplay")).toEqual({
      cmd: "paplay",
      baseArgs: [],
    });
    expect(resolveSoundPlayer("linux", (c) => c === "ffplay")).toEqual({
      cmd: "ffplay",
      baseArgs: ["-nodisp", "-autoexit", "-loglevel", "quiet"],
    });
    expect(resolveSoundPlayer("linux", () => false)).toBeNull();
  });

  test("Windows has no built-in player", () => {
    expect(resolveSoundPlayer("windows")).toBeNull();
  });
});
