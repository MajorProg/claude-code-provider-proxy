/**
 * Claude Code configuration writer.
 *
 * Points Claude Code at the proxy by merging ANTHROPIC_* env vars into
 * ~/.claude/settings.json. If an existing settings file is present, it is
 * backed up (timestamped) before any change, so a user's prior configuration
 * is never lost.
 *
 * The base URL defaults to 127.0.0.1 (Claude Code on the same host as the
 * proxy) but can point at a remote proxy (e.g. a NAS on the LAN) — see
 * `resolveClaudeBaseUrl` in ./index.ts (--base-url flag > .env
 * CLAUDE_BASE_URL > http://127.0.0.1:<PORT>).
 *
 * Also pins ANTHROPIC_DEFAULT_SONNET_MODEL / ANTHROPIC_DEFAULT_HAIKU_MODEL /
 * ANTHROPIC_DEFAULT_OPUS_MODEL / ANTHROPIC_DEFAULT_FABLE_MODEL to the same
 * canonical proxy ids as ANTHROPIC_MODEL / ANTHROPIC_SMALL_FAST_MODEL.
 * Without these, Claude Code's auto-mode permission classifier calls the bare
 * upstream alias "claude-sonnet-5" directly (see docs.claude.com/en/permission
 * -modes, "the classifier runs on Claude Sonnet 5 by default"), which the
 * proxy rejects as an invalid canonical id (`Invalid canonical model id:
 * "claude-sonnet-5"`) — surfacing as "auto mode cannot determine the safety of
 * <tool>". Setting these vars makes the `sonnet`/`haiku` aliases the
 * classifier resolves against resolve to a canonical id the proxy accepts.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ok, warn } from "./util.ts";

/** Aliases Claude Code resolves through ANTHROPIC_DEFAULT_<ALIAS>_MODEL. */
export const CLAUDE_ALIASES = ["opus", "fable", "sonnet", "haiku"] as const;
export type ClaudeAlias = (typeof CLAUDE_ALIASES)[number];
/** Optional display/capability metadata for one pinned alias. */
export interface ClaudeAliasMeta {
  name?: string;
  description?: string;
  capabilities?: string;
}
export type ClaudeAliasMetaMap = Readonly<Partial<Record<ClaudeAlias, ClaudeAliasMeta>>>;

/** Env-var base for an alias, e.g. ANTHROPIC_DEFAULT_OPUS_MODEL. */
export function aliasMetaVarBase(alias: ClaudeAlias): string {
  return `ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`;
}

/**
 * Extra Claude Code client env switches managed from .env (optional — only
 * written to ~/.claude/settings.json when set in .env; removed again when
 * cleared from .env). These are client-side feature flags, not model ids:
 *   - ENABLE_TOOL_SEARCH: Anthropic tool-search beta (deferred/lazy tools).
 *   - CLAUDE_CODE_AUTO_MODE_SERVER: `0` disables the auto-mode classifier call.
 *   - CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: subagent fan-out cap.
 */
export const CLAUDE_EXTRA_ENV_VARS = [
  "ENABLE_TOOL_SEARCH",
  "CLAUDE_CODE_AUTO_MODE_SERVER",
  "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS",
] as const;
export type ClaudeExtraEnvVar = (typeof CLAUDE_EXTRA_ENV_VARS)[number];
export type ClaudeExtraEnv = Readonly<Partial<Record<ClaudeExtraEnvVar, string>>>;

/**
 * Managed env keys written ONLY when their `.env` source is set. Deleted from
 * the previous env block before the conditional re-add so clearing them in
 * `.env` also clears stale settings.json values.
 */
export const MANAGED_OPTIONAL_ENV_VARS = [
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "ANTHROPIC_CUSTOM_MODEL_OPTION",
  "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME",
  "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION",
] as const;

