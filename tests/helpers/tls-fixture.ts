/**
 * Ephemeral self-signed TLS fixture for tests (swarm requirements §1.5).
 *
 * Generates a fresh cert/key pair per call into its own temp directory using
 * the system `openssl` (present on CI ubuntu and local macOS), with the
 * private key chmod'd 0600 (owner-only). No private-key material is ever
 * committed to the repository.
 */
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TlsFixture {
  /** Temp directory holding the generated pair. */
  readonly dir: string;
  /** Path to the PEM certificate (self-signed, CN=localhost). */
  readonly certFile: string;
  /** Path to the PEM private key (mode 0600). */
  readonly keyFile: string;
  /** Remove the temp directory (idempotent). */
  readonly cleanup: () => void;
}

/** Generate an ephemeral self-signed cert/key pair into a fresh temp dir. */
export function createTlsFixture(): TlsFixture {
  const dir = mkdtempSync(join(tmpdir(), "ccpp-tls-"));
  const certFile = join(dir, "cert.pem");
  const keyFile = join(dir, "key.pem");
  const result = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`openssl cert generation failed: ${result.stderr.toString()}`);
  }
  chmodSync(keyFile, 0o600);
  return {
    dir,
    certFile,
    keyFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
