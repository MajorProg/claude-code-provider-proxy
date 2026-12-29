/**
 * Secret references resolved at call time (swarm requirements §1.1).
 *
 * A secret is one of:
 * - `literal` — the value itself (plain config string),
 * - `env` — the legacy `${VAR}` form: the value is read from an env var,
 * - `file` — the `${NAME_FILE}` form: the env var holds a file PATH, and the
 *   secret is the file's content, read synchronously on EVERY call (no
 *   caching, so a rotated file is picked up without a restart).
 *
 * File reads are refused unless the file is owner-only
 * (`(mode & 0o077) === 0`, i.e. 0400/0600-style permissions); trailing CR/LF
 * is stripped from the content. Config interpolation represents a
 * `${NAME_FILE}` marker in a secret position as the sentinel token
 * `FILE_REF_SENTINEL + NAME_FILE + "\u0000"`; `parseSecretInput` turns that
 * exact token back into a file ref and rejects embedded markers.
 *
 * NEVER log secret values or file paths: failure warnings name only the env
 * var and the error kind.
 */
import { readFileSync, statSync } from "node:fs";
import { logger } from "./logging/logger.ts";

/**
 * A resolved secret reference. File refs come in two forms:
 * - `{kind:"file", envVar}` from a `${NAME_FILE}` marker: the env var holds
 *   the file path (persisted/serialized as `${NAME_FILE}`), and
 * - `{kind:"file", path}` from a `keyFile`/`credentialFile` field (a literal
 *   path or an interpolated `${PATH_VAR}` resolved at load): the path is read
 *   directly at call time.
 */
export type SecretRef =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "env"; readonly envVar: string }
  | { readonly kind: "file"; readonly envVar: string }
  | { readonly kind: "file"; readonly path: string };

/** A secret as accepted at call sites: a plain string or a structured ref. */
export type SecretInput = string | SecretRef;

/** Why a secret could not be read. */
export type SecretReadError = "missing-env" | "missing-file" | "bad-mode" | "read-error";

/** Outcome of `readSecret`: a value, or null plus the failure kind. */
export type SecretReadResult = { readonly value: string | null; readonly error?: SecretReadError };

/**
 * Marker prefix used by config interpolation for `${NAME_FILE}` in a secret
 * position: the full token is `FILE_REF_SENTINEL + NAME_FILE + "\u0000"`.
 */
export const FILE_REF_SENTINEL = "\u0000ccpp-file:";

/** Shipped `.env.example` inbound-key placeholder; never a real secret. */
const INBOUND_KEY_PLACEHOLDER = "change-me-to-a-strong-random-string";

/** Placeholder marker used by `.env.example`-style files. */
const PLACEHOLDER_MARKER = "REPLACE_ME";

/** (secret identity, error) pairs already warned about by `resolveSecret`. */
const warnedKeys = new Set<string>();

/**
 * Parse a raw (interpolated) secret string into a ref: the exact file-ref
 * sentinel token becomes a file ref, anything else is a literal. Embedded or
 * malformed sentinel markers are rejected — a secret position may hold
 * exactly one whole marker or plain text, never a mixture.
 */
export function parseSecretInput(raw: string): SecretRef {
  const index = raw.indexOf(FILE_REF_SENTINEL);
  if (index === -1) return { kind: "literal", value: raw };
  if (index !== 0 || !raw.endsWith("\u0000")) {
    throw new Error("embedded secret file marker in secret value");
  }
  const envVar = raw.slice(FILE_REF_SENTINEL.length, -1);
  if (envVar.length === 0 || envVar.includes("\u0000")) {
    throw new Error("embedded secret file marker in secret value");
  }
  return { kind: "file", envVar };
}

/** Normalize a `SecretInput` (plain string or ref) to a structured ref. */
function toRef(ref: SecretInput): SecretRef {
  return typeof ref === "string" ? parseSecretInput(ref) : ref;
}

