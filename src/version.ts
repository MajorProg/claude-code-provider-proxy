/**
 * Build/version identity (R26): the package version and the commit SHA the
 * proxy was built from. `VERSION` comes from package.json; `commitSha()`
 * prefers the `CCPP_COMMIT` env (baked at Docker build time) and otherwise
 * resolves `git rev-parse --short HEAD` once per process, degrading to
 * `"unknown"` in containers without build args or git.
 */
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;

export type VersionEnv = Record<string, string | undefined>;

let cachedCommit: string | undefined;

/**
 * Resolve the short git commit SHA for `cwd`, or `"unknown"` when git is
 * unavailable or the directory is not a git checkout. Uncached — `commitSha`
 * memoizes the result for the process lifetime.
 */
export function gitCommitSha(cwd: string = process.cwd()): string {
  try {
    const result = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
    });
    const sha = result.exitCode === 0 ? result.stdout.toString().trim() : "";
    return sha || "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * The commit SHA this proxy runs from: an explicit `CCPP_COMMIT` env override
 * wins, else the cached git short SHA, else `"unknown"`.
 */
export function commitSha(env: VersionEnv = process.env): string {
  const override = env.CCPP_COMMIT?.trim();
  if (override) return override;
  cachedCommit ??= gitCommitSha();
  return cachedCommit;
}