export interface ClaudeSettingsInput {
  baseUrl: string;
  authToken: string;
  mainModel: string;
  /** @deprecated fastModel is superseded by haikuModel (ANTHROPIC_SMALL_FAST_MODEL is deprecated upstream); still required for the legacy write below. */
  fastModel: string;
  /** Pins the `sonnet` alias — also what the auto-mode classifier resolves against. */
  sonnetModel: string;
  /** Pins the `haiku` alias (background-task model). */
  haikuModel: string;
  /**
   * Pins the `opus` alias — on third-party providers this is ALSO the target of
   * Claude Code's automatic model fallback, so it must resolve to a proxy id
   * (e.g. virtual.anthropic.global.opus-like) or fallbacks error out.
   */
  opusModel: string;
  /** Pins the `fable` alias (ANTHROPIC_DEFAULT_FABLE_MODEL, Claude Code ≥ 2.1.35x). */
  fableModel: string;
  /** ANTHROPIC_DEFAULT_MODEL (lowest-priority default for new sessions). */
  defaultModel: string;
  /** CLAUDE_CODE_SUBAGENT_MODEL (subagents / teammates / workflows). */
  subagentModel: string;
  /**
   * True when .env still relies on the deprecated ANTHROPIC_SMALL_FAST_MODEL
   * (ANTHROPIC_DEFAULT_HAIKU_MODEL unset): write BOTH the new haiku var and the
   * legacy one so older Claude Code versions keep working.
   */
  legacySmallFast: boolean;
  /**
   * Optional max context window (tokens) for the selected model. Claude Code
   * only knows the window of Anthropic's own models; for any proxied non-Claude
   * model it assumes 200k and warns. Setting this teaches it the real window so
   * auto-compaction doesn't trim prematurely. Omitted when unset in .env.
   */
  maxContextTokens?: string;
  /** Optional ANTHROPIC_CUSTOM_MODEL_OPTION (+ display name/description). */
  customModelOption?: string;
  customModelOptionName?: string;
  customModelOptionDescription?: string;
  /**
   * Optional display/capability triplets for pinned aliases on third-party
   * gateways, keyed by alias (e.g. "opus" → { name, capabilities }).
   */
  aliasMeta?: ClaudeAliasMetaMap;
  /**
   * Optional Claude Code client feature switches forwarded verbatim from .env
   * (see {@link CLAUDE_EXTRA_ENV_VARS}). Omitted keys are not written.
   */
  extraEnv?: ClaudeExtraEnv;
}

/**
 * Pure env-block builder for {@link writeClaudeSettings} — the testable seam
 * (writeClaudeSettings itself touches the real ~/.claude/settings.json).
 * Computes the complete ANTHROPIC and CLAUDE_CODE model-variable family,
 * preserves unrelated previous env keys, and forces ANTHROPIC_API_KEY to ""
 * (a non-empty value makes Claude Code bypass the proxy — README gotcha).
 */
export function buildClaudeEnv(
  input: ClaudeSettingsInput,
  prevEnv: Record<string, unknown>,
): Record<string, unknown> {
  /** Optional _NAME/_DESCRIPTION/_SUPPORTED_CAPABILITIES triplet for one alias. */
  const metaEntries = (alias: ClaudeAlias) => {
    const varBase = aliasMetaVarBase(alias);
    const m = input.aliasMeta?.[alias];
    return {
      ...(m?.name ? { [`${varBase}_NAME`]: m.name } : {}),
      ...(m?.description ? { [`${varBase}_DESCRIPTION`]: m.description } : {}),
      ...(m?.capabilities ? { [`${varBase}_SUPPORTED_CAPABILITIES`]: m.capabilities } : {}),
    };
  };
  // .env is the sole source of alias metadata: drop stale values from a prior
  // settings.json so removing a var in .env also removes it from the output.
  const cleanedPrev: Record<string, unknown> = { ...prevEnv };
  for (const alias of CLAUDE_ALIASES) {
    const base = aliasMetaVarBase(alias);
    delete cleanedPrev[`${base}_NAME`];
    delete cleanedPrev[`${base}_DESCRIPTION`];
    delete cleanedPrev[`${base}_SUPPORTED_CAPABILITIES`];
  }
  // Managed client switches: .env is the sole source — drop stale values from
  // a prior settings.json so clearing one in .env also removes it here.
  for (const name of CLAUDE_EXTRA_ENV_VARS) delete cleanedPrev[name];
  // Optional vars that are conditionally re-added below: delete them too so
  // clearing one in .env removes the stale value instead of leaving it behind.
  for (const name of MANAGED_OPTIONAL_ENV_VARS) delete cleanedPrev[name];
  return {
    ...cleanedPrev,
    ANTHROPIC_BASE_URL: input.baseUrl,
    ANTHROPIC_AUTH_TOKEN: input.authToken,
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_MODEL: input.mainModel,
    ANTHROPIC_DEFAULT_MODEL: input.defaultModel,
    ANTHROPIC_DEFAULT_SONNET_MODEL: input.sonnetModel,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: input.haikuModel,
    ANTHROPIC_DEFAULT_OPUS_MODEL: input.opusModel,
    ANTHROPIC_DEFAULT_FABLE_MODEL: input.fableModel,
    CLAUDE_CODE_SUBAGENT_MODEL: input.subagentModel,
    // Deprecated upstream; written ONLY while .env still uses it, for older
    // Claude Code versions. cmdSetup/cmdConfigClaude print a deprecation notice.
    ...(input.legacySmallFast ? { ANTHROPIC_SMALL_FAST_MODEL: input.fastModel } : {}),
    ...(input.maxContextTokens ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: input.maxContextTokens } : {}),
    ...(input.customModelOption ? { ANTHROPIC_CUSTOM_MODEL_OPTION: input.customModelOption } : {}),
    ...(input.customModelOptionName
      ? { ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: input.customModelOptionName }
      : {}),
    ...(input.customModelOptionDescription
      ? { ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: input.customModelOptionDescription }
      : {}),
    ...metaEntries("opus"),
    ...metaEntries("fable"),
    ...metaEntries("sonnet"),
    ...metaEntries("haiku"),
    ...Object.fromEntries(
      CLAUDE_EXTRA_ENV_VARS.flatMap((name) => {
        const value = input.extraEnv?.[name];
        return value ? [[name, value]] : [];
      }),
    ),
  };
}

