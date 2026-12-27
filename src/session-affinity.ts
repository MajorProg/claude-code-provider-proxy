import { createHmac, randomBytes } from "node:crypto";
import type { TurnOptimizerArm } from "./logging/log-types.ts";

/**
 * Session-sticky candidate affinity + deterministic experiment arms for
 * virtual tiers (docs/VIRTUAL_MODELS.md) and for the token optimizer.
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
 * A session's arm is chosen by a keyed HMAC-SHA256 of (tier, sessionId), so
 * the same session always lands on the same arm within the process while
 * different sessions split across candidates proportionally to the weights
 * and a client-chosen session id cannot deliberately pick (or reverse-map) an
 * arm without knowing the secret. The arm is ordered first; failover still
 * spans every candidate behind it.
 *
 * Token-optimizer A/B arm: `tokenOptimization.experimentActiveWeight` /
 * `experimentControlWeight` reuse the SAME keyed bucket over the scope string
 * `"token-optimizer"` ({@link selectOptimizerArm}) — a different hash input
 * from any tier name, the same salt and the same guarantees. `active` runs
 * the optimizer; `control` forwards the original body and only records.
 *
 * Keying: the HMAC key is a per-process random salt unless the operator sets
 * `CCPP_EXPERIMENT_ARM_SALT` (a high-entropy value shared by every proxy
 * instance). Without that env var the arm assignment is deterministic per
 * process only — a restart may re-shuffle arms, which is fine for the
 * in-memory sticky store; deployments with several proxy instances behind a
 * load balancer should set the shared env var so the same session gets the
 * same arm on every instance.
 *
 * Both mechanisms are inert without a session id (the
 * `x-claude-code-session-id` header): no header → configured order / the
 * active optimizer arm, exactly as before.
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

/** Environment variable for an optional shared experiment-arm HMAC key. */
const EXPERIMENT_ARM_SALT_ENV = "CCPP_EXPERIMENT_ARM_SALT";

/**
 * Process-wide HMAC key for experiment-arm bucketing: the operator-provided
 * `CCPP_EXPERIMENT_ARM_SALT` when set, else 32 random bytes minted at boot.
 */
const PROCESS_EXPERIMENT_ARM_SALT: string =
  (process.env[EXPERIMENT_ARM_SALT_ENV] ?? "").trim() || randomBytes(32).toString("hex");

/**
 * Keyed 32-bit bucket for (tier, sessionId): the first 4 bytes of
 * HMAC-SHA256(salt, `${tier}\0${sessionId}`) interpreted big-endian. A keyed
 * HMAC makes the bucket unpredictable to clients without the salt while
 * remaining deterministic for a given salt. `salt` defaults to the
 * process-wide key and is injectable for deterministic tests.
 */
export function experimentArmBucket(
  tier: string,
  sessionId: string,
  salt: string = PROCESS_EXPERIMENT_ARM_SALT,
): number {
  const digest = createHmac("sha256", salt).update(`${tier}\0${sessionId}`).digest();
  return digest.readUInt32BE(0);
}

/**
 * Deterministically select a tier's experiment arm for a session: hash
 * (tier, sessionId) with a keyed HMAC into a uniform bucket over the total
 * positive weight of the tier's candidates (walked in config order), and
 * return the candidate whose weight span contains the bucket. Zero/absent
 * weights never win; returns undefined when no candidate carries a positive
 * weight.
 */
export function selectExperimentArm(
  tier: string,
  sessionId: string,
  candidates: readonly string[],
  weights: Readonly<Record<string, number>>,
  salt: string = PROCESS_EXPERIMENT_ARM_SALT,
): string | undefined {
  let total = 0;
  for (const candidate of candidates) {
    const w = weights[candidate];
    if (w !== undefined && Number.isInteger(w) && w > 0) total += w;
  }
  if (total <= 0) return undefined;
  let remaining = experimentArmBucket(tier, sessionId, salt) % total;
  let chosen: string | undefined;
  for (const candidate of candidates) {
    const w = weights[candidate];
    if (w === undefined || !Number.isInteger(w) || w <= 0) continue;
    if (remaining < w) {
      chosen = candidate;
      break;
    }
    remaining -= w;
  }
  return chosen;
}

/**
 * Hash scope for the token-optimizer A/B arm. Fed to the keyed bucket in place
 * of a tier name (`"token-optimizer\0sessionId"`), so an optimizer arm can
 * never share a bucket input with a virtual-tier experiment — the two hash
 * different strings under the same salt.
 */
export const OPTIMIZER_ARM_SCOPE = "token-optimizer";

/** The two arm names, in weight-walk order (active first, control second). */
const OPTIMIZER_ARMS: readonly string[] = ["active", "control"];

/**
 * Deterministically pick the token-optimizer arm for a session from the
 * configured `experimentActiveWeight` / `experimentControlWeight`
 * (non-negative integers; absent = 0): the same keyed HMAC bucket as the
 * tier experiments, taken modulo the two weights. `"active"` whenever no
 * control can be drawn — no session id (the chat page, header-less clients),
 * no experiment (both weights 0/absent), or a zero control weight;
 * `"control"` only in proportion to its weight. Stable for a given salt
 * (per-process unless `CCPP_EXPERIMENT_ARM_SALT` is set) and unpredictable to
 * the client, exactly like the tier arms.
 */
export function selectOptimizerArm(
  sessionId: string | undefined,
  activeWeight: number,
  controlWeight: number,
  salt: string = PROCESS_EXPERIMENT_ARM_SALT,
): TurnOptimizerArm {
  if (sessionId === undefined || sessionId === "") return "active";
  const chosen = selectExperimentArm(
    OPTIMIZER_ARM_SCOPE,
    sessionId,
    OPTIMIZER_ARMS,
    { active: activeWeight, control: controlWeight },
    salt,
  );
  return chosen === "control" ? "control" : "active";
}