/** Classify a filesystem failure: not-there vs. present-but-unreadable. */
function fsErrorKind(err: unknown): "missing-file" | "read-error" {
  const code =
    err instanceof Error && "code" in err ? String((err as { code?: unknown }).code) : "";
  return code === "ENOENT" || code === "ENOTDIR" ? "missing-file" : "read-error";
}

/**
 * Read a secret at call time. Literal refs return their value; env refs read
 * `env[envVar]`; file refs take the path from `resolved.path` (keyFile /
 * credentialFile) or `env[envVar]` (${NAME_FILE}), require owner-only
 * permissions, and read the file fresh (trailing CR/LF stripped). A missing
 * or empty env var is `missing-env`; a nonexistent path is `missing-file`.
 */
export function readSecret(
  ref: SecretInput,
  env?: Record<string, string | undefined>,
): SecretReadResult {
  const source = env ?? process.env;
  const resolved = toRef(ref);
  if (resolved.kind === "literal") return { value: resolved.value };
  if (resolved.kind === "env") {
    const envValue = source[resolved.envVar];
    if (envValue === undefined || envValue === "") {
      return { value: null, error: "missing-env" };
    }
    return { value: envValue };
  }
  let filePath: string;
  if ("path" in resolved) {
    filePath = resolved.path;
  } else {
    const envValue = source[resolved.envVar];
    if (envValue === undefined || envValue === "") {
      return { value: null, error: "missing-env" };
    }
    filePath = envValue;
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(filePath);
  } catch (err) {
    return { value: null, error: fsErrorKind(err) };
  }
  if ((stat.mode & 0o077) !== 0) return { value: null, error: "bad-mode" };
  try {
    return { value: readFileSync(filePath, "utf8").replace(/[\r\n]+$/, "") };
  } catch (err) {
    return { value: null, error: fsErrorKind(err) };
  }
}

/**
 * The `${VAR}` / `${VAR_FILE}` reference text for serialization, or undefined
 * for literals and literal-path file refs (serialized as plain path fields).
 */
export function secretEnvRef(ref: SecretInput): string | undefined {
  const resolved = toRef(ref);
  if (resolved.kind === "literal" || "path" in resolved) return undefined;
  return `\${${resolved.envVar}}`;
}

/** Whether a resolved secret value is empty or a known placeholder. */
function isPlaceholderValue(value: string): boolean {
  return value.includes(PLACEHOLDER_MARKER) || value === INBOUND_KEY_PLACEHOLDER;
}

/**
 * Whether the secret resolves (at call time) to a usable value: non-empty and
 * not a placeholder. Read failures count as not set (missing-info degradation).
 */
export function isSecretSet(ref: SecretInput, env?: Record<string, string | undefined>): boolean {
  const { value } = readSecret(ref, env);
  return value !== null && value !== "" && !isPlaceholderValue(value);
}

/**
 * Resolve a secret to its plain value, or `""` on any read failure. Failures
 * log a `secret_read_failed` warning at most once per (envVar, error) pair
 * per process — enough to diagnose a broken secret without log spam from the
 * per-request call sites. The warning names only the env var and error kind.
 */
export function resolveSecret(ref: SecretInput, env?: Record<string, string | undefined>): string {
  const resolved = toRef(ref);
  const result = readSecret(resolved, env);
  if (result.value !== null) return result.value;
  if (result.error !== undefined && resolved.kind !== "literal") {
    const envVar = "envVar" in resolved ? resolved.envVar : undefined;
    // The dedup identity may include the literal path, but the logged fields
    // NEVER do — a path can itself be sensitive.
    const identity = "path" in resolved ? resolved.path : resolved.envVar;
    const key = `${identity}\u0000${result.error}`;
    if (!warnedKeys.has(key)) {
      warnedKeys.add(key);
      logger.warn("secret_read_failed", {
        ...(envVar !== undefined ? { envVar } : {}),
        error: result.error,
        kind: resolved.kind,
      });
    }
  }
  return "";
}