/** Standard Claude Code settings path: ~/.claude/settings.json */
export function claudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

/** Timestamp suffix like 20260827T170000 for backup filenames. */
function backupStamp(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `T${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  );
}

/**
 * Back up an existing settings file to `<file>.backup-<timestamp>`.
 * Returns the backup path, or null if there was nothing to back up.
 *
 * Collision-free: COPYFILE_EXCL (exclusive create) makes the copy atomic, and
 * an existing backup (two runs within the same second, or a back-to-back
 * rewrite) gets a `-2`, `-3`, … suffix instead of overwriting the earlier one.
 */
export function backupClaudeSettings(settingsFile: string, now: Date = new Date()): string | null {
  if (!existsSync(settingsFile)) return null;
  const base = `${settingsFile}.backup-${backupStamp(now)}`;
  let backup = base;
  for (let n = 1; ; n++) {
    try {
      copyFileSync(settingsFile, backup, fsConstants.COPYFILE_EXCL);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      backup = `${base}-${n + 1}`;
    }
  }
  // The settings file holds ANTHROPIC_AUTH_TOKEN; keep the backup owner-only too.
  try {
    chmodSync(backup, 0o600);
  } catch {
    // Best-effort (e.g. non-POSIX FS); the copy still succeeded.
  }
  return backup;
}

/** True for a JSON object (`{}`), excluding null and arrays. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merge the proxy env vars into Claude Code's settings.json without clobbering
 * unrelated keys. Backs up any existing file first.
 *
 * Note ANTHROPIC_API_KEY is intentionally set to "" — a non-empty value makes
 * Claude Code bypass the proxy (README "mandatory gotcha").
 *
 * `settingsFile` defaults to the standard {@link claudeSettingsPath}
 * (~/.claude/settings.json); the parameter exists so an in-process test can
 * point the writer at a temp dir without touching the operator's live config.
 */
export function writeClaudeSettings(
  input: ClaudeSettingsInput,
  settingsFile?: string,
): {
  backup: string | null;
  file: string;
} {
  const file = settingsFile ?? claudeSettingsPath();
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });

  const backup = backupClaudeSettings(file);
  if (backup) warn(`Backed up existing Claude settings -> ${backup}`);

  let current: Record<string, unknown> = {};
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8").trim();
    if (text.length > 0) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isPlainObject(parsed)) {
          current = parsed;
        } else {
          warn(
            "Existing ~/.claude/settings.json is not a JSON object; starting fresh (backup kept).",
          );
        }
      } catch {
        warn("Existing ~/.claude/settings.json is not valid JSON; starting fresh (backup kept).");
      }
    }
  }

  let prevEnv: Record<string, unknown> = {};
  if (isPlainObject(current.env)) {
    prevEnv = current.env;
  } else if (current.env !== undefined) {
    warn(
      "Existing ~/.claude/settings.json env is not a JSON object; starting fresh (backup kept).",
    );
  }
  current.env = buildClaudeEnv(input, prevEnv);

  // Written owner-only (0o600): the file holds ANTHROPIC_AUTH_TOKEN. Atomic
  // temp-file + rename so a crash mid-write can't corrupt Claude Code's settings.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600); // enforce perms even where the mode option is ignored
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
  renameSync(tmp, file); // atomic replace on the same filesystem
  ok(`Configured Claude Code -> ${file}`);
  return { backup, file };
}
