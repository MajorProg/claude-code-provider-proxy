/**
 * Config bootstrap: create .env and config.local.jsonc from their committed
 * examples when missing, and ensure a real (auto-generated) proxy auth token
 * exists in .env. Idempotent — safe to run on every `setup`/`up`.
 *
 * Keys are written as owner-only (0600) files under secrets/ and referenced
 * from .env by PATH variables: PROXY_INBOUND_KEY_FILE (secrets/proxy_inbound_key)
 * and ADMIN_KEY_FILE (secrets/admin_key). The legacy inline PROXY_INBOUND_KEY
 * still works (with a warning) and stays in sync when migrated/rotated.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  generateAuthToken,
  getEnvValue,
  resolveAdminKey,
  resolveInboundKey,
  setEnvValue,
} from "./env.ts";
import { die, ok, warn } from "./util.ts";

/** Repo-relative key file paths written by `setup`. */
export const INBOUND_KEY_FILE_REL = "secrets/proxy_inbound_key";
export const ADMIN_KEY_FILE_REL = "secrets/admin_key";

export interface BootstrapPaths {
  root: string;
  env: string;
  envExample: string;
  config: string;
  configExample: string;
}

/** Resolve the standard file paths relative to the project root. */
export function bootstrapPaths(root: string): BootstrapPaths {
  return {
    root,
    env: join(root, ".env"),
    envExample: join(root, ".env.example"),
    config: join(root, "config.local.jsonc"),
    configExample: join(root, "config.example.jsonc"),
  };
}

/**
 * Handle the Docker bind-mount gotcha: when `docker compose up` runs while the
 * host file is missing, the engine creates a DIRECTORY at the bind source. An
 * empty directory is auto-removed (nothing was ever in it); a non-empty one is
 * left alone and reported with remediation — its contents may be the only copy.
 */
function ensureFileNotDirectory(path: string, examplePath: string, label: string): void {
  if (!existsSync(path) || !statSync(path).isDirectory()) return;
  const entries = readdirSync(path);
  if (entries.length === 0) {
    rmSync(path, { recursive: true, force: true });
    warn(`Removed the empty directory Docker created at ${path} (missing bind-mount source).`);
  } else {
    // Array-join (not concatenation) keeps every line within Biome's width.
    const remediation = [
      `${label} exists as a NON-EMPTY directory at ${path} — typically created by`,
      "`docker compose up` when the bind-mount source file was missing. Run",
      "`docker compose down`, back up and remove the directory (or rename it),",
      `then re-run this command to recreate the file from ${examplePath}.`,
    ].join(" ");
    throw new Error(remediation);
  }
}

/**
 * Ensure .env and config.local.jsonc exist (copied from examples if missing).
 * Returns true if a fresh .env was just created (caller may want to prompt for
 * provider keys).
 */
export function ensureConfigFiles(paths: BootstrapPaths): { createdEnv: boolean } {
  ensureFileNotDirectory(paths.env, paths.envExample, ".env");
  ensureFileNotDirectory(paths.config, paths.configExample, "config.local.jsonc");
  let createdEnv = false;
  if (!existsSync(paths.env)) {
    if (!existsSync(paths.envExample)) {
      throw new Error(`.env.example not found at ${paths.envExample}`);
    }
    copyFileSync(paths.envExample, paths.env);
    createdEnv = true;
    warn(".env not found — created from .env.example.");
  }
  // .env holds PROXY_INBOUND_KEY + provider credentials. Tighten both a freshly
  // copied file (the example may be world-readable) and an existing one.
  chmodSync(paths.env, 0o600);
  if (!existsSync(paths.config)) {
    if (!existsSync(paths.configExample)) {
      throw new Error(`config.example.jsonc not found at ${paths.configExample}`);
    }
    copyFileSync(paths.configExample, paths.config);
    warn("config.local.jsonc not found — created from config.example.jsonc.");
  }
  return { createdEnv };
}

