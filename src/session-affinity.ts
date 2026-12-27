/**
 * Session-sticky candidate affinity + deterministic experiment arms for
 * virtual tiers (docs/VIRTUAL_MODELS.md).
 *
 * Why sticky matters: a mid-session provider/model switch loses the upstream
 * prompt-cache prefix (the new provider/model must re-ingest the whole
 * conversation), so a session is best served by ONE candidate for its whole
 * life — the candidate that last served it successfully. The affinity store
 * remembers that candidate per (sessionId, tier) and the failover engine
 * orders its attempts first (see src/failover.ts). Stickiness never shrinks
 * the attempt set: it only reorders, so cooldowns and failover still apply
 * in full.
 *
 * Experiment arms: `config.experiments` assigns per-tier candidate weights.
 * A session's arm is chosen by a stable hash of (tier, sessionId), so the
 * same session always lands on the same arm while different sessions split
 * across candidates proportionally to the weights. The arm is ordered first;
 * failover still spans every candidate behind it.
 *
 * Both mechanisms are inert without a session id (the
 * `x-claude-code-session-id` header): no header → configured order, exactly
 * as before.
 */

/** Default cap on remembered (sessionId, tier) pins (LRU-evicted beyond this). */
export const SESSION_AFFINITY_MAX_ENTRIES = 1000;
/** Default pin lifetime measured from the last successful serve (60 minutes). */
export const SESSION_AFFINITY_TTL_MS = 60 * 60 * 1000;

/** Injectable options for {@link SessionAffinityStore} (tests pin the clock). */
export interface SessionAffinityStoreOptions {
  /** Max remembered pins before LRU eviction. Defaults to 1000. */
  readonly maxEntries?: number;
  /** Pin TTL in ms, refreshed on every successful serve. Defaults to 60 min. */
  readonly ttlMs?: number;
  /** Clock in epoch ms (injectable for deterministic tests). */
  readonly now?: () => number;
}

interface AffinityEntry {
  readonly candidate: string;
  readonly expiresAtMs: number;
}

/**
 * Bounded LRU + TTL map from (sessionId, tier) → last successfully served
 * canonical candidate id. `get` refreshes LRU recency (but not the TTL);
 * `record` (called on success only) refreshes both. Expired entries are
 * dropped lazily on read. In-memory only — a restart simply re-learns pins.
 */
export class SessionAffinityStore {
  private readonly entries = new Map<string, AffinityEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly nowFn: () => number;

  constructor(opts: SessionAffinityStoreOptions = {}) {
    this.maxEntries =
      opts.maxEntries !== undefined && Number.isInteger(opts.maxEntries) && opts.maxEntries > 0
        ? opts.maxEntries
        : SESSION_AFFINITY_MAX_ENTRIES;
    this.ttlMs =
      opts.ttlMs !== undefined && Number.isInteger(opts.ttlMs) && opts.ttlMs > 0
        ? opts.ttlMs
        : SESSION_AFFINITY_TTL_MS;
    this.nowFn = opts.now ?? Date.now;
  }

  private key(sessionId: string, tier: string): string {
    // NUL separator cannot collide with the printable session ids / tier names.
    return `${sessionId}\0${tier}`;
  }

  /** The pinned candidate for (sessionId, tier), or undefined when absent/expired. */
  get(sessionId: string, tier: string): string | undefined {
    const k = this.key(sessionId, tier);
    const entry = this.entries.get(k);
    if (entry === undefined) return undefined;
    if (entry.expiresAtMs <= this.nowFn()) {
      this.entries.delete(k);
      return undefined;
    }
    // LRU recency refresh (TTL is anchored at the last successful serve).
    this.entries.delete(k);
    this.entries.set(k, entry);
    return entry.candidate;
  }

  /** Pin (sessionId, tier) → candidate. Called on a successful serve only. */
  record(sessionId: string, tier: string, candidate: string): void {
    const k = this.key(sessionId, tier);
    this.entries.delete(k);
    this.entries.set(k, { candidate, expiresAtMs: this.nowFn() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Number of remembered pins (including not-yet-read expired ones). */
  get size(): number {
    return this.entries.size;
  }

  /** Drop every pin (used in tests to reset state between cases). */
  clear(): void {
    this.entries.clear();
  }
}

/**
 * FNV-1a 32-bit hash over the UTF-8 bytes of `input`. Stable across processes
 * and restarts (no seed randomization), which is what makes experiment arms
 * deterministic per session.
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(input)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Deterministically select a tier's experiment arm for a session: hash
 * (tier, sessionId) into a uniform bucket over the total positive weight of
 * the tier's candidates (walked in config order), and return the candidate
 * whose weight span contains the bucket. Zero/absent weights never win;
 * returns undefined when no candidate carries a positive weight.
 */
export function selectExperimentArm(
  tier: string,
  sessionId: string,
  candidates: readonly string[],
  weights: Readonly<Record<string, number>>,
): string | undefined {
  let total = 0;
  for (const candidate of candidates) {
    const w = weights[candidate];
    if (w !== undefined && Number.isInteger(w) && w > 0) total += w;
  }
  if (total <= 0) return undefined;
  let bucket = fnv1a32(`${tier}\0${sessionId}`) % total;
  for (const candidate of candidates) {
    const w = weights[candidate];
    if (w === undefined || !Number.isInteger(w) || w <= 0) continue;
    if (bucket < w) return candidate;
    bucket -= w;
  }
  return undefined; // unreachable (bucket < total), for the type checker
}
