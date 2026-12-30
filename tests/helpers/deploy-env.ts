/**
 * Hermetic environment for loading the secret-free production declaration
 * (`deploy/config.jsonc`): every `${VAR}` reference in the declaration gets a
 * temporary 0600 dummy file and an env value pointing at it. `*_FILE` refs are
 * also injected into `process.env` so call-time secret reads (routing,
 * inbound auth) resolve; `*_PATH` refs are plain path interpolation resolved
 * at load time. Cleanup restores `process.env` and removes the temp dir.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface DeployEnvFixture {
  readonly dir: string;
  readonly env: Record<string, string>;
  cleanup(): void;
}

/** Unique `${VAR}` names referenced by a config text, in first-seen order. */
export function deployEnvRefs(configText: string): string[] {
  const names: string[] = [];
  for (const match of configText.matchAll(/\$\{([A-Z0-9_]+)\}/g)) {
    const name = match[1];
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}

export function createDeployEnv(configText: string): DeployEnvFixture {
  const dir = mkdtempSync(join(tmpdir(), "ccpp-deploy-"));
  const env: Record<string, string> = {};
  const previous = new Map<string, string | undefined>();
  for (const name of deployEnvRefs(configText)) {
    const filePath = join(dir, name.toLowerCase());
    writeFileSync(filePath, `dummy-${name.toLowerCase()}\n`, { mode: 0o600 });
    chmodSync(filePath, 0o600);
    env[name] = filePath;
    if (name.endsWith("_FILE")) {
      previous.set(name, process.env[name]);
      process.env[name] = filePath;
    }
  }
  return {
    dir,
    env,
    cleanup() {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** File-backed secret content as readSecret sees it (trailing CR/LF stripped). */
export function secretFileValue(path: string): string {
  return readFileSync(path, "utf8").replace(/[\r\n]+$/, "");
}
