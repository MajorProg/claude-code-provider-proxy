#!/usr/bin/env bun
/**
 * claude-code-provider-proxy — unified cross-platform control CLI.
 *
 * Supersedes proxy.sh / start.sh / stop.sh with a single Bun program that runs
 * on Windows, macOS, and Linux, in two run modes:
 *
 *   --local    run the proxy as a bare Bun process (no Docker)
 *   --docker   run the proxy in Docker via docker compose (default when Docker
 *              is available)
 *
 * Commands:
 *   setup            install deps + Claude Code, bootstrap config, generate
 *                    shared auth token, configure Claude Code
 *   up | start       start the proxy (mode auto/explicit)
 *   down | stop      stop the proxy
 *   restart          stop then start
 *   status           show run status + registry URLs
 *   logs             follow logs
 *   config-claude    (re)write Claude Code settings to point at the proxy
 *   doctor           diagnose environment (deps, BIND_IP, config)
 *   version          print version (also --version)
 *   help             show usage
 *
 * Flags: --local | --docker | --rotate (regenerate the proxy auth token) |
 *        --base-url <url> (Claude Code base URL for setup/config-claude;
 *        precedence: flag > .env CLAUDE_BASE_URL > http://127.0.0.1:<PORT>).
 */
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces as osNetworkInterfaces } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { credentialState, resolveBedrockMode } from "../auth/bedrock-mode.ts";
import { type CredentialPoolEntry, loadConfig, type ProxyConfig } from "../config.ts";
import { isBlockedCanonicalId } from "../model/blocklist.ts";
import {
  parseSecretInput,
  readSecret,
  type SecretInput,
  type SecretReadError,
  type SecretRef,
} from "../secrets.ts";
import { loadTlsMaterial, type TlsConfig } from "../tls.ts";
import { commitSha, VERSION } from "../version.ts";
import { deriveBindIp, type NetworkInterfaceMap, verifyBindIp } from "./bind-ip.ts";
import { bootstrapPaths, ensureAdminKey, ensureAuthToken, ensureConfigFiles } from "./bootstrap.ts";
import {
  aliasMetaVarBase,
  CLAUDE_ALIASES,
  CLAUDE_EXTRA_ENV_VARS,
  type ClaudeAlias,
  type ClaudeAliasMeta,
  type ClaudeAliasMetaMap,
  type ClaudeExtraEnv,
  type ClaudeSettingsInput,
  writeClaudeSettings,
} from "./claude.ts";
import { checkBun, checkDocker, type DepsHost, ensureClaudeCode } from "./deps.ts";
import {
  getEnvValue,
  readEnvFile,
  resolveAdminEndpoint,
  resolveAdminKey,
  resolveInboundKey,
  setEnvValue,
} from "./env.ts";
import {
  bold,
  commandExists,
  currentPlatform,
  die,
  err,
  info,
  ok,
  runCapture,
  runInherit,
  spawnDetached,
  warn,
} from "./util.ts";

// --- Defaults -------------------------------------------------------------
const DEFAULT_PORT = "8787";
// NOTE: No model ids are hardcoded in src/ (AGENTS.md rule #3). The default
// Claude Code model ids live in .env.example (ANTHROPIC_MODEL /
// ANTHROPIC_SMALL_FAST_MODEL, plus ANTHROPIC_DEFAULT_SONNET_MODEL /
// ANTHROPIC_DEFAULT_HAIKU_MODEL for the auto-mode classifier) and are read
// from .env at runtime.

type Mode = "local" | "docker";

interface Args {
  command: string;
  mode: Mode | undefined;
  rotate: boolean;
  /** Optional second positional (e.g. a sound file for `ping`). */
  arg: string | undefined;
  /**
   * Raw `--base-url` value for setup/config-claude (unvalidated here;
   * {@link resolveClaudeBaseUrl} validates it). `undefined` when the flag was
   * not given; `""` when given without a value (so resolution dies clearly).
   */
  baseUrl: string | undefined;
  /**
   * Raw `--config <path>` value for `doctor`. `undefined` when the flag was
   * not given (uses the project's config.local.jsonc); `""` when given
   * without a value (doctor reports the missing value and exits non-zero).
   */
  configPath: string | undefined;
}

/**
 * The process/OS boundary every command touches (existence probe, capture/inherit
 * runners, detached spawn, process signal) plus the Claude settings-file override,
 * collected into one injectable object. Command bodies take an optional `io`
 * defaulting to {@link realCliEnv}; tests pass a stub so the REAL command logic
 * runs in-process against a temp root with no real process spawned and no file
 * written outside it. The default preserves today's behaviour exactly.
 */
/** Options for a status/health poll: auth headers and optional TLS settings. */
export interface PollInit {
  readonly headers?: Record<string, string>;
  readonly tls?: { readonly ca?: string; readonly rejectUnauthorized?: boolean };
}

export interface CliEnv extends DepsHost {
  spawnDetached(
    cmd: string,
    args: string[],
    opts: { cwd: string; logFd: number; env: Record<string, string> },
  ): number | undefined;
  kill(pid: number): void;
  /** Override for ~/.claude/settings.json (tests point this at a temp dir). */
  claudeSettingsFile?: string;
  /**
   * The OS network-interface map (os.networkInterfaces()). A seam so BIND_IP
   * derivation/verification can be driven against a synthetic host — e.g. a
   * VPN-only machine with no private LAN address — instead of the real NICs.
   */
  networkInterfaces(): NetworkInterfaceMap;
  /**
   * Ping watcher's poll of the admin listener's /status.json: the parsed body,
   * or `undefined` on a non-2xx response. The real default GETs `url` with a 4s
   * timeout COMBINED with `signal`, so cancelling the watcher cancels the
   * in-flight request instead of leaving it to run out its own timeout; a test
   * injects a canned sequence. `init` carries the admin bearer header and the
   * optional TLS CA bundle (Bun fetch `tls: { ca }`).
   */
  pollStatus(
    url: string,
    signal?: AbortSignal,
    init?: PollInit,
  ): Promise<{ servingAccount?: string | null } | undefined>;
  /**
   * Ping watcher's inter-poll delay. The real default waits `ms` (clearing the
   * timer promptly when `signal` aborts); a test stub resolves immediately.
   */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Local-mode pid liveness probe (process.kill(pid, 0)). */
  pidAlive(pid: number): boolean;
  /** Local-mode process command line for identity verification (null if unknown). */
  processCommandLine(pid: number): string | null;
  /** Synchronous delay used while waiting for a local process to exit. */
  sleepSync(ms: number): void;
}

/** The real boundary: every method shells out / signals the real OS. */
export const realCliEnv: CliEnv = {
  commandExists,
  runCapture,
  runInherit,
  currentPlatform,
  spawnDetached,
  kill: (pid): void => {
    process.kill(pid);
  },
  networkInterfaces: () => osNetworkInterfaces(),
  pollStatus: async (url, signal, init) => {
    // Bound each poll with a 4s timeout so a hung request cannot wedge the
    // watcher, AND cancel it the instant the watcher signal aborts so Ctrl-C
    // tears down an in-flight fetch immediately — not merely the await around
    // it (leaving the request to hold the event loop until the timeout fires is
    // the bug this wires in). The two signals are merged through a controller
    // rather than AbortSignal.any(), which this project's TS lib does not declare.
    const timeout = AbortSignal.timeout(4000);
    const merged = new AbortController();
    const onAbort = (): void => merged.abort();
    timeout.addEventListener("abort", onAbort, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await fetch(url, {
        signal: merged.signal,
        ...(init?.headers !== undefined ? { headers: init.headers } : {}),
        ...(init?.tls !== undefined ? { tls: init.tls } : {}),
      });
      if (!res.ok) return undefined;
      return (await res.json()) as { servingAccount?: string | null };
    } finally {
      // Detach both: the watcher signal is long-lived, so an undispatched
      // listener would accumulate one per poll over a long watch.
      timeout.removeEventListener("abort", onAbort);
      signal?.removeEventListener("abort", onAbort);
    }
  },
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal === undefined) {
        setTimeout(resolve, ms);
        return;
      }
      // Abort-aware: an abort settles the wait at once (no full-interval stall),
      // otherwise the timer does. Whichever fires detaches the other, and the
      // abort listener is removed on normal completion too — so the long-lived
      // watcher signal never accumulates listeners.
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  pidAlive: (pid) => pidAlive(pid),
  processCommandLine: (pid) => processCommandLineFor(pid),
  sleepSync: (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
};

/** Project root = two levels up from src/cli/index.ts. */
function projectRoot(): string {
  return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}

export function parseArgs(argv: string[]): Args {
  let command = "help";
  let mode: Mode | undefined;
  let rotate = false;
  let showVersion = false;
  let baseUrl: string | undefined;
  let configPath: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--local") mode = "local";
    else if (a === "--docker") mode = "docker";
    else if (a === "--rotate") rotate = true;
    else if (a === "--version") showVersion = true;
    else if (a === "--base-url") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        baseUrl = next;
        i++;
      } else {
        baseUrl = "";
      }
    } else if (a.startsWith("--base-url=")) baseUrl = a.slice("--base-url=".length);
    else if (a === "--config") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        configPath = next;
        i++;
      } else {
        configPath = "";
      }
    } else if (a.startsWith("--config=")) configPath = a.slice("--config=".length);
    else if (!a.startsWith("-")) positionals.push(a);
  }
  if (showVersion) command = "version";
  else if (positionals[0]) command = positionals[0];
  return { command, mode, rotate, arg: positionals[1], baseUrl, configPath };
}

