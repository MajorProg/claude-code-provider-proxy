/**
 * `.env` read/write helpers and proxy auth-token generation.
 *
 * The .env writer preserves existing comments, ordering, and unrelated keys —
 * it only rewrites the single key requested (or appends it if absent). This
 * keeps the human-authored .env.example structure intact after `setup`.
 *
 * Parsing is dotenv-compatible: `export ` prefixes, surrounding whitespace and
 * `KEY = value` spacing are tolerated, double/single-quoted values are unwrapped
 * (double quotes honor common backslash escapes), and inline comments after an
 * unquoted value are stripped. The shipped `.env` formats continue to parse
 * exactly as before.
 *
 * Token chain (all three carry the SAME generated secret):
 *   .env PROXY_INBOUND_KEY_FILE -> secrets/proxy_inbound_key (0600)
 *     -> config.local.jsonc inboundAuth.keys via ${PROXY_INBOUND_KEY_FILE}
 *     -> ~/.claude/settings.json ANTHROPIC_AUTH_TOKEN
 * The legacy inline PROXY_INBOUND_KEY is still read (with a warning).
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { INBOUND_KEY_PLACEHOLDER, isPlaceholderInboundKey } from "../auth/inbound.ts";
import { DEFAULT_ADMIN_PORT } from "../config.ts";
import { readSecret } from "../secrets.ts";

export { INBOUND_KEY_PLACEHOLDER };

/**
 * Generate a cryptographically strong proxy auth token.
 * Format: `ccpp_` + base64url(32 random bytes) = 256 bits of entropy.
 */
export function generateAuthToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64url = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `ccpp_${b64url}`;
}

/** Parse a double-quoted value body: unwrap escapes (dotenv semantics). */
function unescapeDoubleQuoted(body: string): string {
  return body.replace(/\\(.)/g, (_match, ch: string) => {
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case '"':
        return '"';
      case "\\":
        return "\\";
      default:
        // Unknown escape: keep both characters verbatim.
        return `\\${ch}`;
    }
  });
}

/** Find the closing quote for a quoted value, honoring backslash escapes. */
function findClosingDoubleQuote(rest: string): number {
  for (let i = 1; i < rest.length; i++) {
    const ch = rest[i] as string;
    if (ch === "\\") {
      i++; // skip the escaped character
      continue;
    }
    if (ch === '"') return i;
  }
  return -1;
}

/** Parse the raw text after `KEY=` into the value a dotenv loader would see. */
function parseEnvValue(raw: string): string {
  const rest = raw.trimStart();
  if (rest.startsWith('"')) {
    const end = findClosingDoubleQuote(rest);
    if (end !== -1) return unescapeDoubleQuoted(rest.slice(1, end));
  } else if (rest.startsWith("'")) {
    const end = rest.indexOf("'", 1);
    if (end !== -1) return rest.slice(1, end);
  }
  // Unquoted: trim, then strip an inline comment (`#` at start or after whitespace).
  const trimmed = rest.trimEnd();
  if (trimmed.startsWith("#")) return "";
  const comment = /(^|\s)#/.exec(trimmed);
  const value = comment ? trimmed.slice(0, comment.index) : trimmed;
  return value.trimEnd();
}

/** Match one `.env` assignment line (`export KEY = value` allowed). */
function parseEnvLine(line: string): { key: string; value: string; prefix: string } | null {
  const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
  if (!m) return null;
  const prefix = m[1] as string;
  const key = m[2] as string;
  const raw = m[3] as string;
  return { key, value: parseEnvValue(raw), prefix };
}

/** Read a single key's value from a .env file (last occurrence wins). */
export function getEnvValue(envPath: string, key: string): string | undefined {
  if (!existsSync(envPath)) return undefined;
  const text = readFileSync(envPath, "utf8");
  let value: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (parsed && parsed.key === key) value = parsed.value;
  }
  return value;
}

/**
 * Read every `KEY=VALUE` pair from a .env file into a plain record (comment
 * lines ignored; last occurrence wins). Used by `doctor` to build the env the
 * server process would see (process env overlaid with .env).
 */
export function readEnvFile(envPath: string): Record<string, string> {
  if (!existsSync(envPath)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (parsed) out[parsed.key] = parsed.value;
  }
  return out;
}