/** Write a secret file owner-only (0600), creating secrets/ (0700) as needed. */
function writeSecretFile(path: string, value: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Explicit chmod: mkdir mode is umask-dependent and never tightens an
  // existing directory (same reason the key file itself is chmod'ed).
  chmodSync(dir, 0o700);
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Die with an actionable message instead of silently rotating a bad-mode key file. */
function dieUnusableKey(varName: string, reason: string): never {
  die(
    `${varName} is configured but unusable: ${reason} Fix the file permissions (chmod 0600) or run \`bun run cli setup --rotate\` to generate a new key.`,
  );
}

/** Resolve the configured key-file target path (absolute, or relative to root). */
function keyFileTarget(
  paths: BootstrapPaths,
  envVar: string,
  defaultRel: string,
): { readonly path: string; readonly configured: boolean } {
  const raw = getEnvValue(paths.env, envVar)?.trim();
  if (raw === undefined || raw === "") {
    return { path: join(paths.root, defaultRel), configured: false };
  }
  return { path: isAbsolute(raw) ? raw : join(paths.root, raw), configured: true };
}

/**
 * Ensure a strong inference (inbound) key exists, stored in
 * secrets/proxy_inbound_key (or the configured PROXY_INBOUND_KEY_FILE path) and
 * referenced from .env by PROXY_INBOUND_KEY_FILE. Generates one when unset,
 * missing, empty, or still the shipped placeholder; migrates a legacy inline
 * PROXY_INBOUND_KEY into the file (keeping the inline value in sync when
 * present) so old configs keep working; `rotate` always replaces it (rotating
 * breaks already-configured clients). An EXISTING file that is unreadable or
 * has loose permissions is NOT silently replaced — it dies with an actionable
 * message (unless `rotate` was explicitly requested).
 *
 * Returns the effective token so the caller can propagate it to Claude Code.
 */
export function ensureAuthToken(paths: BootstrapPaths, rotate: boolean): string {
  const resolved = resolveInboundKey(paths.env);
  if (!rotate && resolved.ok) {
    if (resolved.source === "env") {
      writeSecretFile(join(paths.root, INBOUND_KEY_FILE_REL), resolved.value);
      setEnvValue(paths.env, "PROXY_INBOUND_KEY_FILE", INBOUND_KEY_FILE_REL);
      chmodSync(paths.env, 0o600);
      warn(
        "PROXY_INBOUND_KEY is legacy — wrote secrets/proxy_inbound_key and PROXY_INBOUND_KEY_FILE (inline value kept in sync).",
      );
      return resolved.value;
    }
    chmodSync(paths.env, 0o600);
    return resolved.value;
  }
  if (
    !rotate &&
    !resolved.ok &&
    (resolved.error === "bad-mode" || resolved.error === "read-error")
  ) {
    dieUnusableKey("PROXY_INBOUND_KEY_FILE", resolved.reason);
  }
  const token = generateAuthToken();
  const target = keyFileTarget(paths, "PROXY_INBOUND_KEY_FILE", INBOUND_KEY_FILE_REL);
  writeSecretFile(target.path, token);
  if (!target.configured) {
    setEnvValue(paths.env, "PROXY_INBOUND_KEY_FILE", INBOUND_KEY_FILE_REL);
  }
  // If the operator's .env (or config) still carries the legacy inline key,
  // rotate it together with the file so both stay the same credential.
  if (getEnvValue(paths.env, "PROXY_INBOUND_KEY") !== undefined) {
    setEnvValue(paths.env, "PROXY_INBOUND_KEY", token);
  }
  chmodSync(paths.env, 0o600);
  ok(
    rotate
      ? "Rotated proxy auth token (PROXY_INBOUND_KEY_FILE)."
      : "Generated proxy auth token (PROXY_INBOUND_KEY_FILE).",
  );
  return token;
}

/**
 * Ensure an admin listener key exists: generates secrets/admin_key (0600) and
 * writes ADMIN_KEY_FILE to .env when the configured key is unset/missing.
 * An existing readable key is preserved (and .env re-tightened); an existing
 * bad-mode/unreadable key file dies with an actionable message unless
 * `rotate` is set.
 */
export function ensureAdminKey(paths: BootstrapPaths, rotate = false): string {
  const resolved = resolveAdminKey(paths.env);
  if (!rotate && resolved.ok) {
    chmodSync(paths.env, 0o600);
    return resolved.value;
  }
  if (
    !rotate &&
    !resolved.ok &&
    (resolved.error === "bad-mode" || resolved.error === "read-error")
  ) {
    dieUnusableKey("ADMIN_KEY_FILE", resolved.reason);
  }
  const token = generateAuthToken();
  const target = keyFileTarget(paths, "ADMIN_KEY_FILE", ADMIN_KEY_FILE_REL);
  writeSecretFile(target.path, token);
  if (!target.configured) {
    setEnvValue(paths.env, "ADMIN_KEY_FILE", ADMIN_KEY_FILE_REL);
  }
  chmodSync(paths.env, 0o600);
  ok(rotate ? "Rotated admin key (ADMIN_KEY_FILE)." : "Generated admin key (ADMIN_KEY_FILE).");
  return token;
}