/** Resolve the run mode: explicit flag wins, else Docker if available. */
export function resolveMode(explicit: Mode | undefined, io: CliEnv = realCliEnv): Mode {
  if (explicit) return explicit;
  return io.commandExists("docker") ? "docker" : "local";
}

function compose(
  root: string,
  args: string[],
  io: CliEnv = realCliEnv,
  allowInterrupt = false,
): number {
  // Prefer the `docker compose` plugin; fall back to legacy `docker-compose`.
  const hasPlugin = io.runCapture("docker", ["compose", "version"]) !== null;
  let code: number;
  if (hasPlugin) {
    code = io.runInherit("docker", ["compose", ...args], root);
  } else if (io.commandExists("docker-compose")) {
    code = io.runInherit("docker-compose", args, root);
  } else {
    die("neither 'docker compose' nor 'docker-compose' is available.");
  }
  if (code !== 0 && !(allowInterrupt && code === 130)) {
    die(`docker compose ${args.join(" ")} failed with exit code ${code}.`);
  }
  return code;
}

/** Validate a TCP port string: decimal integer in 1..65535 (returns canonical form). */
function normalizePort(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return String(n);
}

export function portValue(envPath: string): string {
  // Never interpolate an unvalidated PORT into a URL/host position (e.g.
  // `PORT=8787@evil.com` would otherwise change the fallback URL's host).
  return normalizePort(getEnvValue(envPath, "PORT")) ?? DEFAULT_PORT;
}

/**
 * Validate + normalize a Claude Code base URL (pure): trims whitespace, requires
 * a parseable `http://`/`https://` URL with a host and no embedded credentials,
 * and strips trailing slashes from the PATHNAME only so query/fragment bytes
 * survive untouched. Returns `null` for empty/invalid input.
 */
export function normalizeClaudeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") return null;
  if (url.username !== "" || url.password !== "") return null;
  const pathname = url.pathname.replace(/\/+$/, "");
  // Build from the parsed parts so an empty pathname does not re-gain a "/"
  // and the query/fragment are preserved verbatim.
  return `${url.protocol}//${url.host}${pathname}${url.search}${url.hash}`;
}

/**
 * Resolve the `ANTHROPIC_BASE_URL` written into Claude Code's settings:
 * `--base-url` flag > `.env` `CLAUDE_BASE_URL` (non-empty, trimmed) > default
 * `http://127.0.0.1:<PORT>`. An explicitly supplied but invalid value (flag or
 * env) is fatal with a clear message — silently falling back to localhost is
 * exactly the footgun this exists to avoid on remote-proxy machines.
 */
export function resolveClaudeBaseUrl(flagBaseUrl: string | undefined, envPath: string): string {
  if (flagBaseUrl !== undefined) {
    const normalized = normalizeClaudeBaseUrl(flagBaseUrl);
    if (normalized === null) {
      die(
        `Invalid --base-url ${JSON.stringify(flagBaseUrl)}: expected a valid http:// or https:// URL (e.g. http://192.168.1.90:8787).`,
      );
    }
    return normalized;
  }
  const envRaw = getEnvValue(envPath, "CLAUDE_BASE_URL")?.trim();
  if (envRaw) {
    const normalized = normalizeClaudeBaseUrl(envRaw);
    if (normalized === null) {
      die(
        `Invalid CLAUDE_BASE_URL in .env: ${JSON.stringify(envRaw)} — expected a valid http:// or https:// URL (e.g. http://192.168.1.90:8787).`,
      );
    }
    return normalized;
  }
  return `http://127.0.0.1:${portValue(envPath)}`;
}

/**
 * Read the Claude Code model-variable family from .env. These are client-facing
 * defaults, kept out of src/ per AGENTS.md rule #3 — .env.example ships values.
 *
 * Fallbacks keep existing .env files working: sonnet→main, haiku→legacy
 * ANTHROPIC_SMALL_FAST_MODEL→main (in that order), opus/fable/default→main,
 * subagent→haiku. `legacySmallFast` records whether the deprecated
 * ANTHROPIC_SMALL_FAST_MODEL is still the haiku source (writeClaudeSettings
 * then emits BOTH vars for older Claude Code versions).
 *
 * Also reads the optional display/capability metadata triplets
 * (`ANTHROPIC_DEFAULT_<ALIAS>_MODEL_{NAME,DESCRIPTION,SUPPORTED_CAPABILITIES}`)
 * into `aliasMeta`, which writeClaudeSettings forwards to settings.json.
 */
export function claudeModels(envPath: string): {
  mainModel: string;
  fastModel: string;
  sonnetModel: string;
  haikuModel: string;
  opusModel: string;
  fableModel: string;
  defaultModel: string;
  subagentModel: string;
  legacySmallFast: boolean;
  maxContextTokens: string | undefined;
  customModelOption: string | undefined;
  customModelOptionName: string | undefined;
  customModelOptionDescription: string | undefined;
  aliasMeta: ClaudeAliasMetaMap;
  extraEnv: ClaudeExtraEnv;
} {
  const mainModel = getEnvValue(envPath, "ANTHROPIC_MODEL")?.trim();
  if (!mainModel) {
    die(
      "ANTHROPIC_MODEL missing in .env. Re-copy from .env.example (it ships defaults), then re-run.",
    );
  }
  const legacyFast = getEnvValue(envPath, "ANTHROPIC_SMALL_FAST_MODEL")?.trim();
  const haikuExplicit = getEnvValue(envPath, "ANTHROPIC_DEFAULT_HAIKU_MODEL")?.trim();
  const haikuModel = haikuExplicit || legacyFast || mainModel;
  const sonnetModel = getEnvValue(envPath, "ANTHROPIC_DEFAULT_SONNET_MODEL")?.trim() || mainModel;
  const opusModel = getEnvValue(envPath, "ANTHROPIC_DEFAULT_OPUS_MODEL")?.trim() || mainModel;
  const fableModel = getEnvValue(envPath, "ANTHROPIC_DEFAULT_FABLE_MODEL")?.trim() || mainModel;
  const defaultModel = getEnvValue(envPath, "ANTHROPIC_DEFAULT_MODEL")?.trim() || mainModel;
  const subagentModel = getEnvValue(envPath, "CLAUDE_CODE_SUBAGENT_MODEL")?.trim() || haikuModel;
  const legacySmallFast = !haikuExplicit && !!legacyFast;
  if (legacySmallFast) {
    warn(
      "ANTHROPIC_SMALL_FAST_MODEL is deprecated by Claude Code; ANTHROPIC_DEFAULT_HAIKU_MODEL is preferred. Keeping both for compatibility — migrate .env when convenient.",
    );
  }
  const opt = (name: string): string | undefined => {
    const v = getEnvValue(envPath, name)?.trim();
    return v || undefined;
  };
  const aliasMeta: Partial<Record<ClaudeAlias, ClaudeAliasMeta>> = {};
  for (const alias of CLAUDE_ALIASES) {
    const base = aliasMetaVarBase(alias);
    const name = opt(`${base}_NAME`);
    const description = opt(`${base}_DESCRIPTION`);
    const capabilities = opt(`${base}_SUPPORTED_CAPABILITIES`);
    const entry: ClaudeAliasMeta = {
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      ...(capabilities ? { capabilities } : {}),
    };
    if (Object.keys(entry).length > 0) aliasMeta[alias] = entry;
  }
  // Optional Claude Code client switches (only set when present + non-empty).
  const extraEnv: Partial<Record<(typeof CLAUDE_EXTRA_ENV_VARS)[number], string>> = {};
  for (const name of CLAUDE_EXTRA_ENV_VARS) {
    const value = opt(name);
    if (value !== undefined) extraEnv[name] = value;
  }
  return {
    mainModel,
    fastModel: legacyFast ?? mainModel,
    sonnetModel,
    haikuModel,
    opusModel,
    fableModel,
    defaultModel,
    subagentModel,
    legacySmallFast,
    maxContextTokens: opt("CLAUDE_CODE_MAX_CONTEXT_TOKENS"),
    customModelOption: opt("ANTHROPIC_CUSTOM_MODEL_OPTION"),
    customModelOptionName: opt("ANTHROPIC_CUSTOM_MODEL_OPTION_NAME"),
    customModelOptionDescription: opt("ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION"),
    aliasMeta,
    extraEnv,
  };
}

/** Assemble the ClaudeSettingsInput shared by cmdSetup and cmdConfigClaude. */
function claudeSettingsInput(
  models: ReturnType<typeof claudeModels>,
  baseUrl: string,
  authToken: string,
): ClaudeSettingsInput {
  return {
    baseUrl,
    authToken,
    mainModel: models.mainModel,
    fastModel: models.fastModel,
    sonnetModel: models.sonnetModel,
    haikuModel: models.haikuModel,
    opusModel: models.opusModel,
    fableModel: models.fableModel,
    defaultModel: models.defaultModel,
    subagentModel: models.subagentModel,
    legacySmallFast: models.legacySmallFast,
    ...(models.maxContextTokens ? { maxContextTokens: models.maxContextTokens } : {}),
    ...(models.customModelOption ? { customModelOption: models.customModelOption } : {}),
    ...(models.customModelOptionName
      ? { customModelOptionName: models.customModelOptionName }
      : {}),
    ...(models.customModelOptionDescription
      ? { customModelOptionDescription: models.customModelOptionDescription }
      : {}),
    aliasMeta: models.aliasMeta,
    extraEnv: models.extraEnv,
  };
}

// --- BIND_IP resolution (shared by up/status/doctor) ----------------------
/**
 * Ensure .env has a safe BIND_IP. If unset, auto-derive and persist it; if set,
 * verify it. Unsafe values (non-private such as 0.0.0.0/public, or an address
 * on a VPN/virtual interface) are REFUSED with a fatal error rather than
 * exported — the port must never be published on 0.0.0.0 or a virtual NIC.
 * A private address merely absent from the current interface list still warns
 * (stale-but-private) and is returned. Returns the effective BIND_IP, or null
 * if none could be established.
 */
