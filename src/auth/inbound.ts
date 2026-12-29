/**
 * Inbound authentication (DESIGN §8.1) — "auth on our side".
 *
 * Claude Code presents the proxy's key via ANTHROPIC_AUTH_TOKEN, which arrives
 * as `Authorization: Bearer <key>` and/or `x-api-key: <key>`. We validate it
 * against the configured inbound key(s) and reject mismatches with 401.
 *
 * This key is unrelated to any provider credential; it only gates access to
 * the proxy. The real provider credential is injected outbound (DESIGN §8.2).
 *
 * NOTE (documented in README): client-side, ANTHROPIC_API_KEY MUST be empty or
 * Claude Code prefers it over ANTHROPIC_AUTH_TOKEN and bypasses the gateway.
 */
import type { AdminKeyEntry, InboundKeyEntry, ProxyConfig } from "../config.ts";
import { UnauthorizedError } from "../errors.ts";
import { logger } from "../logging/logger.ts";
import { resolveSecret, type SecretRef } from "../secrets.ts";

/** Reused across all comparisons — a fresh TextEncoder per call is wasteful. */
const utf8Encoder = new TextEncoder();

/**
 * Placeholder shipped in `.env.example` (and the generated config template).
 * It is documented as "not yet set" and must never be accepted as a real
 * inbound credential. Exported as the single shared definition so the CLI
 * (auth-token generation / config-claude) and config validation agree.
 */
export const INBOUND_KEY_PLACEHOLDER = "change-me-to-a-strong-random-string";

/** True when `value` is exactly the shipped placeholder (ignoring outer whitespace). */
export function isPlaceholderInboundKey(value: string | undefined): boolean {
  return value !== undefined && value.trim() === INBOUND_KEY_PLACEHOLDER;
}

/**
 * Reserved prefix for process-minted inbound keys (`PROXY_INBOUND_KEY` unset).
 * Distinct from the `ccpp_` prefix used by the CLI's `generateAuthToken`, so
 * prefix-based handling is unambiguous. Validation treats any entry carrying
 * this prefix as a runtime artifact — stripped and re-minted, never operator
 * input — and serialization rewrites it to the bare `${PROXY_INBOUND_KEY}` ref
 * so an ephemeral key is never persisted. Defined here (single source) so both
 * config validation and request-time auth can reject stale ephemeral values.
 */
export const EPHEMERAL_INBOUND_KEY_PREFIX = "ccpp-ephemeral-";

/** True when `key` is a process-minted ephemeral inbound key. */
export function isEphemeralInboundKey(key: string): boolean {
  return key.startsWith(EPHEMERAL_INBOUND_KEY_PREFIX);
}

/** Mint a fresh random inbound key: `ccpp-ephemeral-<32 hex>` (16 random bytes). */
export function generateEphemeralInboundKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${EPHEMERAL_INBOUND_KEY_PREFIX}${hex}`;
}

/** Minimal structural view of headers we depend on (decouples from DOM/undici/Bun Headers types). */
export interface HeaderReader {
  get(name: string): string | null;
}

/** Extract the presented credential from request headers, if any. */
export function extractInboundCredential(headers: HeaderReader): string | null {
  const auth = headers.get("authorization");
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  const apiKey = headers.get("x-api-key");
  if (apiKey && apiKey.trim().length > 0) return apiKey.trim();
  return null;
}

/**
 * Constant-time string comparison to avoid leaking key length/content via
 * timing. Compares full length regardless of early mismatch.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const aBytes = utf8Encoder.encode(a);
  const bBytes = utf8Encoder.encode(b);
  // Compare against the max length so timing does not reveal which is longer.
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i++) {
    const av = i < aBytes.length ? (aBytes[i] as number) : 0;
    const bv = i < bBytes.length ? (bBytes[i] as number) : 0;
    diff |= av ^ bv;
  }
  return diff === 0;
}

/** Shared shape of inbound/admin key entries (label + call-time secret). */
export interface KeyEntryLike {
  readonly label: string;
  readonly secret: SecretRef;
}

/**
 * Validate the request's credential against a key list, resolving each entry's
 * secret at REQUEST TIME (a rotated key file is observed without a restart). A
 * read failure resolves to "" and simply cannot match (the secret module logs a
 * rate-limited warn; auth fails closed with 401).
 *
 * Every entry is compared constant-time with no early return (the match/no-match
 * decision is not timing-observable) and the matched entry is returned so
 * callers can use its label/limits/defaultEffort.
 *
 * @throws UnauthorizedError when no credential is presented or none match.
 */
function authenticateEntries<T extends KeyEntryLike>(
  headers: HeaderReader,
  allowedKeys: readonly T[],
  allowLiteralEphemeral: boolean,
): T {
  const presented = extractInboundCredential(headers);
  if (presented === null) {
    logger.warn("auth failure", { reason: "missing_credential" });
    throw new UnauthorizedError("Missing credential (expected Authorization: Bearer or x-api-key)");
  }
  // Resolve every secret and compare every key (no early return) so neither a
  // match nor a read failure short-circuits in a timing-observable way.
  let matched: T | undefined;
  for (const key of allowedKeys) {
    const resolved = resolveSecret(key.secret);
    // Fail closed for unusable resolved values: empty/read-failure, the shipped
    // placeholder, and stale process-minted ephemeral keys NEVER authenticate —
    // even if a file rotates to such a value after load. Only the CURRENT
    // process-minted ephemeral literal entry (label "ephemeral") is accepted,
    // and only for the inference surface (admin keys never allow ephemeral).
    const allowedEphemeral =
      allowLiteralEphemeral && key.secret.kind === "literal" && key.label === "ephemeral";
    const usable =
      resolved !== "" &&
      !isPlaceholderInboundKey(resolved) &&
      (allowedEphemeral || !isEphemeralInboundKey(resolved));
    const candidate = usable ? resolved : "";
    if (constantTimeEquals(presented, candidate) && matched === undefined) matched = key;
  }
  if (matched === undefined) {
    // Security event — never log the presented credential value.
    logger.warn("auth failure", { reason: "invalid_credential" });
    throw new UnauthorizedError("Invalid credential");
  }
  return matched;
}

/**
 * Validate an INFERENCE listener credential against the configured inbound key
 * entries. Returns the matched entry (label/limits/defaultEffort).
 *
 * @throws UnauthorizedError when no credential is presented or none match.
 */
export function authenticateInbound(
  headers: HeaderReader,
  allowedKeys: readonly InboundKeyEntry[],
): InboundKeyEntry {
  return authenticateEntries(headers, allowedKeys, true);
}

/**
 * Validate an ADMIN listener credential against `config.admin.keys` ONLY
 * (inference keys never authorize management). Returns the matched
 * AdminKeyEntry. Without an `admin` block the key list is empty, so every
 * credential fails closed with 401.
 *
 * @throws UnauthorizedError when no credential is presented or none match.
 */
export function authenticateAdmin(
  req: { readonly headers: HeaderReader },
  config: ProxyConfig,
): AdminKeyEntry {
  return authenticateEntries(req.headers, config.admin?.keys ?? [], false);
}
