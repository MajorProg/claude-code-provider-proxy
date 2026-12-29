/**
 * Canonical-id blocklist (R2): glob patterns matched against full canonical
 * model ids (`<provider>.<backend>.<profilePrefix>.<nativeModelId>`).
 *
 * Supported wildcards: `*` matches any sequence (including empty), `?` matches
 * exactly one character. Matching is anchored to the full string and
 * case-sensitive; every other character is literal. Patterns are capped at
 * {@link MAX_BLOCKLIST_PATTERN_LENGTH} characters and must be non-empty strings
 * (invalid input throws ConfigError so config validation fails fast with a
 * `config.blockedModels[...]` message).
 */
import { ConfigError } from "../errors.ts";

/** Maximum length of a single blockedModels glob pattern (characters). */
export const MAX_BLOCKLIST_PATTERN_LENGTH = 256;

/** Matcher compiled from a glob list: true when the canonical id is blocked. */
export type ModelBlocklistMatcher = (canonicalId: string) => boolean;

/**
 * Compiled-matcher cache keyed by the frozen glob array identity. Validation
 * freezes `config.blockedModels`, so each config's array compiles once and is
 * reused for every routing/listing check; a mutable (unfrozen) array is never
 * cached, since its contents could change after compilation.
 */
const blocklistCache = new WeakMap<readonly string[], ModelBlocklistMatcher>();

/** Escape a literal character for use inside a RegExp source string. */
function escapeRegExpChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** Compile one glob pattern into an anchored full-string RegExp. */
function compileGlob(glob: string, index: number): RegExp {
  if (typeof glob !== "string" || glob.length === 0) {
    throw new ConfigError(`config.blockedModels[${index}] must be a non-empty string`);
  }
  if (glob.length > MAX_BLOCKLIST_PATTERN_LENGTH) {
    throw new ConfigError(
      `config.blockedModels[${index}] must be at most ${MAX_BLOCKLIST_PATTERN_LENGTH} characters`,
    );
  }
  let source = "";
  for (const ch of glob) {
    if (ch === "*") source += "[\\s\\S]*";
    else if (ch === "?") source += "[\\s\\S]";
    else source += escapeRegExpChar(ch);
  }
  // `^` anchors the start (no multiline flag); `(?![\s\S])` asserts true
  // end-of-input (JS `$` would also match before a trailing newline).
  return new RegExp(`^(?:${source})(?![\\s\\S])`);
}

/**
 * Compile `globs` into a reusable matcher `(canonicalId) => boolean`. A frozen
 * array is cached by identity; an unfrozen array compiles fresh every call.
 */
export function compileModelBlocklist(globs: readonly string[]): ModelBlocklistMatcher {
  const cacheable = Object.isFrozen(globs);
  if (cacheable) {
    const cached = blocklistCache.get(globs);
    if (cached !== undefined) return cached;
  }
  const regexes = globs.map((glob, index) => compileGlob(glob, index));
  const matcher: ModelBlocklistMatcher =
    regexes.length === 0
      ? () => false
      : (canonicalId) => regexes.some((re) => re.test(canonicalId));
  if (cacheable) blocklistCache.set(globs, matcher);
  return matcher;
}

/**
 * True when `canonicalId` is blocked by `globs`. Undefined or empty globs
 * block nothing.
 */
export function isBlockedCanonicalId(
  canonicalId: string,
  globs: readonly string[] | undefined,
): boolean {
  if (globs === undefined || globs.length === 0) return false;
  return compileModelBlocklist(globs)(canonicalId);
}