export function resolveBindIp(envPath: string, io: CliEnv = realCliEnv): string | null {
  const current = getEnvValue(envPath, "BIND_IP");
  if (current && current.trim() !== "") {
    const value = current.trim();
    const v = verifyBindIp(value, io.networkInterfaces);
    if (!v.ok) {
      if (v.reason === "not-private") {
        die(
          `Refusing unsafe BIND_IP=${value}: must be a private RFC-1918 LAN IPv4 (10/8, 172.16/12, 192.168/16), never 0.0.0.0 or a public address. Fix BIND_IP in .env.`,
        );
      }
      if (v.reason === "virtual") {
        die(
          `Refusing unsafe BIND_IP=${value}: address is on a VPN/virtual interface. Set BIND_IP to a physical LAN IPv4 in .env.`,
        );
      }
      warn(
        `BIND_IP=${value} is not assigned to any local interface; keeping it but verify your network.`,
      );
    }
    // Mirror into this process's env so a child spawned later in the SAME run
    // (e.g. `docker compose`) sees it even if it was only just written to .env.
    process.env.BIND_IP = value;
    return value;
  }
  const derived = deriveBindIp(io.networkInterfaces);
  if (!derived) {
    warn("Could not auto-derive a LAN IP (VPN-only or no private interface?).");
    return null;
  }
  setEnvValue(envPath, "BIND_IP", derived);
  // Persisting to .env is not enough: the just-written value is not in this
  // process's environment, and Docker Compose interpolates ${BIND_IP} from the
  // environment. Export it so the first setup/up run works without a re-run.
  process.env.BIND_IP = derived;
  ok(`Auto-derived BIND_IP=${derived} (written to .env).`);
  return derived;
}

// --- Local run mode -------------------------------------------------------
export function localPaths(root: string): { pid: string; log: string; logDir: string } {
  const logDir = join(root, "logs");
  return { pid: join(logDir, "proxy.pid"), log: join(logDir, "proxy.local.log"), logDir };
}

