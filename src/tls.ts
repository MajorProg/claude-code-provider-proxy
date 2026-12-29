/**
 * Native TLS material loading (swarm requirements §1.5, R25).
 *
 * TLS is configured by file path on `server.tls` / `admin.tls`; the paths are
 * decoded during config validation (they may be `${ENV}` path references) and
 * the files are read once at startup here. The certificate is public material
 * (any mode); the private key must be owner-only (0400/0600) and is read with
 * the same rule as secret files (`readSecret` from src/secrets.ts). Failures
 * throw an actionable `ConfigError` naming the field and reason.
 */
import { readFileSync } from "node:fs";
import { ConfigError } from "./errors.ts";
import { readSecret } from "./secrets.ts";

/** TLS certificate + private-key file paths (decoded at config validation). */
export interface TlsConfig {
  readonly certFile: string;
  readonly keyFile: string;
}

/** PEM material ready for `Bun.serve({ tls })`. */
export interface TlsMaterial {
  readonly cert: string;
  readonly key: string;
}

/** Whether an fs error means the path is absent (vs. present-but-unreadable). */
function isMissingFileError(err: unknown): boolean {
  const code =
    err instanceof Error && "code" in err ? String((err as { code?: unknown }).code) : "";
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Read the public certificate file (no mode restriction). */
function readCertFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    throw new ConfigError(
      isMissingFileError(err)
        ? `TLS certificate file (certFile) not found: ${path}`
        : `TLS certificate file (certFile) is not readable: ${path}`,
    );
  }
}

/** Read the private key file under the owner-only secrets rule. */
function readKeyFile(path: string): string {
  const result = readSecret({ kind: "file", path });
  if (result.value !== null) return result.value;
  switch (result.error) {
    case "missing-file":
      throw new ConfigError(`TLS private key file (keyFile) not found: ${path}`);
    case "bad-mode":
      throw new ConfigError(
        `TLS private key file (keyFile) permissions are too open; expected owner-only 0400/0600: ${path}`,
      );
    default:
      throw new ConfigError(`TLS private key file (keyFile) is not readable: ${path}`);
  }
}

/**
 * Read the configured certificate and private key at startup. Throws a
 * `ConfigError` with an actionable message when either file is missing,
 * unreadable, or the key has group/other permission bits.
 */
export function loadTlsMaterial(cfg: TlsConfig): TlsMaterial {
  return {
    cert: readCertFile(cfg.certFile),
    key: readKeyFile(cfg.keyFile),
  };
}
