/**
 * CLI pure/temp-dir seam tests — hermetic (real temp files, no network, no
 * process spawns). Covers Task 9 (F5).
 *
 * - src/cli/claude.ts: claudeSettingsPath (pure path), backupClaudeSettings
 *   (timestamped copy in a temp dir, 0o600 perms, no-op when the source is
 *   absent). writeClaudeSettings is NOT exercised here: it targets the real
 *   ~/.claude/settings.json and would clobber the developer's file.
 * - src/cli/util.ts: currentPlatform/isWindows (OS bucketing) + the colored
 *   logging helpers (NO_COLOR / non-TTY => plain text).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { backupClaudeSettings, buildClaudeEnv, claudeSettingsPath } from "../src/cli/claude.ts";
import { bold, currentPlatform, isWindows, ok, warn } from "../src/cli/util.ts";

describe("claudeSettingsPath", () => {
  test("resolves to ~/.claude/settings.json under the home dir", () => {
    const p = claudeSettingsPath();
    expect(p).toBe(join(homedir(), ".claude", "settings.json"));
  });
});

describe("backupClaudeSettings", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccpp-claude-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns null and creates nothing when the source file is absent", () => {
    const missing = join(dir, "settings.json");
    expect(backupClaudeSettings(missing)).toBeNull();
    expect(existsSync(missing)).toBe(false);
  });

  test("copies an existing file to a timestamped backup and preserves content", () => {
    const file = join(dir, "settings.json");
    const content = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "ccpp_secret" } });
    writeFileSync(file, content);

    const fixedNow = new Date(2026, 7, 28, 17, 5, 6); // 2026-08-28T17:05:06 local
    const backup = backupClaudeSettings(file, fixedNow);

    expect(backup).toBe(`${file}.backup-20260828T170506`);
    expect(backup).not.toBeNull();
    if (backup) {
      expect(existsSync(backup)).toBe(true);
      expect(readFileSync(backup, "utf8")).toBe(content);
    }
    // The original is left in place (a backup is a copy, not a move).
    expect(existsSync(file)).toBe(true);
  });

  test("the backup is written owner-only (0o600) on POSIX filesystems", () => {
    if (isWindows()) return; // POSIX perms are not meaningful on Windows
    const file = join(dir, "settings.json");
    writeFileSync(file, "{}");
    const backup = backupClaudeSettings(file);
    expect(backup).not.toBeNull();
    if (backup) {
      const mode = statSync(backup).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  test("colliding backups within the same timestamp get unique names (no overwrite)", () => {
    const file = join(dir, "settings.json");
    const fixedNow = new Date(2026, 7, 28, 17, 5, 6);
    writeFileSync(file, '{"v":1}');
    const first = backupClaudeSettings(file, fixedNow);
    writeFileSync(file, '{"v":2}');
    const second = backupClaudeSettings(file, fixedNow);
    writeFileSync(file, '{"v":3}');
    const third = backupClaudeSettings(file, fixedNow);
    expect(first).toBe(`${file}.backup-20260828T170506`);
    expect(second).toBe(`${file}.backup-20260828T170506-2`);
    expect(third).toBe(`${file}.backup-20260828T170506-3`);
    if (first && second && third) {
      expect(readFileSync(first, "utf8")).toBe('{"v":1}');
      expect(readFileSync(second, "utf8")).toBe('{"v":2}');
      expect(readFileSync(third, "utf8")).toBe('{"v":3}');
    }
  });
});

describe("currentPlatform / isWindows", () => {
  test("maps the host os into the three CLI buckets and agrees with node:os", () => {
    const p = currentPlatform();
    expect(["windows", "macos", "linux"]).toContain(p);
    const raw = platform();
    const expected = raw === "win32" ? "windows" : raw === "darwin" ? "macos" : "linux";
    expect(p).toBe(expected);
    expect(isWindows()).toBe(p === "windows");
  });
});

describe("colored logging helpers", () => {
  // Under bun:test stdout is not a TTY, so color is disabled: helpers return /
  // print plain text with no ANSI escape codes. Verify no ESC (\u001b) leaks.
  test("bold returns the input unchanged when color is disabled (non-TTY)", () => {
    const s = "plain message";
    expect(bold(s)).toBe(s);
    expect(bold(s).includes("\u001b")).toBe(false);
  });

  test("ok/warn write plain text (no ANSI) to stdout", () => {
    const written: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    // Capture writes without emitting ANSI to the test runner.
    (process.stdout as { write: unknown }).write = (chunk: string) => {
      written.push(String(chunk));
      return true;
    };
    try {
      ok("done");
      warn("careful");
    } finally {
      (process.stdout as { write: unknown }).write = original;
    }
    expect(written.join("")).toBe("done\ncareful\n");
    expect(written.some((w) => w.includes("\u001b"))).toBe(false);
  });
});

describe("buildClaudeEnv (pure env-block seam)", () => {
  const baseInput = {
    baseUrl: "http://127.0.0.1:8787",
    authToken: "tok",
    mainModel: "virtual.anthropic.global.sonnet-like",
    fastModel: "virtual.anthropic.global.haiku-like",
    sonnetModel: "virtual.anthropic.global.sonnet-like",
    haikuModel: "virtual.anthropic.global.haiku-like",
    opusModel: "virtual.anthropic.global.opus-like",
    fableModel: "virtual.anthropic.global.fable-like",
    defaultModel: "virtual.anthropic.global.sonnet-like",
    subagentModel: "virtual.anthropic.global.haiku-like",
    legacySmallFast: false,
  };

  test("writes the complete family and forces ANTHROPIC_API_KEY empty", () => {
    const env = buildClaudeEnv(baseInput, {});
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8787");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("tok");
    expect(env.ANTHROPIC_API_KEY).toBe("");
    expect(env.ANTHROPIC_MODEL).toBe("virtual.anthropic.global.sonnet-like");
    expect(env.ANTHROPIC_DEFAULT_MODEL).toBe("virtual.anthropic.global.sonnet-like");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("virtual.anthropic.global.sonnet-like");
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("virtual.anthropic.global.haiku-like");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("virtual.anthropic.global.opus-like");
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("virtual.anthropic.global.fable-like");
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("virtual.anthropic.global.haiku-like");
    expect("ANTHROPIC_SMALL_FAST_MODEL" in env).toBe(false);
  });

  test("preserves unrelated previous env keys (merge, not clobber)", () => {
    const env = buildClaudeEnv(baseInput, { THEME: "dark", ANTHROPIC_MODEL: "old-id" });
    expect(env.THEME).toBe("dark");
    expect(env.ANTHROPIC_MODEL).toBe(baseInput.mainModel); // managed key IS overwritten
  });

  test("legacy SMALL_FAST is written only when flagged", () => {
    const legacy = buildClaudeEnv({ ...baseInput, legacySmallFast: true }, {});
    expect(legacy.ANTHROPIC_SMALL_FAST_MODEL).toBe(baseInput.fastModel);
  });

  test("optional vars are omitted when unset; included when set", () => {
    const none = buildClaudeEnv(baseInput, {});
    expect("CLAUDE_CODE_MAX_CONTEXT_TOKENS" in none).toBe(false);
    expect("ANTHROPIC_CUSTOM_MODEL_OPTION" in none).toBe(false);
    const full = buildClaudeEnv(
      {
        ...baseInput,
        maxContextTokens: "1000000",
        customModelOption: "virtual.anthropic.global.opus-like",
        customModelOptionName: "Opus-like",
        customModelOptionDescription: "Heavy tier",
        aliasMeta: {
          opus: { name: "Opus tier", capabilities: "thinking,effort" },
          fable: { name: "Fable tier", description: "GLM-first" },
        },
      },
      {},
    );
    expect(full.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("1000000");
    expect(full.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe("virtual.anthropic.global.opus-like");
    expect(full.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME).toBe("Opus-like");
    expect(full.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION).toBe("Heavy tier");
    expect(full.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME).toBe("Opus tier");
    expect(full.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES).toBe("thinking,effort");
    expect(full.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME).toBe("Fable tier");
    expect(full.ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION).toBe("GLM-first");
    expect("ANTHROPIC_DEFAULT_SONNET_MODEL_NAME" in full).toBe(false);
  });

  test("writes managed client switches only when provided; drops stale ones from prevEnv", () => {
    const none = buildClaudeEnv(baseInput, {
      ENABLE_TOOL_SEARCH: "true",
      CLAUDE_CODE_AUTO_MODE_SERVER: "0",
      KEEP_ME: "yes",
    });
    expect("ENABLE_TOOL_SEARCH" in none).toBe(false);
    expect("CLAUDE_CODE_AUTO_MODE_SERVER" in none).toBe(false);
    expect(none.KEEP_ME).toBe("yes");

    const withExtra = buildClaudeEnv(
      {
        ...baseInput,
        extraEnv: {
          ENABLE_TOOL_SEARCH: "true",
          CLAUDE_CODE_AUTO_MODE_SERVER: "0",
          CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "64",
        },
      },
      {},
    );
    expect(withExtra.ENABLE_TOOL_SEARCH).toBe("true");
    expect(withExtra.CLAUDE_CODE_AUTO_MODE_SERVER).toBe("0");
    expect(withExtra.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("64");
  });

  test("drops stale alias-metadata keys from prevEnv when unset in .env", () => {
    const env = buildClaudeEnv(baseInput, {
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "Old name",
      ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION: "Old desc",
      ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES: "thinking",
      ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: "Old fable",
      KEEP_ME: "yes",
    });
    expect("ANTHROPIC_DEFAULT_OPUS_MODEL_NAME" in env).toBe(false);
    expect("ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION" in env).toBe(false);
    expect("ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES" in env).toBe(false);
    expect("ANTHROPIC_DEFAULT_FABLE_MODEL_NAME" in env).toBe(false);
    expect(env.KEEP_ME).toBe("yes");
  });

  test("drops ALL stale optional managed keys from prevEnv when cleared in .env", () => {
    const env = buildClaudeEnv(baseInput, {
      ANTHROPIC_SMALL_FAST_MODEL: "stale-fast",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "999999",
      ANTHROPIC_CUSTOM_MODEL_OPTION: "stale-custom",
      ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Stale name",
      ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "Stale desc",
      KEEP_ME: "yes",
    });
    expect("ANTHROPIC_SMALL_FAST_MODEL" in env).toBe(false);
    expect("CLAUDE_CODE_MAX_CONTEXT_TOKENS" in env).toBe(false);
    expect("ANTHROPIC_CUSTOM_MODEL_OPTION" in env).toBe(false);
    expect("ANTHROPIC_CUSTOM_MODEL_OPTION_NAME" in env).toBe(false);
    expect("ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION" in env).toBe(false);
    expect(env.KEEP_ME).toBe("yes");
  });

  test("optional managed keys are still emitted when set (and legacy SMALL_FAST when flagged)", () => {
    const env = buildClaudeEnv(
      {
        ...baseInput,
        legacySmallFast: true,
        maxContextTokens: "1000000",
        customModelOption: "custom-id",
        customModelOptionName: "Custom",
        customModelOptionDescription: "Desc",
      },
      { ANTHROPIC_SMALL_FAST_MODEL: "stale-fast", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1" },
    );
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe(baseInput.fastModel);
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("1000000");
    expect(env.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe("custom-id");
    expect(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME).toBe("Custom");
    expect(env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION).toBe("Desc");
  });
});