export function readPid(pidFile: string): number | null {
  try {
    if (!existsSync(pidFile)) return null;
    const n = Number(readFileSync(pidFile, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch (e) {
    warn(`Could not read pid file ${pidFile}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // ESRCH => no such process (not running). EPERM => process EXISTS but is
    // owned by another user — treat as alive so we don't spawn a duplicate.
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    return false;
  }
}

/**
 * Read a process's command line for identity verification (exported with
 * injectable platform/capture seams so every branch is hermetic-testable).
 * Returns null when the platform probe fails or yields no output.
 */
export function processCommandLineFor(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  capture: (cmd: string, args: string[]) => string | null = runCapture,
): string | null {
  try {
    const out =
      platform === "win32"
        ? capture("powershell", [
            "-NoProfile",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
          ])
        : capture("ps", ["-p", String(pid), "-o", "command="]);
    return out !== null && out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** True when a process command line is our spawned local proxy server. */
export function isProxyCommandLine(commandLine: string | null): boolean {
  return commandLine !== null && /src[\\/]server\.ts/i.test(commandLine);
}

/** Poll interval / bounded wait budget for a local process to exit. */
const EXIT_POLL_MS = 50;
const EXIT_POLL_ATTEMPTS = 100; // 100 * 50ms = 5s

/** Wait (bounded) until `pid` exits; returns true when it is gone. */
function waitForExit(pid: number, io: CliEnv): boolean {
  for (let i = 0; i < EXIT_POLL_ATTEMPTS; i++) {
    if (!io.pidAlive(pid)) return true;
    if (i < EXIT_POLL_ATTEMPTS - 1) io.sleepSync(EXIT_POLL_MS);
  }
  return !io.pidAlive(pid);
}

/** Readiness poll budget for a freshly spawned local server (50 * 100ms = 5s). */
const READY_POLL_MS = 100;
const READY_POLL_ATTEMPTS = 50;

/**
 * Wait until the freshly spawned local server is alive AND answering its
 * public /api/hello probe (https when server.tls is configured; the readiness
 * probe is loopback so it trusts the local cert without CA wiring). Returns
 * false (early) if the child exits, or after the bounded poll budget if it
 * never becomes reachable.
 */
async function waitForLocalReady(
  pid: number,
  host: string,
  port: string,
  io: CliEnv,
  tls = false,
): Promise<boolean> {
  const url = `${tls ? "https" : "http"}://${host}:${port}/api/hello`;
  const init: PollInit | undefined = tls ? { tls: { rejectUnauthorized: false } } : undefined;
  for (let i = 0; i < READY_POLL_ATTEMPTS; i++) {
    if (!io.pidAlive(pid)) return false;
    try {
      const answer =
        init !== undefined ? await io.pollStatus(url, undefined, init) : await io.pollStatus(url);
      if (answer !== undefined) return true;
    } catch {
      // Server not accepting connections yet — keep polling until the deadline.
    }
    if (i < READY_POLL_ATTEMPTS - 1) await io.sleep(READY_POLL_MS);
  }
  return false;
}

/** Load the local config (if parseable) to derive listener topology for CLI output. */
async function loadLocalConfig(root: string, envPath: string): Promise<ProxyConfig | undefined> {
  const paths = bootstrapPaths(root);
  const env = { ...process.env, ...readEnvFile(envPath) };
  try {
    return await loadConfig(paths.config, env);
  } catch {
    return undefined;
  }
}

function isLoopbackBind(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
}

/**
 * Print the admin UI URL(s) for the running proxy via resolveAdminEndpoint
 * (https when TLS is configured; never the inference listener's `/`, which
 * 404s). When no admin block is configured, say so instead of printing a dead
 * URL; when the configured admin endpoint is invalid, warn with the reason.
 */
function printAdminUiUrls(
  envPath: string,
  config: ProxyConfig | undefined,
  bind: string | null,
): void {
  if (config !== undefined && config.admin === undefined) {
    warn("  Admin listener not configured (add an `admin` block to config.local.jsonc).");
    return;
  }
  const tlsCfg = config?.admin?.tls ?? config?.server?.tls;
  const endpoint = resolveAdminEndpoint(envPath, { tls: tlsCfg !== undefined });
  if (!endpoint.ok) {
    warn(`  Admin endpoint: ${endpoint.reason}`);
    return;
  }
  info(`  Admin UI (local): ${endpoint.baseUrl}/`);
  if (tlsCfg !== undefined && config?.admin !== undefined) {
    const envAdminHost = getEnvValue(envPath, "ADMIN_HOST");
    const configuredHost =
      envAdminHost !== undefined && envAdminHost !== ""
        ? envAdminHost
        : (config.admin.host ?? config.server.host);
    const lanHost = configuredHost === "0.0.0.0" ? bind : configuredHost;
    if (lanHost !== null && !isLoopbackBind(lanHost)) {
      const parsed = new URL(endpoint.baseUrl);
      const port = parsed.port || String(config.admin.port);
      info(`  Admin UI (LAN):   ${parsed.protocol}//${lanHost}:${port}/`);
    }
  }
}

async function localUp(root: string, envPath: string, io: CliEnv = realCliEnv): Promise<void> {
  const { pid: pidFile, log, logDir } = localPaths(root);
  const existing = readPid(pidFile);
  if (existing && io.pidAlive(existing)) {
    if (isProxyCommandLine(io.processCommandLine(existing))) {
      warn(`Proxy already running locally (pid ${existing}).`);
      return;
    }
    // PID reuse: the recorded pid now belongs to some unrelated process.
    warn(`Stale pid file points at unrelated pid ${existing}; starting a fresh proxy.`);
  }
  mkdirSync(logDir, { recursive: true });

  const port = portValue(envPath);
  const bind = resolveBindIp(envPath, io);
  // Local mode binds the server directly to the LAN IP (or 127.0.0.1 fallback).
  const host = bind ?? "127.0.0.1";
  const config = await loadLocalConfig(root, envPath);
  // Dual-listener mode (server.tls + tlsPort): server.port serves plain HTTP.
  const dualInference = config?.server.tls !== undefined && config.server.tlsPort !== undefined;
  const inferenceTls = config?.server.tls !== undefined && !dualInference;

  // Load .env values into the child environment (interpolated by config load).
  // Uses the same dotenv-compatible parser as the rest of the CLI.
  const childEnv: Record<string, string> = { ...(process.env as Record<string, string>) };
  Object.assign(childEnv, readEnvFile(envPath));
  childEnv.HOST = host;
  childEnv.PORT = port;
  childEnv.CONFIG_PATH = join(root, "config.local.jsonc");

  // Open the log fd and guarantee it's closed even if the spawn throws.
  const logFd = openSync(log, "a");
  let pid: number | undefined;
  try {
    pid = io.spawnDetached("bun", ["run", join(root, "src", "server.ts")], {
      cwd: root,
      logFd,
      env: childEnv,
    });
  } finally {
    closeSync(logFd);
  }
  if (!pid) die("Failed to start local proxy process.");
  writeFileSync(pidFile, `${pid}\n`, "utf8");

  const ready = await waitForLocalReady(pid, host, port, io, inferenceTls);
  if (!ready) {
    // Don't report success for a process that died or never opened the port;
    // clean up the failed child + pid file so a retry starts cleanly.
    try {
      io.kill(pid);
    } catch {
      // Already exited / not signalable — nothing left to clean up.
    }
    rmSync(pidFile, { force: true });
    die(
      `Local proxy failed to start (pid ${pid} did not become ready on ${host}:${port}). See ${log}.`,
    );
  }

  ok(`Proxy running locally (pid ${pid}, bound to ${host}:${port}).`);
  printAdminUiUrls(envPath, config, bind);
  info(`  Logs:             ${log}`);
}

function localDown(root: string, io: CliEnv = realCliEnv): void {
  const { pid: pidFile } = localPaths(root);
  const pid = readPid(pidFile);
  if (!pid) {
    warn("No local proxy pid file found; nothing to stop.");
    return;
  }
  if (!io.pidAlive(pid)) {
    warn(`Local proxy pid ${pid} not running; clearing stale pid file.`);
    rmSync(pidFile, { force: true });
    return;
  }
  if (!isProxyCommandLine(io.processCommandLine(pid))) {
    // Never signal a PID that has been reused by an unrelated process.
    warn(`Local proxy pid ${pid} belongs to a different process; clearing stale pid file.`);
    rmSync(pidFile, { force: true });
    return;
  }
  try {
    io.kill(pid);
  } catch (e) {
    // Kill failed (e.g. EPERM): the process may still be running. Keep the
    // pid file so it stays trackable rather than orphaning it.
    warn(`Could not signal pid ${pid}: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (waitForExit(pid, io)) {
    ok(`Stopped local proxy (pid ${pid}).`);
    rmSync(pidFile, { force: true });
  } else {
    warn(`Local proxy pid ${pid} did not exit after signal; keeping pid file.`);
  }
}

function localStatus(root: string, envPath: string, io: CliEnv = realCliEnv): void {
  const { pid: pidFile, log } = localPaths(root);
  const pid = readPid(pidFile);
  const endpoint = resolveAdminEndpoint(envPath);
  if (pid && io.pidAlive(pid) && isProxyCommandLine(io.processCommandLine(pid))) {
    ok(`Local proxy running (pid ${pid}).`);
    if (endpoint.ok) info(`  Admin UI (local): ${endpoint.baseUrl}/`);
    else warn(`  Admin endpoint: ${endpoint.reason}`);
    info(`  Logs:             ${log}`);
  } else {
    info("Local proxy not running.");
  }
}

// --- Commands -------------------------------------------------------------
export function cmdSetup(
  root: string,
  mode: Mode,
  rotate: boolean,
  io: CliEnv = realCliEnv,
  baseUrl?: string,
): void {
  info(`${bold("[1/4]")} Checking dependencies…`);
  checkBun(io);
  if (mode === "docker") checkDocker(true, io);

  // Validate inputs BEFORE any mutation: an invalid --base-url / CLAUDE_BASE_URL
  // or missing ANTHROPIC_MODEL must not rotate the token or write .env/config.
  const paths = bootstrapPaths(root);
  const envSource = existsSync(paths.env) ? paths.env : paths.envExample;
  if (!existsSync(envSource)) {
    die(`.env.example not found at ${paths.envExample}`);
  }
  const models = claudeModels(envSource);
  const resolvedBaseUrl = resolveClaudeBaseUrl(baseUrl, envSource);

  info(`${bold("[2/4]")} Bootstrapping config…`);
  const { createdEnv } = ensureConfigFiles(paths);
  const token = ensureAuthToken(paths, rotate);
  ensureAdminKey(paths, rotate);
  resolveBindIp(paths.env, io);

  info(`${bold("[3/4]")} Installing + configuring Claude Code…`);
  if (!ensureClaudeCode(io)) {
    die("Claude Code is not installed and could not be installed automatically.");
  }
  writeClaudeSettings(claudeSettingsInput(models, resolvedBaseUrl, token), io.claudeSettingsFile);

  if (mode === "docker") {
    info(`${bold("[4/4]")} Building Docker image…`);
    compose(root, ["build"], io);
  } else {
    info(`${bold("[4/4]")} Local mode — no image build needed.`);
    if (io.commandExists("bun")) {
      const code = io.runInherit("bun", ["install"], root);
      if (code !== 0) die(`bun install failed with exit code ${code}.`);
    }
  }

  ok("Setup complete.");
  if (createdEnv) {
    info("Activate at least one provider in .env, then run up:");
    info(
      "  External (no AWS needed): set e.g. ZAI_API_KEY (or DEEPSEEK_API_KEY, …) — the matching provider activates automatically.",
    );
    info(
      "  Bedrock: set BEDROCK_API_KEY (long-term key), or leave empty to skip Bedrock entirely.",
    );
    const adminEndpoint = resolveAdminEndpoint(paths.env);
    const configUi = adminEndpoint.ok ? `${adminEndpoint.baseUrl}/config` : "/config (admin UI)";
    info(
      `  The proxy also boots with no provider key at all; fix credentials later at ${configUi}.`,
    );
  }
  info(`Next: ${bold(`bun run cli up --${mode}`)}`);
}

export async function cmdUp(root: string, mode: Mode, io: CliEnv = realCliEnv): Promise<void> {
  const paths = bootstrapPaths(root);
  ensureConfigFiles(paths);
  // Replace a missing/placeholder PROXY_INBOUND_KEY before starting, so the
  // shipped placeholder can never be accepted as a live credential, and make
  // sure the admin key file exists for the example's admin block.
  ensureAuthToken(paths, false);
  ensureAdminKey(paths);
  if (mode === "local") {
    await localUp(root, paths.env, io);
    return;
  }
  checkDocker(true, io);
  const bind = resolveBindIp(paths.env, io);
  if (!bind) die("BIND_IP is required for Docker mode. Set it in .env (LAN IPv4).");
  const config = await loadLocalConfig(root, paths.env);
  compose(root, ["up", "-d", "--build"], io);
  ok(`Running in Docker (bound to ${bind} + 127.0.0.1 only — not 0.0.0.0).`);
  printAdminUiUrls(paths.env, config, bind);
  info(`  Configure Claude: ${bold("bun run cli config-claude")}`);
}

export function cmdDown(root: string, mode: Mode, io: CliEnv = realCliEnv): void {
  if (mode === "local") {
    localDown(root, io);
    return;
  }
  checkDocker(true, io);
  compose(root, ["down", "--remove-orphans"], io);
  ok("Stopped.");
}

export function cmdStatus(root: string, mode: Mode, io: CliEnv = realCliEnv): void {
  const envPath = join(root, ".env");
  if (mode === "local") {
    localStatus(root, envPath, io);
    return;
  }
  checkDocker(true, io);
  compose(root, ["ps"], io);
  const endpoint = resolveAdminEndpoint(envPath);
  if (endpoint.ok) info(`Admin UI: ${endpoint.baseUrl}/`);
  else warn(`Admin endpoint: ${endpoint.reason}`);
}

/** OS-specific follow command for `cmdLogs` (pure seam for tests). */
export function tailLogCommand(
  log: string,
  p: NodeJS.Platform = process.platform,
): [string, string[]] {
  if (p === "win32") {
    // Single-quote the path for PowerShell (only `'` needs doubling inside a
    // single-quoted literal) and use -LiteralPath so wildcard characters in the
    // path are not expanded. No interpolation into a double-quoted/executable
    // context, so a hostile path cannot inject PowerShell commands.
    const literal = log.replace(/'/g, "''");
    return [
      "powershell",
      ["-NoProfile", "-Command", `Get-Content -Wait -Tail 50 -LiteralPath '${literal}'`],
    ];
  }
  return ["tail", ["-f", log]];
}

export function cmdLogs(root: string, mode: Mode, io: CliEnv = realCliEnv): void {
  if (mode === "local") {
    const { log } = localPaths(root);
    if (!existsSync(log)) {
      warn("No local log file yet.");
      return;
    }
    const [cmd, args] = tailLogCommand(log);
    const code = io.runInherit(cmd, args);
    // 130 = SIGINT (user pressed Ctrl-C on the follow) — a normal way to stop.
    if (code !== 0 && code !== 130) die(`log tail failed with exit code ${code}.`);
    return;
  }
  checkDocker(true, io);
  compose(root, ["logs", "-f", "proxy"], io, true);
}

export function cmdConfigClaude(root: string, io: CliEnv = realCliEnv, baseUrl?: string): void {
  const paths = bootstrapPaths(root);
  ensureConfigFiles(paths);
  const resolved = resolveInboundKey(paths.env);
  if (!resolved.ok) {
    die(`${resolved.reason} Run setup first (it generates one).`);
  }
  if (resolved.source === "env") {
    warn(
      "Using legacy PROXY_INBOUND_KEY from .env — prefer PROXY_INBOUND_KEY_FILE (run setup to migrate).",
    );
  }
  if (!ensureClaudeCode(io)) {
    die("Claude Code is not installed and could not be installed automatically.");
  }
  const models = claudeModels(paths.env);
  writeClaudeSettings(
    claudeSettingsInput(models, resolveClaudeBaseUrl(baseUrl, paths.env), resolved.value),
    io.claudeSettingsFile,
  );
}

/**
 * Resolve the host-side sound PLAYER for the ping watcher (pure, exported for
 * tests). macOS gets first-class support (`afplay`, always present, plays on
 * the default audio device); Linux is best-effort via the first available of
 * paplay/ffplay/play; Windows has no built-in and returns null.
 */
export function resolveSoundPlayer(
  platform: "macos" | "linux" | "windows",
  has = (cmd: string): boolean => commandExists(cmd),
): { cmd: string; baseArgs: string[] } | null {
  if (platform === "macos") return { cmd: "afplay", baseArgs: [] };
  if (platform === "windows") return null;
  for (const [cmd, baseArgs] of [
    ["paplay", []],
    ["ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet"]],
    ["play", ["-q"]],
  ] as const) {
    if (has(cmd)) return { cmd, baseArgs: [...baseArgs] };
  }
  return null;
}

/** Poll cadence while the proxy is healthy (2s). */
const PING_INTERVAL_MS = 2000;
/** Cap for the exponential backoff applied while the proxy is unreachable (30s). */
const PING_BACKOFF_MAX_MS = 30000;

/**
 * Run a promise-producing step but resolve to `null` the instant `signal`
 * aborts — so a poll that is in flight (or a long wait) can never block
 * shutdown. A step rejection propagates unchanged. The `start` callback is
 * handed the same `signal` so a cancellable step (the real pollStatus passes it
 * to fetch) tears its own work down rather than being merely abandoned.
 */
function raceAbort<T>(
  start: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    start(signal).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Host-side serving-account change watcher: polls the proxy's public
 * /status.json (`servingAccount` — labels only) and plays a sound on the
 * default audio device whenever it changes (failover to another key, cooldown
 * expiry, provider shift). Runs on the HOST (the container cannot reach the
 * speakers) — works for both --local and --docker since it targets the
 * published port. Returns an exit code (0 for a clean shutdown) when `signal`
 * aborts; it never resolves otherwise.
 *
 * Three behaviours the earlier fire-and-forget loop got wrong:
 *  - an unreachable proxy is announced ONCE per transition (including when it
 *    was never reachable — the opening state), and again "reachable again" on
 *    recovery, so a stopped proxy is never silently ignored;
 *  - a failed poll no longer discards the last KNOWN account, so an account
 *    change that happened DURING an outage is still surfaced after recovery;
 *  - the poll interval backs off (2s → 4s → 8s → … capped at 30s) while the
 *    proxy is down, and resets to 2s on the first success, so a dead proxy is
 *    not hammered forever.
 */
async function cmdPing(
  soundPath: string | undefined,
  signal: AbortSignal,
  io: CliEnv = realCliEnv,
  root: string = projectRoot(),
): Promise<number> {
  const envPath = join(root, ".env");
  const endpoint = resolveAdminEndpoint(envPath);
  if (!endpoint.ok) die(endpoint.reason);
  const adminKey = resolveAdminKey(envPath);
  if (!adminKey.ok) die(adminKey.reason);
  const base = endpoint.baseUrl;
  const pollInit = {
    headers: { authorization: `Bearer ${adminKey.value}` },
    ...(endpoint.ca !== undefined ? { tls: { ca: endpoint.ca } } : {}),
  };
  const player = resolveSoundPlayer(io.currentPlatform());
  const sound = soundPath ?? "/System/Library/Sounds/Glass.aiff";
  // Probe the sound file ONCE at startup rather than on every play.
  let audio = false;
  if (player === null) {
    warn("No sound player on this platform (macOS: afplay). Watching without sound.");
  } else if (!existsSync(sound)) {
    warn(`Sound file not found: ${sound} — watching without sound.`);
  } else {
    audio = true;
  }
  let playWarned = false;
  const play = (): void => {
    if (player === null || !audio) return;
    let failure: string | null = null;
    try {
      if (io.runCapture(player.cmd, [...player.baseArgs, sound]) === null) {
        failure = `${player.cmd} exited non-zero`;
      }
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }
    if (failure !== null && !playWarned) {
      playWarned = true;
      warn(`Could not play the sound (${failure}); continuing without audio.`);
    }
  };

  info(`Watching ${base}/status.json for serving-account changes (Ctrl-C to stop)…`);
  const ts = (): string => new Date().toLocaleTimeString();
  let last: string | null | undefined; // last KNOWN account — survives an outage
  let reachable: boolean | undefined; // undefined until the first observation
  let outage = false; // a failed poll since the last successful one
  let backoff = PING_INTERVAL_MS;

  for (;;) {
    try {
      // The watcher signal is threaded into the poll, so an abort cancels the
      // in-flight fetch (not just this await) and the process can exit at once.
      const status = await raceAbort(
        (s) => io.pollStatus(`${base}/status.json`, s, pollInit),
        signal,
      );
      if (status === null) break; // aborted mid-poll
      // Any HTTP answer (even a non-2xx) means the proxy is reachable.
      if (reachable === false) info(`${ts()} proxy reachable again`);
      reachable = true;
      if (status !== undefined) {
        const cur = status.servingAccount ?? null;
        if (last !== undefined && cur !== last) {
          const when = outage ? " during an outage" : "";
          info(`${ts()} serving account changed${when}: ${last ?? "(none)"} -> ${cur ?? "(none)"}`);
          play();
        }
        last = cur;
      }
      outage = false;
      backoff = PING_INTERVAL_MS;
    } catch {
      // Proxy down or restarting — announce each transition once, then keep watching.
      if (reachable !== false) info(`${ts()} proxy unreachable at ${base}, waiting…`);
      reachable = false;
      outage = true;
    }
    if (signal.aborted) break;
    const wait = reachable === false ? backoff : PING_INTERVAL_MS;
    if (reachable === false) backoff = Math.min(backoff * 2, PING_BACKOFF_MAX_MS);
    await io.sleep(wait, signal);
    if (signal.aborted) break;
  }
  return 0;
}

/**
 * Wire the ping watcher's lifecycle: one AbortController driven by Ctrl-C
 * (SIGINT/SIGTERM), plus an optional external signal for tests. Awaits the
 * watcher, prints a single clean "stopped" line, and returns its exit code.
 * The handlers are removed on the way out so nothing leaks.
 */
async function runPingWatcher(
  soundPath: string | undefined,
  io: CliEnv,
  root: string,
  signal: AbortSignal | undefined,
): Promise<number> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (signal !== undefined) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", stop, { once: true });
  }
  try {
    const code = await cmdPing(soundPath, controller.signal, io, root);
    info("Ping watcher stopped.");
    return code;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (signal !== undefined) signal.removeEventListener("abort", stop);
  }
}

/**
 * Pure config diagnostics for {@link cmdDoctor} (exported for tests): one line
 * per notable state — ephemeral inbound key, load warnings, and per-provider /
 * per-region activity — in print order, with the severity the doctor prints.
 */
export function configDiagnostics(
  config: ProxyConfig,
  env?: Record<string, string | undefined>,
): {
  level: "ok" | "warn";
  line: string;
}[] {
  const out: { level: "ok" | "warn"; line: string }[] = [];
  if (config.inboundAuth.ephemeralKey) {
    out.push({
      level: "warn",
      line: "  Inbound key: EPHEMERAL (no inbound key configured) — changes on every restart; set PROXY_INBOUND_KEY_FILE in .env to persist.",
    });
  }
  for (const w of config.loadWarnings ?? []) {
    out.push({ level: "warn", line: `  config warning: ${w}` });
  }
  for (const [key, p] of Object.entries(config.providers.external)) {
    // Pool size next to the ok lines — cost attribution at a glance ("3 keys").
    const poolSuffix = p.credentials.length > 1 ? `, ${p.credentials.length} keys` : "";
    if (p.inactiveReason) {
      out.push({ level: "warn", line: `  ${key}: inactive — ${p.inactiveReason}` });
    } else if (p.regions) {
      for (const [regionKey, r] of Object.entries(p.regions)) {
        if (r.inactiveReason) {
          out.push({
            level: "warn",
            line: `  ${key}:${regionKey}: inactive — ${r.inactiveReason}`,
          });
        } else {
          const pool = r.credentials ?? p.credentials;
          const usable = pool.filter((e) => {
            const state = credentialState(e.credential, env);
            return state !== "empty" && state !== "placeholder";
          });
          out.push(
            usable.length === 0
              ? {
                  level: "warn",
                  line: `  ${key}:${regionKey}: skipped — credential unset/placeholder.`,
                }
              : {
                  level: "ok",
                  line: `  ${key}:${regionKey}: credential set (${p.type}${
                    usable.length > 1 ? `, ${usable.length} keys` : ""
                  }).`,
                },
          );
        }
      }
    } else {
      const state = credentialState(p.credential, env);
      out.push(
        state === "empty" || state === "placeholder"
          ? { level: "warn", line: `  ${key}: skipped — credential unset/placeholder.` }
          : { level: "ok", line: `  ${key}: credential set (${p.type}${poolSuffix}).` },
      );
    }
  }
  return out;
}

// --- Doctor config diagnostics (Task 6.2) ----------------------------------

/** One line of {@link doctorConfigDiagnostics}, with its print severity. */
export interface DoctorDiagnostic {
  readonly level: "ok" | "info" | "warn" | "error";
  readonly line: string;
}

/** Minimal stat surface for the logging-mode walk (satisfied by fs.Stats). */
export interface DoctorLogFsStat {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  readonly mode: number;
}

/** Injectable filesystem surface for the logging-mode walk. */
export interface DoctorLogFs {
  readonly lstatSync: (path: string) => DoctorLogFsStat;
  readonly readdirSync: (path: string) => readonly string[];
}

const REAL_DOCTOR_LOG_FS: DoctorLogFs = {
  lstatSync: (path) => lstatSync(path),
  readdirSync: (path) => readdirSync(path),
};

/** Options for {@link doctorConfigDiagnostics}. */
export interface DoctorConfigDiagnosticsOptions {
  /**
   * Config file path: relative `logging.dir` values resolve against its
   * directory (defaults to the process cwd when absent).
   */
  readonly configPath?: string;
  /** Filesystem seam for the logging-mode walk (defaults to the real fs). */
  readonly fs?: DoctorLogFs;
}

interface SecretTarget {
  readonly label: string;
  readonly ref: SecretInput;
  /**
   * True only for the bedrock credential: Bedrock is OPTIONAL (AGENTS.md) —
   * a missing env/file there only deactivates Bedrock (warning), while loose
   * permissions / unreadable existing files stay error-level (security).
   */
  readonly optional?: boolean;
}

function collectSecretTargets(config: ProxyConfig): SecretTarget[] {
  const targets: SecretTarget[] = [];
  const addPool = (label: string, pool: readonly CredentialPoolEntry[] | undefined): void => {
    if (pool === undefined) return;
    for (const entry of pool) {
      const suffix = entry.label !== undefined ? `[${entry.label}]` : "";
      targets.push({ label: `${label}${suffix}`, ref: entry.credential });
    }
  };
  const bedrock = config.providers.bedrock;
  if (bedrock !== undefined && bedrock.credential !== "") {
    targets.push({ label: "providers.bedrock", ref: bedrock.credential, optional: true });
  }
  for (const [key, provider] of Object.entries(config.providers.external)) {
    addPool(`providers.${key}`, provider.credentials);
    if (provider.regions !== undefined) {
      for (const [regionKey, region] of Object.entries(provider.regions)) {
        addPool(`providers.${key}:${regionKey}`, region.credentials);
      }
    }
  }
  for (const entry of config.inboundAuth.keys) {
    if (config.inboundAuth.ephemeralKey === true && entry.label === "ephemeral") continue;
    targets.push({ label: `inboundAuth[${entry.label}]`, ref: entry.secret });
  }
  if (config.admin !== undefined) {
    for (const entry of config.admin.keys) {
      targets.push({ label: `admin[${entry.label}]`, ref: entry.secret });
    }
  }
  return targets;
}

type ResolvedSecretRef = Exclude<SecretRef, { readonly kind: "literal" }>;

function describeSecretRef(
  ref: ResolvedSecretRef,
  env: Record<string, string | undefined>,
): string {
  if (ref.kind === "env") return `env var ${ref.envVar} is unset`;
  if ("path" in ref) {
    return ref.path === "" ? "file path is empty (env var unset?)" : `file ${ref.path}`;
  }
  const filePath = env[ref.envVar];
  return filePath === undefined || filePath === ""
    ? `env var ${ref.envVar} is unset`
    : `file ${filePath} (from ${ref.envVar})`;
}

function secretFailureLine(
  label: string,
  ref: ResolvedSecretRef,
  error: SecretReadError,
  env: Record<string, string | undefined>,
): string {
  const detail = describeSecretRef(ref, env);
  if (error === "missing-env" || error === "missing-file") {
    return `  Secret: ${label} is missing — ${detail}.`;
  }
  if (error === "bad-mode") {
    return `  Secret: ${label} permissions are too open (expected owner-only 0400/0600): ${detail}.`;
  }
  return `  Secret: ${label} is not readable: ${detail}.`;
}

function diagnoseSecrets(
  config: ProxyConfig,
  env: Record<string, string | undefined>,
  out: DoctorDiagnostic[],
): void {
  let fileRefs = 0;
  let fileRefsOk = 0;
  for (const target of collectSecretTargets(config)) {
    const ref = typeof target.ref === "string" ? parseSecretInput(target.ref) : target.ref;
    if (ref.kind === "literal") {
      if (ref.value === "") continue;
      out.push({
        level: "warn",
        line: `  Secret: ${target.label} is a literal value — move it to an owner-only file and reference \${<NAME>_FILE} or keyFile.`,
      });
      continue;
    }
    if (ref.kind === "env") {
      out.push({
        level: "warn",
        line: `  Secret: ${target.label} uses the legacy \${${ref.envVar}} env reference — migrate to \${${ref.envVar}_FILE} or keyFile.`,
      });
    } else {
      fileRefs++;
    }
    const result = readSecret(ref, env);
    if (result.value === null) {
      const error = result.error ?? "read-error";
      const failureLine = secretFailureLine(target.label, ref, error, env);
      if (target.optional === true && (error === "missing-env" || error === "missing-file")) {
        out.push({
          level: "warn",
          line: `  Secret: ${target.label} bedrock disabled: credential is not set/readable — optional provider inactive (${describeSecretRef(ref, env)}).`,
        });
      } else {
        out.push({ level: "error", line: failureLine });
      }
    } else if (result.value === "") {
      if (target.optional === true) {
        out.push({
          level: "warn",
          line: `  Secret: ${target.label} bedrock disabled: credential is empty — optional provider inactive (${describeSecretRef(ref, env)}).`,
        });
      } else {
        out.push({
          level: "error",
          line: `  Secret: ${target.label} secret file is empty: ${describeSecretRef(ref, env)}.`,
        });
      }
    } else if (ref.kind === "file") {
      fileRefsOk++;
    }
  }
  if (fileRefs > 0 && fileRefsOk === fileRefs) {
    const noun = fileRefs === 1 ? "reference" : "references";
    out.push({ level: "ok", line: `  Secrets: all ${fileRefs} file ${noun} readable.` });
  }
}

function checkTlsBlock(label: string, cfg: TlsConfig, out: DoctorDiagnostic[]): boolean {
  try {
    loadTlsMaterial(cfg);
    out.push({
      level: "ok",
      line: `  TLS: ${label} certificate and key readable (key owner-only).`,
    });
    return true;
  } catch (err) {
    out.push({
      level: "error",
      line: `  TLS: ${label}: ${err instanceof Error ? err.message : String(err)}`,
    });
    return false;
  }
}

function effectiveAdminHost(
  configHost: string | undefined,
  serverHost: string,
  env: Record<string, string | undefined>,
): string {
  const envHost = env.ADMIN_HOST;
  if (envHost !== undefined && envHost !== "") return envHost;
  const configured = configHost ?? serverHost;
  // 0.0.0.0 (explicit ADMIN_HOST, admin.host, or inherited server.host) is a
  // non-loopback bind for doctor purposes even though startListeners would
  // downgrade it to loopback at runtime — doctor errors so the operator
  // fixes the config instead of silently serving loopback-only.
  return configured !== "" ? configured : "127.0.0.1";
}

function diagnoseTlsAndAdmin(
  config: ProxyConfig,
  env: Record<string, string | undefined>,
  out: DoctorDiagnostic[],
): void {
  const serverTls = config.server.tls;
  let serverTlsOk = false;
  if (serverTls !== undefined) {
    serverTlsOk = checkTlsBlock("server.tls", serverTls, out);
  } else {
    out.push({
      level: "warn",
      line: "  TLS: server.tls not configured — inference listener serves plain HTTP (local development only).",
    });
  }
  if (serverTls !== undefined && config.server.tlsPort !== undefined) {
    const envHost = env.HOST;
    const host =
      envHost !== undefined && envHost !== "" ? envHost : config.server.host || "127.0.0.1";
    const envPort = env.PORT;
    const port = envPort !== undefined && envPort !== "" ? envPort : String(config.server.port);
    const tlsPort = config.server.tlsPort;
    if (isLoopbackBind(host)) {
      out.push({
        level: "warn",
        line: `  TLS: dual-listener mode — plain HTTP inference explicitly enabled on ${host}:${port}; HTTPS inference is on https://${host}:${tlsPort}.`,
      });
    } else {
      out.push({
        level: "warn",
        line: `  TLS: dual-listener mode — plain HTTP inference explicitly enabled on ${host}:${port} (LAN plaintext exception, explicit Owner choice); TLS clients must use https://${host}:${tlsPort}.`,
      });
    }
  }
  const admin = config.admin;
  if (admin === undefined) {
    out.push({ level: "warn", line: "  Admin: not configured — management UI/API disabled." });
    return;
  }
  let adminTlsOk = false;
  if (admin.tls !== undefined) adminTlsOk = checkTlsBlock("admin.tls", admin.tls, out);
  if (admin.keys.length === 0) {
    out.push({ level: "error", line: "  Admin: no usable keys configured." });
  } else {
    const noun = admin.keys.length === 1 ? "key" : "keys";
    out.push({
      level: "ok",
      line: `  Admin: listener configured (port ${admin.port}, ${admin.keys.length} ${noun}).`,
    });
  }
  const effectiveTls = admin.tls ?? serverTls;
  if (effectiveTls !== undefined) {
    // Gate the ok line on the effective block having validated: an invalid
    // TLS block already produced an error line above and must not also claim
    // the admin listener is "using" it.
    const effectiveOk = admin.tls !== undefined ? adminTlsOk : serverTlsOk;
    if (effectiveOk) {
      const source = admin.tls !== undefined ? "admin.tls" : "server.tls";
      out.push({ level: "ok", line: `  Admin TLS: using ${source}.` });
    }
  } else {
    const adminHost = effectiveAdminHost(admin.host, config.server.host, env);
    if (isLoopbackBind(adminHost)) {
      out.push({
        level: "warn",
        line: `  Admin TLS: not configured — admin listener on loopback ${adminHost} serves plain HTTP (local development only).`,
      });
    } else {
      out.push({
        level: "error",
        line: `  Admin TLS: not configured — non-loopback admin host ${adminHost} is downgraded to loopback 127.0.0.1; configure admin.tls or server.tls to expose it.`,
      });
    }
  }
}

function diagnoseContextWindows(config: ProxyConfig, out: DoctorDiagnostic[]): void {
  for (const [key, provider] of Object.entries(config.providers.external)) {
    if ((provider.contextWindows?.length ?? 0) === 0) {
      out.push({
        level: "warn",
        line: `  ${key}: no contextWindows rules configured — context-window guard is inactive.`,
      });
    }
  }
}

function diagnoseBlockedModels(config: ProxyConfig, out: DoctorDiagnostic[]): void {
  const globs = config.blockedModels;
  if (globs === undefined || globs.length === 0) return;
  for (const [tier, entries] of Object.entries(config.virtualModels ?? {})) {
    for (const entry of entries) {
      if (isBlockedCanonicalId(entry, globs)) {
        out.push({
          level: "error",
          line: `  Blocked model: virtualModels["${tier}"] references blocked "${entry}".`,
        });
      }
    }
  }
  for (const [key, provider] of Object.entries(config.providers.external)) {
    const backend = provider.type === "anthropic" ? "anthropic" : "openai";
    const prefixes = provider.regions ? Object.keys(provider.regions) : ["global"];
    if (prefixes.some((prefix) => isBlockedCanonicalId(`${key}.${backend}.${prefix}.`, globs))) {
      out.push({
        level: "error",
        line: `  Blocked model: provider "${key}" matches blockedModels.`,
      });
    }
  }
  if (config.providers.bedrock !== undefined) {
    const prefixes = config.regions.flatMap((region) => [
      `bedrock.converse.${region.key}.`,
      `bedrock.mantle.${region.key}.`,
    ]);
    if (prefixes.some((prefix) => isBlockedCanonicalId(prefix, globs))) {
      out.push({
        level: "error",
        line: '  Blocked model: provider "bedrock" matches blockedModels.',
      });
    }
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function doctorErrnoCode(err: unknown): string {
  const code = (err as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : "unknown";
}

function formatOctalMode(mode: number): string {
  return (mode & 0o777).toString(8).padStart(4, "0");
}

function isLooseMode(mode: number): boolean {
  return (mode & 0o077) !== 0;
}

/** Files must be 0600/0400 owner-only (no group/other or owner-exec bits). */
function isLooseFileMode(mode: number): boolean {
  return (mode & 0o177) !== 0;
}

function diagnoseLogModes(
  config: ProxyConfig,
  opts: DoctorConfigDiagnosticsOptions,
  out: DoctorDiagnostic[],
): void {
  const baseDir = opts.configPath !== undefined ? dirname(opts.configPath) : process.cwd();
  const root = isAbsolute(config.logging.dir)
    ? config.logging.dir
    : join(baseDir, config.logging.dir);
  const fsOps = opts.fs ?? REAL_DOCTOR_LOG_FS;
  let rootStat: DoctorLogFsStat;
  try {
    rootStat = fsOps.lstatSync(root);
  } catch (err) {
    if (doctorErrnoCode(err) === "ENOENT") {
      out.push({
        level: "info",
        line: `  Logging: ${root} does not exist yet (created on start).`,
      });
    } else {
      out.push({
        level: "error",
        line: `  Logging: cannot inspect ${root}: ${describeError(err)}.`,
      });
    }
    return;
  }
  if (rootStat.isSymbolicLink()) {
    out.push({ level: "info", line: `  Logging: ${root} is a symlink (skipped).` });
    return;
  }
  if (!rootStat.isDirectory()) {
    out.push({ level: "error", line: `  Logging: ${root} is not a directory.` });
    return;
  }
  let bad = 0;
  let failed = 0;
  const walk = (current: string): void => {
    let stat: DoctorLogFsStat;
    try {
      stat = fsOps.lstatSync(current);
    } catch (err) {
      failed++;
      out.push({
        level: "error",
        line: `  Logging: cannot inspect ${current}: ${describeError(err)}.`,
      });
      return;
    }
    if (isLooseMode(stat.mode)) {
      bad++;
      out.push({
        level: "error",
        line: `  Logging: directory ${current} has mode ${formatOctalMode(stat.mode)}; expected 0700 (owner-only).`,
      });
    }
    let names: readonly string[];
    try {
      names = fsOps.readdirSync(current);
    } catch (err) {
      failed++;
      out.push({
        level: "error",
        line: `  Logging: cannot read directory ${current}: ${describeError(err)}.`,
      });
      return;
    }
    for (const name of names) {
      const full = join(current, name);
      let child: DoctorLogFsStat;
      try {
        child = fsOps.lstatSync(full);
      } catch (err) {
        failed++;
        out.push({
          level: "error",
          line: `  Logging: cannot inspect ${full}: ${describeError(err)}.`,
        });
        continue;
      }
      if (child.isSymbolicLink()) continue;
      if (child.isDirectory()) {
        walk(full);
      } else if (child.isFile() && isLooseFileMode(child.mode)) {
        bad++;
        out.push({
          level: "error",
          line: `  Logging: file ${full} has mode ${formatOctalMode(child.mode)}; expected 0600 (owner-only).`,
        });
      }
    }
  };
  walk(root);
  if (bad === 0 && failed === 0) {
    out.push({
      level: "ok",
      line: `  Logging: ${root} has owner-only modes (dirs 0700, files 0600).`,
    });
  }
}

function isValidPortNumber(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port < 65536;
}

function hostProblem(host: string): string | undefined {
  if (host.trim() === "") return "empty";
  if (/\s/.test(host)) return "contains whitespace";
  return undefined;
}

function readEnvPort(
  raw: string | undefined,
  name: string,
  fail: (line: string) => void,
): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n >= 65536) {
    fail(`  Listeners: invalid ${name} env value ${JSON.stringify(raw)} (expected 1..65535).`);
    return undefined;
  }
  return n;
}

function diagnoseListeners(
  config: ProxyConfig,
  env: Record<string, string | undefined>,
  out: DoctorDiagnostic[],
): void {
  let failed = false;
  const fail = (line: string): void => {
    failed = true;
    out.push({ level: "error", line });
  };
  if (!isValidPortNumber(config.server.port)) {
    fail(
      `  Listeners: config.server.port ${String(config.server.port)} is invalid (expected 1..65535).`,
    );
  }
  const serverHostProblem = hostProblem(config.server.host);
  if (serverHostProblem !== undefined) {
    fail(
      `  Listeners: config.server.host "${config.server.host}" is invalid (${serverHostProblem}).`,
    );
  }
  const envPort = readEnvPort(env.PORT, "PORT", fail);
  const inferencePort =
    envPort ?? (isValidPortNumber(config.server.port) ? config.server.port : undefined);
  const rawTlsPort = config.server.tlsPort;
  let tlsPort: number | undefined;
  if (rawTlsPort !== undefined) {
    if (!isValidPortNumber(rawTlsPort)) {
      fail(
        `  Listeners: config.server.tlsPort ${String(rawTlsPort)} is invalid (expected 1..65535).`,
      );
    } else {
      tlsPort = rawTlsPort;
    }
    if (config.server.tls === undefined) {
      fail("  Listeners: config.server.tlsPort requires server.tls.");
    }
  }
  if (tlsPort !== undefined && inferencePort !== undefined && tlsPort === inferencePort) {
    fail(
      `  Listeners: config.server.tlsPort ${tlsPort} conflicts with inference port ${inferencePort}.`,
    );
  }
  const tlsPortFragment = tlsPort !== undefined ? `, HTTPS inference port ${tlsPort}` : "";
  const admin = config.admin;
  if (admin === undefined) {
    if (!failed) {
      out.push({
        level: "ok",
        line: `  Listeners: inference port ${inferencePort ?? config.server.port}${tlsPortFragment}; admin listener not configured.`,
      });
    }
    return;
  }
  if (!isValidPortNumber(admin.port)) {
    fail(`  Listeners: config.admin.port ${String(admin.port)} is invalid (expected 1..65535).`);
  }
  if (admin.host !== undefined) {
    const adminHostProblem = hostProblem(admin.host);
    if (adminHostProblem !== undefined) {
      fail(`  Listeners: config.admin.host "${admin.host}" is invalid (${adminHostProblem}).`);
    }
  }
  const envAdminPort = readEnvPort(env.ADMIN_PORT, "ADMIN_PORT", fail);
  const adminPort = envAdminPort ?? (isValidPortNumber(admin.port) ? admin.port : undefined);
  if (inferencePort !== undefined && adminPort !== undefined && inferencePort === adminPort) {
    fail(`  Listeners: inference port ${inferencePort} conflicts with admin port ${adminPort}.`);
  }
  if (tlsPort !== undefined && adminPort !== undefined && tlsPort === adminPort) {
    fail(`  Listeners: config.server.tlsPort ${tlsPort} conflicts with admin port ${adminPort}.`);
  }
  if (!failed) {
    out.push({
      level: "ok",
      line: `  Listeners: inference port ${inferencePort}${tlsPortFragment}, admin port ${adminPort}.`,
    });
  }
}

/**
 * Pure config diagnostics for `doctor` (exported for tests): the existing
 * provider/load-warning lines plus every Task 6.2 config check — secret refs
 * (file readable + owner-only, literal/legacy warnings; never prints secret
 * values), TLS material + admin listener rules, contextWindows coverage,
 * blockedModels references (error), logging dir/file modes, and listener
 * conflicts. Never touches the network.
 */
export function doctorConfigDiagnostics(
  config: ProxyConfig,
  env?: Record<string, string | undefined>,
  opts: DoctorConfigDiagnosticsOptions = {},
): DoctorDiagnostic[] {
  const source = env ?? process.env;
  const out: DoctorDiagnostic[] = [];
  for (const d of configDiagnostics(config, env)) out.push(d);
  const bedrockCredential = config.providers.bedrock?.credential;
  if (bedrockCredential !== undefined && credentialState(bedrockCredential, env) === "dev") {
    out.push({
      level: "warn",
      line: "  Bedrock: dev-mode AWS env credentials in use — production should use an owner-only ${BEDROCK_API_KEY_FILE} reference.",
    });
  }
  diagnoseSecrets(config, source, out);
  diagnoseTlsAndAdmin(config, source, out);
  diagnoseContextWindows(config, out);
  diagnoseBlockedModels(config, out);
  diagnoseLogModes(config, opts, out);
  diagnoseListeners(config, source, out);
  return out;
}

function resolveDoctorConfigPath(root: string, configPath: string | undefined): string {
  if (configPath === undefined) return bootstrapPaths(root).config;
  return isAbsolute(configPath) ? configPath : resolve(configPath);
}

/**
 * Validate the environment + effective config. Returns the process exit code:
 * 0 when no error-level diagnostic was found (the admin reachability probe is
 * a soft warning only), 1 for invalid/missing config or any error diagnostic.
 * `configPath` is the raw `--config <path>` value: when given it selects that
 * config file (env = process env overlaid with the project-root `.env`) and
 * skips the admin reachability probe (offline pre-deploy check).
 */
export async function cmdDoctor(
  root: string,
  mode: Mode,
  io: CliEnv = realCliEnv,
  configPath?: string,
): Promise<number> {
  const paths = bootstrapPaths(root);
  const env = { ...process.env, ...readEnvFile(paths.env) };
  info(`ccpp ${VERSION} (${commitSha(env)})`);
  info(bold("Environment check:"));
  checkBun(io);
  checkDocker(false, io);
  const explicitConfig = configPath !== undefined;
  if (explicitConfig && configPath === "") {
    warn("  --config requires a file path.");
    return 1;
  }
  info(existsSync(paths.env) ? "  .env present." : "  .env missing (run setup).");
  info(`  Env file: ${paths.env}`);
  const resolvedConfigPath = resolveDoctorConfigPath(root, configPath);
  const configExists = existsSync(resolvedConfigPath);
  const configLabel = explicitConfig ? resolvedConfigPath : "config.local.jsonc";
  if (explicitConfig) {
    info(
      configExists
        ? `  config present: ${resolvedConfigPath}.`
        : `  config missing: ${resolvedConfigPath}.`,
    );
  } else {
    info(
      configExists ? "  config.local.jsonc present." : "  config.local.jsonc missing (run setup).",
    );
  }
  info(`  Config file: ${resolvedConfigPath}`);
  const bind = getEnvValue(paths.env, "BIND_IP");
  if (bind && bind.trim() !== "") {
    const v = verifyBindIp(bind.trim());
    info(v.ok ? `  BIND_IP=${bind} OK.` : `  BIND_IP=${bind} PROBLEM: ${v.reason}.`);
  } else {
    const derived = deriveBindIp(io.networkInterfaces);
    info(
      derived
        ? `  BIND_IP unset — would derive ${derived}.`
        : "  BIND_IP unset and none derivable (VPN-only?).",
    );
  }
  info(`  Run mode: ${mode}.`);

  // Key-file / admin-endpoint diagnostics (spec §1.5): keys are read at call
  // time from owner-only files; a legacy inline inbound key earns a warning.
  const inboundKey = resolveInboundKey(paths.env);
  if (!inboundKey.ok) {
    warn(`  Inbound key: ${inboundKey.reason}`);
  } else if (inboundKey.source === "env") {
    warn(
      "  Inbound key: legacy PROXY_INBOUND_KEY in .env — prefer PROXY_INBOUND_KEY_FILE (run setup to migrate).",
    );
  } else {
    ok("  Inbound key: PROXY_INBOUND_KEY_FILE readable.");
  }
  const adminKey = resolveAdminKey(paths.env);
  if (adminKey.ok) ok("  Admin key: ADMIN_KEY_FILE readable.");
  else warn(`  Admin key: ${adminKey.reason}`);
  const endpoint = resolveAdminEndpoint(paths.env);
  if (endpoint.ok) info(`  Admin endpoint: ${endpoint.baseUrl}/`);
  else warn(`  Admin endpoint: ${endpoint.reason}`);

  if (!configExists) {
    if (explicitConfig) {
      warn(`  Config file not found: ${resolvedConfigPath}`);
      return 1;
    }
    return 0;
  }

  // Config + provider-state check: parse the config exactly like the server
  // would (process env overlaid with .env) and classify every credential, so
  // "why is provider X missing" is answerable without opening the logs.
  info(bold("Config check:"));
  let config: ProxyConfig;
  try {
    config = await loadConfig(resolvedConfigPath, env);
    ok(`  ${configLabel} parses and validates.`);
    const bedrockMode = resolveBedrockMode(config.providers.bedrock?.credential, env);
    if (bedrockMode.enabled) {
      ok("  Bedrock: enabled.");
    } else {
      warn(`  Bedrock: disabled — ${bedrockMode.reason}`);
    }
  } catch (err) {
    warn(`  ${configLabel} INVALID: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (Object.keys(config.providers.external).length === 0) {
    warn("  No external providers configured (see config.example.jsonc).");
  }

  let errorCount = 0;
  for (const d of doctorConfigDiagnostics(config, env, { configPath: resolvedConfigPath })) {
    if (d.level === "ok") ok(d.line);
    else if (d.level === "info") info(d.line);
    else if (d.level === "warn") warn(d.line);
    else {
      err(d.line);
      errorCount++;
    }
  }

  if (explicitConfig) {
    info("  Admin reachability: skipped in --config offline mode.");
  } else if (endpoint.ok && adminKey.ok) {
    const init: PollInit = {
      headers: { authorization: `Bearer ${adminKey.value}` },
      ...(endpoint.ca !== undefined ? { tls: { ca: endpoint.ca } } : {}),
    };
    let reachable = false;
    try {
      reachable =
        (await io.pollStatus(`${endpoint.baseUrl}/status.json`, undefined, init)) !== undefined;
    } catch {
      reachable = false;
    }
    if (reachable) ok(`  Admin reachable at ${endpoint.baseUrl}/.`);
    else warn(`  Admin not reachable at ${endpoint.baseUrl}/ (is the proxy running?).`);
  } else {
    info("  Admin reachability: skipped (admin endpoint/key unavailable).");
  }

  return errorCount > 0 ? 1 : 0;
}

export function usage(): void {
  info(
    [
      "claude-code-provider-proxy CLI",
      "",
      "  bun run cli <command> [--local|--docker] [--rotate] [--base-url <url>]",
      "",
      "Commands:",
      "  setup            install deps + Claude Code, bootstrap config, gen token",
      "  up | start       start the proxy",
      "  down | stop      stop the proxy",
      "  restart          stop then start",
      "  status           show status + registry URLs",
      "  logs             follow logs",
      "  config-claude    (re)write Claude Code settings",
      "  ping [sound]     watch the proxy; play a sound when the serving",
      "                   account changes (default: macOS Glass.aiff)",
      "  doctor           diagnose environment + config (offline validation)",
      "  version          print version (also --version)",
      "  help             this message",
      "",
      "Modes: --docker (default if Docker present) | --local (bare Bun process)",
      "Flags: --rotate  regenerate the shared proxy auth token",
      "       --base-url <url>  Claude Code base URL for setup/config-claude",
      "                   (e.g. http://192.168.1.90:8787 for a remote proxy;",
      "                   overrides CLAUDE_BASE_URL in .env; default",
      "                   http://127.0.0.1:<PORT>)",
      "       --config <path>   config file for doctor (offline; default",
      "                   config.local.jsonc; process env + root .env)",
    ].join("\n"),
  );
}

/**
 * The CLI entry point. Returns the process exit code: 0 for a normal run, or
 * the value a long-running command (the ping watcher) settles on when aborted,
 * so the boot guard can exit deterministically instead of the process being
 * kept alive by a watch loop. An optional external `signal` cancels the watch
 * (used by tests; production wires SIGINT/SIGTERM inside the ping command).
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  io: CliEnv = realCliEnv,
  root: string = projectRoot(),
  signal?: AbortSignal,
): Promise<number> {
  const args = parseArgs(argv);
  if (args.command === "help" || args.command === "-h" || args.command === "--help") {
    usage();
    return 0;
  }
  if (args.command === "version") {
    info(`ccpp ${VERSION} (${commitSha()})`);
    return 0;
  }
  const mode = resolveMode(args.mode, io);
  switch (args.command) {
    case "setup":
      cmdSetup(root, mode, args.rotate, io, args.baseUrl);
      break;
    case "up":
    case "start":
      await cmdUp(root, mode, io);
      break;
    case "down":
    case "stop":
      cmdDown(root, mode, io);
      break;
    case "restart":
      cmdDown(root, mode, io);
      await cmdUp(root, mode, io);
      break;
    case "status":
      cmdStatus(root, mode, io);
      break;
    case "logs":
      cmdLogs(root, mode, io);
      break;
    case "config-claude":
      cmdConfigClaude(root, io, args.baseUrl);
      break;
    case "doctor":
      return await cmdDoctor(root, mode, io, args.configPath);
    case "ping":
      return runPingWatcher(args.arg, io, root, signal);
    default:
      warn(`Unknown command: ${args.command}`);
      usage();
      process.exit(1);
  }
  return 0;
}

/**
 * Fatal-exit handler for the boot guard: report the error and exit non-zero.
 * Extracted (and exported) so its body is exercised directly instead of hiding
 * inside a never-run `import.meta.main` arrow.
 */
export function cliErrorExit(err: unknown): void {
  console.error(err);
  process.exit(1);
}

/** Adopt main()'s resolved code as the process exit status (exported for tests). */
export function setExitCode(code: number): void {
  process.exitCode = code;
}

// Only run the CLI when executed directly (`bun run src/cli/index.ts ...`),
// not when imported (e.g. by the module smoke test), mirroring server.ts.
// The resolved code becomes the process exit status (a clean ping shutdown is
// 0), so a non-zero return is not silently discarded; a rejection still forces
// a non-zero exit through cliErrorExit.
if (import.meta.main) {
  main().then(setExitCode).catch(cliErrorExit);
}