/** Serialize a value for a `.env` assignment, quoting when needed. */
function formatEnvValue(value: string): string {
  if (value === "") return "";
  // Safe unquoted values contain no whitespace, comment character, quotes, or
  // backslash (all of which the parser treats specially).
  if (/^[^\s#"'\\]+$/.test(value)) return value;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

/**
 * Set a single key in a .env file, preserving comments/order/other keys.
 * Rewrites the last matching line, or appends the key if it does not exist.
 * Values containing newlines are rejected (they cannot be represented on one
 * assignment line); all other values are quoted/escaped so they round-trip.
 */
export function setEnvValue(envPath: string, key: string, value: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Refusing to write ${key}: value must not contain newlines`);
  }
  const text = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const lines = text.split(/\r?\n/);
  const formatted = formatEnvValue(value);
  let lastIdx = -1;
  let lastPrefix = "";
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseEnvLine(lines[i] ?? "");
    if (parsed && parsed.key === key) {
      lastIdx = i;
      lastPrefix = parsed.prefix;
    }
  }
  if (lastIdx >= 0) {
    lines[lastIdx] = `${lastPrefix}${key}=${formatted}`;
  } else {
    // Append, keeping a single trailing newline.
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    lines.push(`${key}=${formatted}`);
  }
  let out = lines.join("\n");
  if (!out.endsWith("\n")) out += "\n";
  // .env holds PROXY_INBOUND_KEY + provider credentials — keep it owner-only.
  // Write atomically (temp file in the same dir + rename) so a crash mid-write
  // can't truncate the operator's .env. The temp file is created 0o600 so the
  // secret is never briefly world-readable.
  const tmp = `${envPath}.${process.pid}.tmp`;
  writeFileSync(tmp, out, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600); // enforce perms even where the mode option is ignored
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
  renameSync(tmp, envPath); // atomic replace on the same filesystem
}

/** True if the inbound key is unset, empty, or still the shipped placeholder. */
export function isInboundKeyUnset(value: string | undefined): boolean {
  return value === undefined || value.trim() === "" || isPlaceholderInboundKey(value);
}

// ---------------------------------------------------------------------------
// Secret-file and admin-client resolution (swarm requirements §1.5, R23)
// ---------------------------------------------------------------------------

/** Where a resolved key came from: a `*_FILE` path (preferred) or inline env. */
export type KeySource = "file" | "env";

/** Machine-readable failure class for key resolution. */
export type ResolvedKeyError = "unset" | "missing-file" | "bad-mode" | "read-error" | "placeholder";

/** Outcome of resolving a key from `.env` (never carries the path on failure). */
export type ResolvedKey =
  | { readonly ok: true; readonly value: string; readonly source: KeySource }
  | { readonly ok: false; readonly reason: string; readonly error: ResolvedKeyError };

/** Resolve a `.env` file path relative to the directory holding `.env`. */
function envFilePath(envPath: string, raw: string): string {
  const trimmed = raw.trim();
  return isAbsolute(trimmed) ? trimmed : join(dirname(envPath), trimmed);
}

/** Human-readable cause for a failed secret-file read (never a path). */
function describeReadError(error: string | undefined): string {
  if (error === "bad-mode") return "permissions are not owner-only (0600/0400 required)";
  if (error === "missing-file") return "file is missing";
  return "file could not be read";
}

function readEnvKeyFile(envPath: string, raw: string, varName: string): ResolvedKey {
  const result = readSecret({ kind: "file", path: envFilePath(envPath, raw) });
  if (result.value === null) {
    const error: ResolvedKeyError =
      result.error === "bad-mode"
        ? "bad-mode"
        : result.error === "missing-file"
          ? "missing-file"
          : "read-error";
    return {
      ok: false,
      reason: `${varName} is unreadable: ${describeReadError(result.error)}.`,
      error,
    };
  }
  if (result.value === "" || isPlaceholderInboundKey(result.value)) {
    return {
      ok: false,
      error: "placeholder",
      reason: `${varName} holds an empty or placeholder key. Run setup to generate a real key.`,
    };
  }
  return { ok: true, value: result.value, source: "file" };
}

/**
 * Resolve the effective inference (inbound) key from `.env`, reading the file
 * at call time: `PROXY_INBOUND_KEY_FILE` (preferred) or the legacy inline
 * `PROXY_INBOUND_KEY` (callers warn when source === "env").
 */
export function resolveInboundKey(envPath: string): ResolvedKey {
  const fileRaw = getEnvValue(envPath, "PROXY_INBOUND_KEY_FILE");
  if (fileRaw !== undefined && fileRaw.trim() !== "") {
    return readEnvKeyFile(envPath, fileRaw, "PROXY_INBOUND_KEY_FILE");
  }
  const legacy = getEnvValue(envPath, "PROXY_INBOUND_KEY");
  if (legacy === undefined || legacy.trim() === "") {
    return {
      ok: false,
      error: "unset",
      reason:
        "No inbound key in .env: set PROXY_INBOUND_KEY_FILE (preferred) or PROXY_INBOUND_KEY. Run setup first (it generates one).",
    };
  }
  const value = legacy.trim();
  if (isPlaceholderInboundKey(value)) {
    return {
      ok: false,
      error: "placeholder",
      reason:
        "PROXY_INBOUND_KEY is still the shipped placeholder in .env. Run setup (or up) to generate a real token.",
    };
  }
  return { ok: true, value, source: "env" };
}

/**
 * Resolve the admin listener key from `.env` `ADMIN_KEY_FILE`, reading the
 * file at call time (mode 0600/0400 enforced by readSecret).
 */
export function resolveAdminKey(envPath: string): ResolvedKey {
  const fileRaw = getEnvValue(envPath, "ADMIN_KEY_FILE");
  if (fileRaw === undefined || fileRaw.trim() === "") {
    return {
      ok: false,
      error: "unset",
      reason:
        "ADMIN_KEY_FILE is not set in .env. Run setup to generate the admin key file (secrets/admin_key).",
    };
  }
  return readEnvKeyFile(envPath, fileRaw, "ADMIN_KEY_FILE");
}

/** Resolved admin listener client target. */
export interface AdminEndpoint {
  readonly baseUrl: string;
  /** CA PEM content from CCPP_TLS_CA_FILE (for Bun fetch `tls: { ca }`). */
  readonly ca?: string;
  /** Resolved CA file path (diagnostics). */
  readonly caFile?: string;
}

export type AdminEndpointResult =
  | ({ readonly ok: true } & AdminEndpoint)
  | { readonly ok: false; readonly reason: string };

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

function loadCaFile(
  envPath: string,
): { ok: true; ca: string; caFile: string } | { ok: false; reason: string } | undefined {
  const raw = getEnvValue(envPath, "CCPP_TLS_CA_FILE");
  if (raw === undefined || raw.trim() === "") return undefined;
  const caFile = envFilePath(envPath, raw);
  try {
    return { ok: true, ca: readFileSync(caFile, "utf8"), caFile };
  } catch {
    return { ok: false, reason: "CCPP_TLS_CA_FILE is not readable." };
  }
}

/**
 * Resolve the admin listener client base URL + TLS CA:
 *   - `CCPP_ADMIN_URL` override (http:// only allowed on loopback; https://
 *     otherwise), else
 *   - `https://127.0.0.1:<ADMIN_PORT>` when a CA bundle is configured,
 *     `http://127.0.0.1:<ADMIN_PORT>` otherwise (ADMIN_PORT default 8788).
 */
export interface AdminEndpointOptions {
  /** True when the server config has TLS configured (selects https://). */
  readonly tls?: boolean;
}

export function resolveAdminEndpoint(
  envPath: string,
  opts: AdminEndpointOptions = {},
): AdminEndpointResult {
  const ca = loadCaFile(envPath);
  if (ca !== undefined && !ca.ok) return ca;
  const tls = ca !== undefined || opts.tls === true;
  const withCa = (baseUrl: string): AdminEndpointResult =>
    ca !== undefined ? { ok: true, baseUrl, ca: ca.ca, caFile: ca.caFile } : { ok: true, baseUrl };

  const override = getEnvValue(envPath, "CCPP_ADMIN_URL")?.trim();
  if (override !== undefined && override !== "") {
    let parsed: URL;
    try {
      parsed = new URL(override);
    } catch {
      return {
        ok: false,
        reason: `Invalid CCPP_ADMIN_URL: ${JSON.stringify(override)}. Expected an http(s) URL.`,
      };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        reason: `Invalid CCPP_ADMIN_URL: ${JSON.stringify(override)}. Expected an http(s) URL.`,
      };
    }
    if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
      return {
        ok: false,
        reason:
          "CCPP_ADMIN_URL uses http:// for a non-loopback host; use https:// (admin TLS is required off-loopback).",
      };
    }
    return withCa(override.replace(/\/+$/, ""));
  }

  const rawPort = getEnvValue(envPath, "ADMIN_PORT")?.trim();
  let port = DEFAULT_ADMIN_PORT;
  if (rawPort !== undefined && rawPort !== "") {
    const n = Number(rawPort);
    if (!Number.isInteger(n) || n <= 0 || n >= 65536) {
      return {
        ok: false,
        reason: `Invalid ADMIN_PORT value ${JSON.stringify(rawPort)}: must be an integer in (1, 65535).`,
      };
    }
    port = n;
  }
  return withCa(`${tls ? "https" : "http"}://127.0.0.1:${port}`);
}
