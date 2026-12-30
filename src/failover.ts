/**
 * Pre-stream failover engine (docs/VIRTUAL_MODELS.md).
 *
 * Wraps ONE inference attempt — route a candidate, resolve a pool key, run the
 * translation-path handler — in the candidate × key attempt plan and advances
 * on eligible failures. The safety property that makes this correct is the
 * path handlers' shape: they only RETURN after the upstream responded 2xx (an
 * upstream failure throws from `assertUpstreamOk` BEFORE any Response exists),
 * so a retry never follows bytes already sent to the client. Once a handler
 * returns — streaming or not — no further attempts are made.
 *
 * Eligible failures (decided): upstream 401/403/429 (auth rejected, quota,
 * rate limit) and connection-level exhaustion (UpstreamRequestError — every
 * postJson attempt died before headers). NOT eligible: 5xx (never re-sent —
 * a re-sent long generation would double-charge), other 4xx, translation
 * errors, credential resolution. Client aborts rethrow immediately.
 *
 * Order: candidates in config order × their credential pools in config order
 * (next key before next model), always from the top — EXCEPT the two
 * session-scoped reorderings (src/session-affinity.ts), which move ONE
 * candidate to the front without ever shrinking the attempt set:
 *  - session-sticky affinity: the candidate that last served this session
 *    (per (sessionId, tier)) goes first, preserving its prompt-cache prefix;
 *  - experiment arms: a deterministic hash of (tier, sessionId) over the
 *    tier's configured candidate weights picks the first candidate.
 * Sticky wins over the experiment arm (a served session naturally sticks to
 * its arm). Both are inert without a session id. Total attempts capped at
 * config.maxFailoverAttempts.
 *
 * Cross-request cooldown: a 429 response marks the offending (provider, key
 * label) pair degraded for COOLDOWN_MS. Subsequent requests skip degraded
 * entries in buildAttempts, so they go straight to the next working key
 * without burning a live attempt on a known-rate-limited credential. A
 * provider opted into `accountScoped` whose 429 body proves an ACCOUNT-level
 * block (parsed reset stamp / Fair-Usage 1313) benches every pool key at once.
 * The cooldown expires automatically via a TTL map; no restart is needed.
 */
import { readFileSync, renameSync } from "node:fs";
import type { CredentialPoolEntry, InboundKeyEntry, ProxyConfig } from "./config.ts";
import { canCountTokens } from "./count-tokens.ts";
import {
  BadRequestError,
  PayloadTooLargeError,
  ProviderCooldownError,
  ProviderDisabledError,
  UpstreamError,
} from "./errors.ts";
import { toTransportError, UpstreamRequestError } from "./http/upstream.ts";
import { errorMessage, logger } from "./logging/logger.ts";
import { writeLogFile } from "./logging/permissions.ts";
import {
  currentRequestContext,
  servingKeyToken,
  updateRequestContext,
} from "./logging/request-context.ts";
import { type CanonicalId, formatCanonicalId } from "./model/canonical-id.ts";
import type { Catalog, RegionTokenProvider } from "./model/catalog.ts";
import { type RouteTarget, route, routeCandidates, VIRTUAL_PROVIDER } from "./router.ts";
import { type SessionAffinityStore, selectExperimentArm } from "./session-affinity.ts";

/** Statuses that advance to the next attempt (auth rejected / quota / rate limit). */
const FAILOVER_STATUSES: readonly number[] = [401, 403, 429];

/** How long (ms) a key is held out of rotation after receiving a 429. */
export const COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
/**
 * Per-key jitter on the blind cooldown (±this many ms). Without it, keys
 * benched by one burst all reinstate at the same instant and the queued
 * request herd hits a single key simultaneously — re-tripping an
 * account-scoped rate limit (live 2026-10-03 16:22:58: three marks for the
 * same key within 24 ms). Jitter spreads reinstatements. NOT applied to a
 * parsed quota-reset time (that one is exact by definition).
 */
export const COOLDOWN_JITTER_MS = 45 * 1000;
/**
 * Upper bound for a cooldown, even when the 429 body names a later reset
 * time: the front key is re-probed within an hour at the latest, so a
 * recharged account, a renewed plan, or an over-pessimistic stamp returns
 * to the front of the pool automatically — without a restart.
 */
const MAX_COOLDOWN_MS = 60 * 60 * 1000;
/** Safety margin past a parsed reset time (clock skew, second-granularity). */
const RESET_MARGIN_MS = 60 * 1000;

/**
 * Calibrated bytes-per-token ratio for a serialized inbound Messages body.
 *
 * Production measurements on this proxy's traffic (JSON scaffolding, source
 * code, base64 image payloads) land at ~1.85–2.2 bytes per token, so the
 * textbook ~4-bytes-per-token English-prose heuristic UNDERCOUNTED the prompt
 * by ~2.2x (the token-optimizer threshold fired at ~330k real tokens for a
 * nominal 150k). 2 bytes/token is the calibrated, slightly conservative ratio
 * at the upper end of the measured band's midpoint — and it is the ONE
 * documented estimate shared by the context-window guard here and the
 * token-optimizer threshold (src/paths/context-optimizer.ts), so "fits the
 * window" and "over the compaction threshold" are measured with one ruler.
 */
export const INPUT_BYTES_PER_TOKEN = 2;

/** Safety margin on the byte-based input estimate, in percent (tokenizer variance). */
export const CONTEXT_TOKEN_ESTIMATE_MARGIN_PCT = 10;

/**
 * The shared cheap input-size estimate:
 * `ceil(bytes / INPUT_BYTES_PER_TOKEN × (1 + 10%))` (= `ceil(bytes × 0.55)`),
 * evaluated in integer arithmetic so a round byte length stays exact (100
 * bytes → 55, not 56). Bytes are the raw inbound JSON body length (already
 * measured at the trust boundary). Deliberately conservative in the direction
 * that is cheap for BOTH consumers: the context-window guard skips a
 * candidate that might have fit (a reorder) instead of burning a billed
 * generation the upstream rejects as too long, and the optimizer threshold
 * fires ~10% early in real tokens (slightly more cache churn) instead of only
 * once the window is already at risk.
 *
 * Limits (documented, accepted): this counts JSON scaffolding, tool schemas
 * and base64 image payloads as if they were text, so it OVERestimates for
 * image-heavy requests and can skip a candidate that would actually have
 * fit; it also ignores the model's output reservation (many providers count
 * input + output against the window — the 10% margin only partially
 * covers that). Set rule `tokens` with headroom. The guard only ever
 * reorders/skips toward larger-window candidates — and answers a clean 413
 * when nothing fits — instead of burning a billed generation that the
 * upstream would reject as too long.
 */
export function estimateInputTokensFromBytes(byteLength: number): number {
  return Math.ceil(
    (byteLength * (100 + CONTEXT_TOKEN_ESTIMATE_MARGIN_PCT)) / (INPUT_BYTES_PER_TOKEN * 100),
  );
}

/**
 * Parse a provider quota-reset timestamp from a 429 body, as epoch ms.
 *
 * Known emitter: z.ai `"[1310][Weekly/Monthly Limit Exhausted. Your limit
 * will reset at 2026-09-13 15:29:17][…]"` — a UTC `YYYY-MM-DD HH:MM:SS`
 * stamp (their request ids are UTC and the weekly-reset arithmetic matches).
 * Returns undefined when no parseable stamp is present.
 */
export function parseQuotaResetAt(body: string): number | undefined {
  const m = /reset at (\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/i.exec(body);
  if (m === null || m[1] === undefined || m[2] === undefined) return undefined;
  const t = Date.parse(`${m[1]}T${m[2]}Z`);
  return Number.isNaN(t) ? undefined : t;
}

/** One benched (provider, key label) pair, as shown by the providers status UI. */
export interface CooldownEntry {
  readonly provider: string;
  readonly label: string;
  /** Epoch ms when the key reinstates. */
  readonly untilMs: number;
}

/**
 * Last-known quota picture for a (provider, key label) pair, as shown by the
 * providers status UI. Outlives the cooldown itself: the operational cooldown
 * is clamped to MAX_COOLDOWN_MS so the front key is re-probed hourly, but the
 * REAL provider-side quota-reset stamp (z.ai weekly limits can be days out)
 * stays visible after the key reinstates — an operator seeing "ready" must
 * still be able to tell WHY the key keeps 429ing.
 */
export interface QuotaMarkRecord {
  readonly provider: string;
  readonly label: string;
  /** Parsed quota-reset stamp (epoch ms); undefined for a blind 429 (no stamp). */
  readonly quotaResetAt?: number;
  /** When the 429 that produced this record arrived (epoch ms). */
  readonly last429At: number;
}

/**
 * Cross-request cooldown store for rate-limited credentials.
 *
 * When a (provider, key label) pair receives a 429, it is marked degraded —
 * until the quota-reset time parsed from the 429 body when one is present
 * (exact TTL), else for {@link COOLDOWN_MS} (5 min). `buildAttempts` skips
 * degraded entries so subsequent requests go straight to the next working
 * key without burning a live attempt. The store holds one live Timer per
 * entry that clears the record on expiry — timers are unref()'d so they
 * never keep the process alive on their own.
 *
 * The key is `"${provider}:${label}"` — label is an operator-visible identity
 * from {@link poolEntryIdentities} (never the credential value itself).
 */
export class CredentialCooldownStore {
  private readonly entries = new Map<
    string,
    { entry: CooldownEntry; timer: ReturnType<typeof setTimeout> }
  >();
  /**
   * Quota marks are NOT timer-cleared — they persist after the cooldown
   * expires (overwritten by the next 429) so the UI keeps showing the real
   * provider-side reset date, and (with {@link statePath}) across restarts.
   */
  private readonly quotaMarks = new Map<string, QuotaMarkRecord>();
  /**
   * Optional persistence file (labels + epoch ms only — never credentials).
   * When set, live cooldowns and quota marks survive a restart/reboot: they
   * are loaded in the constructor and rewritten (atomic tmp+rename) on every
   * mutation. Absent/unreadable/corrupt file => start fresh with a warning —
   * persistence is an observability nicety, never a boot dependency.
   */
  private statePath: string | undefined;
  /** True while the last persistence attempt failed (warn once, keep retrying). */
  private persistFailing = false;

  constructor(opts: { statePath?: string } = {}) {
    this.statePath = opts.statePath;
    if (this.statePath !== undefined) this.loadFromDisk(this.statePath);
  }

  /**
   * Repoint persistence to a new state file (e.g. when `logging.dir` changes on
   * a hot reload). In-memory cooldowns and quota marks are PRESERVED — only the
   * file they are next written to changes; the current state is persisted to the
   * new path immediately. A no-op when the path is unchanged.
   */
  setStatePath(statePath: string): void {
    if (this.statePath === statePath) return;
    this.statePath = statePath;
    this.persist();
  }

  /** (Re)arm a cooldown entry with its own unref'd expiry timer. */
  private schedule(provider: string, label: string, untilMs: number): void {
    const key = `${provider}:${label}`;
    const existing = this.entries.get(key);
    if (existing !== undefined) clearTimeout(existing.timer);
    const timer = setTimeout(
      () => {
        this.entries.delete(key);
        logger.info("credential cooldown expired, reinstating key", { provider, keyLabel: label });
      },
      Math.max(0, untilMs - Date.now()),
    );
    // Don't keep the process alive if the server shuts down between requests.
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref(): void }).unref();
    }
    this.entries.set(key, { entry: { provider, label, untilMs }, timer });
  }
  /** Apply one cooldown/quota-mark without touching disk. */
  private markOne(
    provider: string,
    label: string,
    resetAtMs: number | undefined,
    rng: () => number,
  ): void {
    const key = `${provider}:${label}`;
    const now = Date.now();
    let ttl = COOLDOWN_MS + (rng() - 0.5) * 2 * COOLDOWN_JITTER_MS;
    if (resetAtMs !== undefined) {
      const parsed = resetAtMs + RESET_MARGIN_MS - now;
      if (parsed > 0) ttl = Math.min(parsed, MAX_COOLDOWN_MS);
    }
    this.schedule(provider, label, now + ttl);
    this.quotaMarks.set(key, {
      provider,
      label,
      last429At: now,
      ...(resetAtMs !== undefined ? { quotaResetAt: resetAtMs } : {}),
    });
    logger.warn("credential marked degraded (429 cooldown)", {
      provider,
      keyLabel: label,
      cooldownMs: Math.round(ttl),
      ...(resetAtMs !== undefined ? { quotaResetAt: new Date(resetAtMs).toISOString() } : {}),
    });
  }

  /**
   * Mark a (provider, label) pair as degraded. `resetAtMs` (epoch ms, parsed
   * from the 429 body) makes the cooldown expire exactly then — clamped to
   * [0, MAX_COOLDOWN_MS]; a past/reset-imminent time falls back to the plain
   * 5-minute cooldown. The blind default carries per-key jitter so keys
   * benched by one burst reinstate at staggered times instead of as a herd.
   * `rng` is injectable for deterministic tests (defaults to Math.random).
   */
  mark(provider: string, label: string, resetAtMs?: number, rng: () => number = Math.random): void {
    this.markOne(provider, label, resetAtMs, rng);
    this.persist();
  }

  /**
   * Mark several labels of one provider as degraded in a single batch: every
   * entry is recorded, but the state file is written ONCE (coalescing the K
   * per-entry marks of an account-scoped 429 into one atomic tmp+rename).
   */
  markMany(
    provider: string,
    labels: readonly string[],
    resetAtMs?: number,
    rng: () => number = Math.random,
  ): void {
    if (labels.length === 0) return;
    for (const label of labels) this.markOne(provider, label, resetAtMs, rng);
    this.persist();
  }

  /** True when this (provider, label) pair is currently in cooldown. */
  isDegraded(provider: string, label: string): boolean {
    return this.entries.has(`${provider}:${label}`);
  }

  /** Epoch ms when this pair's cooldown expires, or undefined when clean. */
  degradedUntil(provider: string, label: string): number | undefined {
    return this.entries.get(`${provider}:${label}`)?.entry.untilMs;
  }

  /**
   * Milliseconds until the earliest of the named providers' degraded keys
   * reinstates (min over their expiries, floor 0), or undefined when none of
   * them is degraded. Feeds ProviderCooldownError's Retry-After with the REAL
   * remaining window — never a static "retry shortly".
   */
  earliestReinstatementMs(providers: Iterable<string>): number | undefined {
    const wanted = new Set(providers);
    let earliest: number | undefined;
    for (const { entry } of this.entries.values()) {
      if (!wanted.has(entry.provider)) continue;
      const remaining = entry.untilMs - Date.now();
      if (earliest === undefined || remaining < earliest) earliest = remaining;
    }
    return earliest === undefined ? undefined : Math.max(0, earliest);
  }

  /**
   * Live cooldown entries (benched right now), for the providers status UI.
   * Copy-on-read: the caller gets plain data decoupled from internal timers.
   */
  snapshot(): CooldownEntry[] {
    const now = Date.now();
    const out: CooldownEntry[] = [];
    for (const { entry } of this.entries.values()) {
      if (entry.untilMs > now) out.push({ ...entry });
    }
    return out;
  }

  /**
   * Last-known quota marks (most recent 429 per key), for the providers
   * status UI — includes keys that are NOT currently benched, so the real
   * quota-reset date stays visible after the clamped cooldown expires.
   */
  quotaSnapshot(): QuotaMarkRecord[] {
    return [...this.quotaMarks.values()].map((r) => ({ ...r }));
  }

  /**
   * Restore state written by a previous process. A missing file is the
   * normal first-boot case (silent); anything unreadable or structurally
   * unexpected logs one warning and starts fresh — persistence must never
   * gate the boot. Cooldowns already past their expiry are dropped (the
   * point is honoring REMAINING windows, not resurrecting stale ones).
   */
  private loadFromDisk(statePath: string): void {
    let raw: string;
    try {
      raw = readFileSync(statePath, "utf8");
    } catch {
      return; // absent = first boot (or never marked) — nothing to restore
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
      const doc = parsed as { cooldowns?: unknown; quotaMarks?: unknown };
      const now = Date.now();
      let restoredCooldowns = 0;
      if (Array.isArray(doc.cooldowns)) {
        for (const c of doc.cooldowns) {
          if (!isPersistedCooldown(c) || c.untilMs <= now) continue;
          this.schedule(c.provider, c.label, c.untilMs);
          restoredCooldowns++;
        }
      }
      let restoredMarks = 0;
      if (Array.isArray(doc.quotaMarks)) {
        for (const q of doc.quotaMarks) {
          if (!isPersistedQuotaMark(q)) continue;
          this.quotaMarks.set(`${q.provider}:${q.label}`, {
            provider: q.provider,
            label: q.label,
            last429At: q.last429At,
            ...(q.quotaResetAt !== undefined ? { quotaResetAt: q.quotaResetAt } : {}),
          });
          restoredMarks++;
        }
      }
      if (restoredCooldowns + restoredMarks > 0) {
        logger.info("restored cooldown state from previous run", {
          statePath,
          cooldowns: restoredCooldowns,
          quotaMarks: restoredMarks,
        });
      }
    } catch (err) {
      logger.warn("cooldown state file unreadable, starting fresh", {
        statePath,
        error: errorMessage(err),
      });
    }
  }

  /**
   * Atomically write current state (tmp file + rename). A failure logs one
   * warning and keeps working in-memory, but persistence is NOT permanently
   * disabled: the next mutation retries the write (a transient filesystem
   * error or a directory that appears later recovers automatically).
   */
  private persist(): void {
    if (this.statePath === undefined) return;
    const now = Date.now();
    const doc = {
      version: 1,
      cooldowns: [...this.entries.values()]
        .filter(({ entry }) => entry.untilMs > now)
        .map(({ entry: { provider, label, untilMs } }) => ({ provider, label, untilMs })),
      quotaMarks: this.quotaSnapshot(),
    };
    const tmp = `${this.statePath}.tmp`;
    try {
      writeLogFile(tmp, `${JSON.stringify(doc)}\n`);
      renameSync(tmp, this.statePath);
      if (this.persistFailing) {
        this.persistFailing = false;
        logger.info("cooldown state persistence recovered", { statePath: this.statePath });
      }
    } catch (err) {
      if (!this.persistFailing) {
        this.persistFailing = true;
        logger.warn("cooldown state persistence unavailable (continuing in-memory)", {
          statePath: this.statePath,
          error: errorMessage(err),
        });
      }
    }
  }

  /** Clear all cooldowns (used in tests to reset state between cases). */
  clear(): void {
    for (const { timer } of this.entries.values()) clearTimeout(timer);
    this.entries.clear();
    this.quotaMarks.clear();
    this.persist();
  }
}

function isPersistedCooldown(
  v: unknown,
): v is { provider: string; label: string; untilMs: number } {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.provider === "string" &&
    r.provider !== "" &&
    typeof r.label === "string" &&
    r.label !== "" &&
    typeof r.untilMs === "number" &&
    Number.isFinite(r.untilMs)
  );
}

function isPersistedQuotaMark(
  v: unknown,
): v is { provider: string; label: string; last429At: number; quotaResetAt?: number } {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  if (typeof r.provider !== "string" || r.provider === "") return false;
  if (typeof r.label !== "string" || r.label === "") return false;
  if (typeof r.last429At !== "number" || !Number.isFinite(r.last429At)) return false;
  return (
    r.quotaResetAt === undefined ||
    (typeof r.quotaResetAt === "number" && Number.isFinite(r.quotaResetAt))
  );
}

/**
 * Stable, unique per-entry identity for a credential pool — the cooldown key
 * label, log token, and quota-mark identity. Entries are keyed by position so
 * identity is deterministic across requests for the same config:
 *   - an operator `label` is used as-is when unique;
 *   - an unlabeled entry becomes `unnamed-#<1-based index>`;
 *   - a collision (duplicate label, or a label equal to a synthesized name)
 *     gets a deterministic `#<n>` suffix so no two entries share a cooldown
 *     slot (and none bypasses cooldown tracking).
 * Never includes credential values.
 */
export function poolEntryIdentities(pool: readonly CredentialPoolEntry[]): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < pool.length; i++) {
    const entry = pool[i] as CredentialPoolEntry;
    const base =
      entry.label !== undefined && entry.label !== "" ? entry.label : `unnamed-#${i + 1}`;
    let identity = base;
    for (let n = 2; used.has(identity); n++) identity = `${base}#${n}`;
    used.add(identity);
    out.push(identity);
  }
  return out;
}

/**
 * Pattern set for upstream 400 bodies that signal context/input too long.
 *
 * A 400 is normally a hard client error — the same request will fail on every
 * candidate. But "input too long" is context-window-specific: the next
 * candidate in the virtual tier may have a larger context window and succeed.
 * We match the body text (lowercased) against known provider wording so only
 * this narrow class of 400s triggers failover, not malformed-body or
 * unsupported-field rejections.
 *
 * Known provider patterns (verified live or from provider docs):
 *   - Alibaba/Qwen:  "range of input length should be [1, N]"
 *   - OpenAI-compat: error.code === "context_length_exceeded"
 *   - Anthropic-compat: "prompt is too long", "too many tokens"
 *   - z.ai:          error code 1261, message "Prompt too long" (documented
 *                    wording has no "is" — hence its own pattern)
 *   - Generic:       "input length" + "exceed" (catches "[1, N]" variants)
 */
const CONTEXT_TOO_LONG_PATTERNS: readonly RegExp[] = [
  /context[_\s]length[_\s]exceeded/i,
  /prompt is too long/i,
  /prompt too long/i,
  /too many tokens/i,
  /input length.*exceed/i,
  /range of input length/i,
  /maximum context length/i,
];

/**
 * True when a 400 UpstreamError's body indicates the context/input was too
 * large for this particular model. Used to make "context too long" failover-
 * eligible so a virtual tier can advance to a candidate with a larger window.
 */
export function isContextTooLong(err: UpstreamError): boolean {
  if (err.status !== 400) return false;
  const body = (err.upstreamBody ?? "").toLowerCase();
  return CONTEXT_TOO_LONG_PATTERNS.some((re) => re.test(body));
}

/** Bound on upstream wording embedded in the client-facing 413 message. */
const MAX_CONTEXT_WORDING_CHARS = 500;

/** Extract `error.message` (or top-level `message`) from a parsed JSON value. */
function extractJsonMessage(parsed: unknown): string | undefined {
  if (parsed === null || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  const errorField = record.error;
  const nested =
    errorField !== null && typeof errorField === "object"
      ? (errorField as { message?: unknown }).message
      : undefined;
  if (typeof nested === "string" && nested.trim() !== "") return nested.trim();
  if (typeof record.message === "string" && record.message.trim() !== "") {
    return record.message.trim();
  }
  return undefined;
}

/**
 * Extract wording from an SSE-shaped body (`event:error` / `data:{…}` lines)
 * some providers return: parse the `data:` JSON envelope and take its message.
 * Some providers wrap the real error JSON as a `data: {...}` message string, so
 * unwrap one additional `data:` layer. Returns undefined when no `data:` line
 * carries a message.
 */
function extractSseDataWording(raw: string): string | undefined {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    try {
      let message = extractJsonMessage(JSON.parse(trimmed.slice("data:".length).trim()));
      while (typeof message === "string" && message.startsWith("data:")) {
        const inner = extractJsonMessage(JSON.parse(message.slice("data:".length).trim()));
        if (inner === undefined) return undefined;
        message = inner;
      }
      if (message !== undefined) return message;
    } catch {
      // Malformed data line — try the next one / fall back to raw wording.
    }
  }
  return undefined;
}

/**
 * Extract the human-readable wording from an upstream context-too-long error
 * body: JSON `error.message` (or top-level `message`) when present; an SSE
 * `data:` JSON envelope when the body is not one JSON document; else the
 * bounded raw text. A JSON body with no message field yields undefined so the
 * raw JSON envelope is never echoed to the client.
 */
function extractUpstreamWording(body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  const raw = body.trim();
  if (raw === "") return undefined;
  let wording: string | undefined = raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object") {
      const message = extractJsonMessage(parsed);
      if (message === undefined) return undefined;
      wording = message;
    }
  } catch {
    // Non-JSON body (e.g. SSE-shaped provider error): prefer a `data:` JSON
    // message when present, else keep the bounded raw text.
    const fromData = extractSseDataWording(raw);
    if (fromData !== undefined) wording = fromData;
  }
  if (wording.length > MAX_CONTEXT_WORDING_CHARS) {
    return `${wording.slice(0, MAX_CONTEXT_WORDING_CHARS)}…`;
  }
  return wording;
}

/**
 * Render the final context-too-long error as an Anthropic 413 message (R14):
 * preserves the upstream wording/context without echoing the raw JSON body.
 */
export function contextTooLongMessage(err: UpstreamError): string {
  const wording = extractUpstreamWording(err.upstreamBody);
  const base = `Request exceeds the model's context window (Upstream ${err.status})`;
  return wording !== undefined ? `${base}: ${wording}` : base;
}

/**
 * 400 body signatures of KNOWN provider-side conversion bugs — the request
 * itself is valid Anthropic, and another tier candidate can serve it as-is.
 *
 * - z.ai `1210` "Invalid API parameter": a recently-emerged server-side bug in
 *   their Anthropic-compatible converter that rejects occasional valid
 *   request shapes (shape-dependent, not reproducible on demand; see
 *   github.com/zai-org/feedback issue #81 and linked reports). Advancing to
 *   the next candidate serves the identical body fine.
 */
const PROVIDER_BUG_400_PATTERNS: readonly RegExp[] = [/"code"\s*:\s*"1210"/, /\[1210\]/];

/** True when a 400's body matches a known provider-side conversion bug. */
export function isProviderConversionBug(err: UpstreamError): boolean {
  if (err.status !== 400) return false;
  const body = err.upstreamBody ?? "";
  return PROVIDER_BUG_400_PATTERNS.some((re) => re.test(body));
}

/**
 * Body signature of a provider-model-specific THINKING REPLAY contract: some
 * reasoning models (live 2026-12-27: DeepSeek deepseek-v4-pro) reject a history
 * whose assistant `tool_use` message lacks its `thinking` block with HTTP 400
 * "The `content[].thinking` in the thinking mode must be passed back to the
 * API." The body is valid for other tier candidates (z.ai / eurouter), so the
 * same request succeeds on the next candidate — treat it as failover-eligible
 * (never a generic 400, and never silently synthesizing thinking blocks).
 */
const THINKING_REPLAY_400_PATTERNS: readonly RegExp[] = [
  /content\[\]\.thinking.*must be passed back/i,
];

/** True when a 400's body signals the provider's thinking-replay requirement. */
export function isProviderThinkingReplayRequired(err: UpstreamError): boolean {
  if (err.status !== 400) return false;
  const body = err.upstreamBody ?? "";
  return THINKING_REPLAY_400_PATTERNS.some((re) => re.test(body));
}

/**
 * Body signature of z.ai's account-scoped Fair Usage 429 (code 1313): "Your
 * account's current usage pattern does not comply with the Fair Usage Policy,
 * and your request frequency has been limited" — applies to every key of the
 * account, and (unlike the stamped quota codes) carries no reset time.
 */
const FAIR_USAGE_1313_PATTERN: readonly RegExp[] = [/\[1313\]/, /"code"\s*:\s*"1313"/];

/** True when a 429 body proves an ACCOUNT-level block (not a per-key one). */
function isAccountScopedLimitBody(body: string, resetAtMs: number | undefined): boolean {
  // A parsed quota-reset stamp (z.ai 1308/1310/1316-1321) is plan-quota
  // exhaustion — plan quota belongs to the ACCOUNT, not the API key.
  if (resetAtMs !== undefined) return true;
  return FAIR_USAGE_1313_PATTERN.some((re) => re.test(body));
}

/** True when the error qualifies for a failover attempt. */
function isFailoverEligible(err: unknown): boolean {
  if (err instanceof UpstreamError) {
    if (FAILOVER_STATUSES.includes(err.status)) return true;
    // A 400 that signals "input too long" is failover-eligible: the next
    // candidate in the virtual tier may accept a larger context window.
    if (isContextTooLong(err)) return true;
    // A 400 matching a known provider conversion bug: the same valid request
    // succeeds on the next candidate — don't surface the provider's bug.
    if (isProviderConversionBug(err)) return true;
    // A 400 enforcing a model-specific thinking-replay contract (e.g.
    // DeepSeek deepseek-v4-pro): the body is valid elsewhere in the tier.
    if (isProviderThinkingReplayRequired(err)) return true;
    return false;
  }
  return err instanceof UpstreamRequestError;
}

/**
 * True when an error is a client-driven abort — the inbound request's
 * `AbortSignal` fired because the client closed the connection mid-flight
 * (e.g. the user hit Esc, or a streaming turn was cancelled). Not a proxy
 * fault and there is no client left to serve: never retried, logged quietly.
 * A structural `name` check (not `instanceof DOMException`) keeps this robust
 * across the Error/DOMException shapes Bun surfaces for aborts.
 */
export function isClientDisconnect(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name: unknown }).name === "AbortError"
  );
}

/** What executed: the winning response plus routing/label info for logging. */
export interface FailoverOutcome {
  readonly response: Response;
  readonly target: RouteTarget;
  /** Serving pool entry's label (cost attribution); absent for bedrock targets. */
  readonly keyLabel?: string;
  /** REAL canonical id that served (the tier entry for virtual ids; the request id otherwise). */
  readonly servedModel: string;
  /** 1-based number of attempts consumed. */
  readonly attempts: number;
  /** Input-size estimate supplied to the engine, when one was provided. */
  readonly estimatedInputTokens?: number;
  /**
   * Exact input token count from the provider's count_tokens call (R12).
   * Present only when the near-limit exact count ran and succeeded for the
   * candidate that served; absent when it did not run or fell back to estimate.
   */
  readonly exactInputTokens?: number;
}

/**
 * Smallest estimate that triggers exact counting for a limit: `ceil(limit ×
 * 0.9)`, computed in integer arithmetic (`ceil(limit * 9 / 10)`) so a decimal
 * product can never round a boundary value up by one.
 */
export function exactCountThreshold(limit: number): number {
  return Math.ceil((limit * 9) / 10);
}

/**
 * Near-limit exact counting options (R12, messages path only).
 *
 * When the estimate is at or above 90% of an applicable limit (the inbound
 * key's `contextWindowTokens` or the candidate's provider context window) and
 * the target supports native count_tokens ({@link canCountTokens}), the engine
 * calls `count` once per candidate BEFORE the message attempt and enforces the
 * exact count: above `keyLimit` → immediate 413 (whole request, no failover),
 * above the target window → candidate skipped (next candidate tried; 413 when
 * every candidate is skipped). A failed count call falls back to the estimate
 * with a warning; auth/rate-limit errors from the count call then surface
 * through the normal message attempt and its failover rules.
 */
export interface ExactCountOptions {
  /** Inbound key input ceiling; exact count above it → 413 for the request. */
  readonly keyLimit?: number;
  /** Inbound key label named in the 413 message. */
  readonly keyLabel?: string;
  /**
   * Estimate compared against the limits for the 90% trigger; defaults to
   * {@link executeWithFailover}'s `estimatedInputTokens`.
   */
  readonly estimate?: number;
  /**
   * One provider count_tokens call for the candidate attempt, with the caller's
   * auth/headers/body/signal (supplied by the messages path).
   */
  readonly count: (ctx: {
    target: RouteTarget;
    entry: CredentialPoolEntry | undefined;
  }) => Promise<number>;
}

/** One flattened attempt in the plan. */
interface Attempt {
  readonly target: RouteTarget;
  readonly entry: CredentialPoolEntry | undefined;
  /** Stable per-entry identity (poolEntryIdentities); undefined for pool-less targets. */
  readonly identity: string | undefined;
  /** Real canonical id of this candidate (tier entry / direct id). */
  readonly sourceId: string;
}

/** Options for {@link buildAttempts} beyond the plan essentials. */
interface BuildAttemptsOptions {
  readonly cooldownStore?: CredentialCooldownStore | undefined;
  /** Claude Code session id (header), when present — enables sticky/arms. */
  readonly sessionId?: string | undefined;
  /** Cross-request (sessionId, tier) → served candidate store. */
  readonly sessionAffinityStore?: SessionAffinityStore | undefined;
  /** Estimated input tokens for the context-window guard, when computed. */
  readonly estimatedInputTokens?: number | undefined;
}

/**
 * The candidate a session should try FIRST, or undefined for plain config
 * order. Sticky pin wins (when stickySessions is on, a store is wired, the
 * pin is still a configured candidate AND still available this request);
 * otherwise the experiment arm for (tier, sessionId), when one is configured
 * and available. Both only reorder — the remaining candidates follow in
 * config order, so an unavailable/cooled preferred candidate costs nothing.
 */
function preferredVirtualCandidate(
  config: ProxyConfig,
  tier: string,
  candidates: readonly string[],
  available: readonly string[],
  sessionId: string,
  store: SessionAffinityStore | undefined,
): string | undefined {
  if (config.stickySessions !== false && store !== undefined) {
    const pin = store.get(sessionId, tier);
    if (pin !== undefined && candidates.includes(pin) && available.includes(pin)) return pin;
  }
  const weights = config.experiments?.[tier];
  if (weights !== undefined) {
    const arm = selectExperimentArm(tier, sessionId, candidates, weights);
    if (arm !== undefined && available.includes(arm)) return arm;
  }
  return undefined;
}

/**
 * Build the attempt plan: virtual ids expand to their ordered candidates;
 * any other id is a single candidate (existing single-id behavior). Each
 * candidate contributes its pool entries in order; pool-less targets
 * (bedrock) contribute one slot — credential resolution stays with the
 * caller's exec via the entry (undefined = mint/handle externally).
 *
 * Before pool expansion, two candidate-level adjustments run:
 *  - context-window guard: a candidate whose configured window (route
 *    target `contextWindowTokens`) is smaller than the estimated request
 *    size is skipped (recorded in `contextSkipped`);
 *  - session ordering: the sticky pin / experiment arm candidate (virtual
 *    tiers + session id only) is moved to the front.
 *
 * Entries currently in cooldown are skipped; if ALL entries for a target are
 * degraded the target itself is skipped (produces a log warning and records
 * the provider in `cooledProviders`). This keeps the attempt count
 * predictable and avoids wasting the cap on known-bad keys.
 */
function buildAttempts(
  config: ProxyConfig,
  catalog: Catalog,
  id: CanonicalId,
  maxAttempts: number,
  opts: BuildAttemptsOptions = {},
): {
  attempts: Attempt[];
  cooledProviders: Set<string>;
  /** Candidates skipped by the context-window guard (source ids). */
  contextSkipped: readonly string[];
  /** Routed candidate count BEFORE the context guard (413 detection). */
  routedCount: number;
} {
  const { cooldownStore } = opts;
  const tierEntries =
    id.provider === VIRTUAL_PROVIDER ? (config.virtualModels?.[id.nativeModelId] ?? []) : null;
  // Per-candidate REAL canonical id (tier entry string, or the request's own
  // id) — logged and recorded as the served model so operators always see what
  // actually answered, never the virtual alias. routeCandidates returns
  // entry-aligned sources for the candidates that routed.
  let pairs: { target: RouteTarget; sourceId: string }[];
  if (tierEntries !== null) {
    const expansion = routeCandidates(config, catalog, tierEntries);
    pairs = expansion.targets.map((target, i) => ({
      target,
      sourceId: expansion.sources[i] ?? formatCanonicalId(id),
    }));
  } else {
    pairs = [{ target: route(config, catalog, id), sourceId: formatCanonicalId(id) }];
  }
  const routedCount = pairs.length;

  // Context-window guard: skip candidates whose configured window cannot
  // hold the estimated request. Only when an estimate was supplied (the
  // messages path); count_tokens and direct engine callers without one keep
  // the classic behavior.
  const contextSkipped: string[] = [];
  if (opts.estimatedInputTokens !== undefined) {
    const estimate = opts.estimatedInputTokens;
    pairs = pairs.filter(({ target, sourceId }) => {
      const window = target.contextWindowTokens;
      if (window !== undefined && estimate > window) {
        contextSkipped.push(sourceId);
        logger.warn("skipping candidate: estimated input exceeds its context window", {
          provider: target.provider,
          model: sourceId,
          estimatedTokens: estimate,
          contextWindowTokens: window,
        });
        return false;
      }
      return true;
    });
  }

  // Session ordering (virtual tiers with a session id only): sticky pin
  // first, else the experiment arm first. Pure reorder — every remaining
  // candidate stays in config order behind it.
  if (tierEntries !== null && opts.sessionId !== undefined && pairs.length > 1) {
    const preferred = preferredVirtualCandidate(
      config,
      id.nativeModelId,
      tierEntries,
      pairs.map((p) => p.sourceId),
      opts.sessionId,
      opts.sessionAffinityStore,
    );
    if (preferred !== undefined) {
      const idx = pairs.findIndex((p) => p.sourceId === preferred);
      if (idx > 0) {
        const [first] = pairs.splice(idx, 1);
        if (first !== undefined) pairs.unshift(first);
      }
    }
  }

  const attempts: Attempt[] = [];
  const cooledProviders = new Set<string>();
  for (const { target, sourceId } of pairs) {
    if (target.credentials && target.credentials.length > 0) {
      const identities = poolEntryIdentities(target.credentials);
      let skipped = 0;
      for (let index = 0; index < target.credentials.length; index++) {
        const entry = target.credentials[index] as CredentialPoolEntry;
        const identity = identities[index] as string;
        // Cooldown state is keyed by the shared credential scope (a clone
        // shares its base provider's pool/account health, design §1.7).
        if (cooldownStore?.isDegraded(target.credentialScope, identity)) {
          skipped++;
          continue;
        }
        attempts.push({ target, entry, identity, sourceId });
        if (attempts.length >= maxAttempts)
          return {
            attempts: attempts.slice(0, maxAttempts),
            cooledProviders,
            contextSkipped,
            routedCount,
          };
      }
      if (skipped > 0 && skipped === target.credentials.length) {
        cooledProviders.add(target.credentialScope);
        logger.warn("all credentials for provider are in cooldown, skipping candidate", {
          provider: target.provider,
          model: target.invocationId,
        });
      }
    } else {
      attempts.push({ target, entry: undefined, identity: undefined, sourceId });
      if (attempts.length >= maxAttempts)
        return {
          attempts: attempts.slice(0, maxAttempts),
          cooledProviders,
          contextSkipped,
          routedCount,
        };
    }
  }
  return { attempts: attempts.slice(0, maxAttempts), cooledProviders, contextSkipped, routedCount };
}

/**
 * Execute the attempt plan. `exec` performs ONE upstream call for the given
 * target + pool entry (credential resolution and translation-path dispatch
 * stay with the caller, reusing its existing auth logic); anything it throws
 * is classified per the module rules. Exhaustion rethrows the LAST error
 * unchanged — the client sees exactly today's error shape.
 *
 * When a `cooldownStore` is provided, a 429 response marks the offending
 * (provider, key label) pair degraded for COOLDOWN_MS so future requests
 * skip it immediately.
 */
export async function executeWithFailover(opts: {
  config: ProxyConfig;
  catalog: Catalog;
  tokenProvider: RegionTokenProvider | null;
  canonicalId: CanonicalId;
  signal?: AbortSignal | undefined;
  exec: (ctx: {
    target: RouteTarget;
    entry: CredentialPoolEntry | undefined;
    /** Matched inbound key entry (limits + `defaultEffort`); absent for admin chat. */
    callerKey?: InboundKeyEntry;
  }) => Promise<Response>;
  /** Matched inbound key entry threaded into the `exec` context. */
  callerKey?: InboundKeyEntry | undefined;
  /** count_tokens mode: keep only passthrough targets with a countTokensPath. */
  countTokensOnly?: boolean | undefined;
  /** Cross-request cooldown store; when present, 429s mark keys degraded. */
  cooldownStore?: CredentialCooldownStore | undefined;
  /**
   * Claude Code session id (`x-claude-code-session-id`), when present.
   * Virtual tiers only: enables the sticky pin / experiment arm ordering.
   * Absent ⇒ configured order, byte-identical to the pre-affinity engine.
   */
  sessionId?: string | undefined;
  /** Session affinity store; required for sticky pinning to take effect. */
  sessionAffinityStore?: SessionAffinityStore | undefined;
  /**
   * Estimated input tokens (see {@link estimateInputTokensFromBytes}) for
   * the context-window guard. Absent ⇒ no candidate is context-skipped.
   */
  estimatedInputTokens?: number | undefined;
  /**
   * Near-limit exact counting (R12); messages path only. Absent ⇒ no
   * count_tokens calls (the count_tokens endpoint itself stays unchanged).
   */
  exactCount?: ExactCountOptions | undefined;
}): Promise<FailoverOutcome> {
  const { config, catalog, canonicalId, signal, exec, cooldownStore } = opts;
  const sessionId = opts.sessionId;
  const sessionAffinityStore = opts.sessionAffinityStore;
  const stickyEnabled = config.stickySessions !== false;
  const plan = buildAttempts(config, catalog, canonicalId, config.maxFailoverAttempts, {
    ...(cooldownStore !== undefined ? { cooldownStore } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(sessionAffinityStore !== undefined ? { sessionAffinityStore } : {}),
    ...(opts.estimatedInputTokens !== undefined
      ? { estimatedInputTokens: opts.estimatedInputTokens }
      : {}),
  });
  let { attempts, cooledProviders } = plan;
  if (opts.countTokensOnly) {
    attempts = attempts.filter(
      (a) => a.target.translationPath === "passthrough" && a.target.countTokensPath !== undefined,
    );
  }
  if (attempts.length === 0) {
    // count_tokens keeps its classic 400 when no candidate supports it, but a
    // fully-cooled tier answers the same retryable 429 + Retry-After as the
    // messages path (the capability exists; every key is merely benched).
    if (opts.countTokensOnly) {
      if (cooledProviders.size > 0 && cooldownStore !== undefined) {
        throw new ProviderCooldownError(
          [...cooledProviders],
          cooldownStore.earliestReinstatementMs(cooledProviders),
        );
      }
      throw new BadRequestError("count_tokens is not supported for this backend/model");
    }
    // Every routed candidate was skipped by the context-window guard: the
    // request itself is too large for ALL of them — a clean 413 naming the
    // estimate, never a 500 (or a billed generation the upstream rejects).
    if (
      plan.routedCount > 0 &&
      plan.contextSkipped.length >= plan.routedCount &&
      opts.estimatedInputTokens !== undefined
    ) {
      throw new PayloadTooLargeError(
        `Estimated input size (~${opts.estimatedInputTokens} tokens) exceeds the configured context window of every candidate (${plan.contextSkipped.join(", ")})`,
      );
    }
    // An empty plan caused by cooldowns is a RATE LIMIT, not a missing
    // provider: every usable key of every routable candidate is benched and
    // will reinstate on its own. Answer 429 + Retry-After (real remaining
    // window) so Anthropic-shaped clients back off and retry — a 404 here
    // turns a minutes-long rate window into a fatal, operator-visible
    // outage (live 2026-10-03/04: z.ai account-scoped shaping benched all
    // three pool keys within 87s and every request 404'd until a restart).
    if (cooledProviders.size > 0 && cooldownStore !== undefined) {
      throw new ProviderCooldownError(
        [...cooledProviders],
        cooldownStore.earliestReinstatementMs(cooledProviders),
      );
    }
    const t = route(config, catalog, canonicalId);
    // route() succeeded, yet the plan is empty without cooldown involvement
    // (e.g. an unlabeled pool that cooldown tracking skips). Actionable 404,
    // not an opaque 500.
    throw new ProviderDisabledError(
      t.provider,
      `all credential-pool keys are in 429 cooldown (~${Math.round(COOLDOWN_MS / 1000)}s); retry shortly`,
    );
  }

  let lastError: unknown;
  // An account-scoped 429 benches every key of its scope at once (see the
  // catch below). Remaining planned attempts with that SAME credential scope
  // (including clones of the same base provider) are known-futile: each would
  // burn a live upstream request only to re-learn the account-level block.
  // Record the benched scope so those attempts are skipped, advancing straight
  // to the next provider's attempt (or, when none remain, rethrowing the 429).
  let skipScope: string | undefined;
  // Near-limit exact counting (R12) state: one count_tokens call per candidate
  // (cached across its pool keys), every exact-skipped candidate recorded for
  // the all-skipped 413.
  const exactCount = opts.exactCount;
  const exactEstimate = exactCount?.estimate ?? opts.estimatedInputTokens;
  type CandidateExactState =
    | { readonly kind: "ok"; readonly exact: number }
    | { readonly kind: "failed" }
    | { readonly kind: "skipped-window"; readonly exact: number };
  const exactByCandidate = new Map<string, CandidateExactState>();
  const exactSkipped: { model: string; exactTokens: number }[] = [];
  for (let i = 0; i < attempts.length; i++) {
    const { target, entry, identity, sourceId } = attempts[i] as Attempt;
    if (skipScope !== undefined && target.credentialScope === skipScope) continue;
    // Correlate engine lines with the inbound request (absent in unit tests).
    const reqId = currentRequestContext()?.requestId;
    let attemptExact: number | undefined;
    if (exactCount !== undefined && exactEstimate !== undefined && canCountTokens(target)) {
      const nearKeyLimit =
        exactCount.keyLimit !== undefined &&
        exactEstimate >= exactCountThreshold(exactCount.keyLimit);
      const nearWindow =
        target.contextWindowTokens !== undefined &&
        exactEstimate >= exactCountThreshold(target.contextWindowTokens);
      if (nearKeyLimit || nearWindow) {
        let state = exactByCandidate.get(sourceId);
        if (state === undefined) {
          let exact: number | undefined;
          try {
            exact = await exactCount.count({ target, entry });
          } catch (err) {
            if (isClientDisconnect(err) || signal?.aborted) throw err;
            // An exact-count failure must never block the request: warn and
            // fall back to the estimate. Auth/rate-limit errors from the
            // provider surface through the normal message attempt below.
            logger.warn("exact token count failed, falling back to estimate", {
              ...(reqId !== undefined ? { requestId: reqId } : {}),
              provider: target.provider,
              model: sourceId,
              error: errorMessage(err),
            });
          }
          if (exact === undefined) {
            state = { kind: "failed" };
          } else if (exactCount.keyLimit !== undefined && exact > exactCount.keyLimit) {
            // Key limit is the caller's budget: reject the whole request now
            // (no message call, no failover to another candidate).
            const label = exactCount.keyLabel ?? "unknown";
            throw new PayloadTooLargeError(
              `Request exceeds contextWindowTokens of key "${label}" (exact count ${exact} tokens, limit ${exactCount.keyLimit})`,
            );
          } else if (
            target.contextWindowTokens !== undefined &&
            exact > target.contextWindowTokens
          ) {
            // Provider window too small for this model's exact tokenizer: treat
            // the candidate as context-skipped and advance to the next one.
            logger.warn("skipping candidate: exact input exceeds its context window", {
              provider: target.provider,
              model: sourceId,
              exactTokens: exact,
              contextWindowTokens: target.contextWindowTokens,
            });
            exactSkipped.push({ model: sourceId, exactTokens: exact });
            state = { kind: "skipped-window", exact };
          } else {
            state = { kind: "ok", exact };
          }
          exactByCandidate.set(sourceId, state);
        }
        if (state.kind === "skipped-window") continue;
        if (state.kind === "ok") attemptExact = state.exact;
      }
    }
    try {
      const response = await exec({
        target,
        entry,
        ...(opts.callerKey !== undefined ? { callerKey: opts.callerKey } : {}),
      });
      const keyLabel = identity;
      const logFields = {
        ...(reqId !== undefined ? { requestId: reqId } : {}),
        provider: target.provider,
        model: sourceId,
        ...(keyLabel !== undefined ? { key: servingKeyToken(target.provider, keyLabel) } : {}),
        attempt: i + 1,
      };
      if (i > 0) logger.info("upstream selected after failover", logFields);
      else logger.debug("upstream selected", logFields);
      // Record what actually served so the request-completed line (and any
      // future metrics) sees the real model + key, never the virtual alias.
      updateRequestContext({
        servedModel: sourceId,
        provider: target.provider,
        credentialScope: target.credentialScope,
        ...(keyLabel !== undefined ? { keyLabel } : {}),
        attempts: i + 1,
      });
      // Record the sticky pin on SUCCESS only (virtual tiers + session):
      // the next request of this session orders this candidate first.
      // count_tokens never records — it serves no generation to stick to.
      if (
        stickyEnabled &&
        !opts.countTokensOnly &&
        sessionId !== undefined &&
        sessionAffinityStore !== undefined &&
        canonicalId.provider === VIRTUAL_PROVIDER
      ) {
        sessionAffinityStore.record(sessionId, canonicalId.nativeModelId, sourceId);
      }
      return {
        response,
        target,
        attempts: i + 1,
        servedModel: sourceId,
        ...(keyLabel !== undefined ? { keyLabel } : {}),
        ...(attemptExact !== undefined ? { exactInputTokens: attemptExact } : {}),
        ...(opts.estimatedInputTokens !== undefined
          ? { estimatedInputTokens: opts.estimatedInputTokens }
          : {}),
      };
    } catch (err) {
      if (isClientDisconnect(err) || signal?.aborted) throw err;
      lastError = err;
      // Record the ATTEMPTED key and attempt count even on failure, so error
      // log lines / metrics attribute the failure and see failover depth.
      updateRequestContext({
        ...(entry !== undefined && identity !== undefined
          ? {
              provider: target.provider,
              credentialScope: target.credentialScope,
              keyLabel: identity,
            }
          : {}),
        attempts: i + 1,
      });
      // Mark the key degraded on a 429 so future requests skip it immediately.
      // When the 429 body names the quota-reset time (z.ai 1310 "Your limit
      // will reset at <UTC stamp>"), the cooldown expires exactly then —
      // clamped to MAX_COOLDOWN_MS — instead of the blind 5-minute default.
      // Provider opted into `accountScoped` + a body that proves an
      // ACCOUNT-level block (stamped quota exhaustion or Fair-Usage 1313):
      // the limit applies to every pool key, so bench them ALL at once instead
      // of burning one 429 per key to discover it (live 2026-10-04: the whole
      // 3-key pool cascaded within 87s on one z.ai account).
      if (cooldownStore !== undefined && err instanceof UpstreamError && err.status === 429) {
        const body = err.upstreamBody ?? "";
        const resetAtMs = parseQuotaResetAt(body);
        // Cooldown/quota state keys by the base credential scope so clones of
        // one provider share a single account health picture (design §1.7).
        const scope = target.credentialScope;
        const accountScoped =
          config.providers.external[scope]?.accountScoped === true &&
          isAccountScopedLimitBody(body, resetAtMs);
        if (accountScoped && target.credentials !== undefined) {
          cooldownStore.markMany(scope, poolEntryIdentities(target.credentials), resetAtMs);
          // Every key of this account scope is now benched: skip its remaining
          // planned attempts this request (no cascade of 429s).
          skipScope = scope;
        } else if (entry !== undefined && identity !== undefined) {
          cooldownStore.mark(scope, identity, resetAtMs);
        }
      }
      if (!isFailoverEligible(err)) throw err;
      if (i === attempts.length - 1) break;
      logger.warn("failover attempt failed, advancing", {
        ...(reqId !== undefined ? { requestId: reqId } : {}),
        attempt: i + 1,
        of: attempts.length,
        provider: target.provider,
        model: sourceId,
        ...(identity !== undefined ? { key: servingKeyToken(target.provider, identity) } : {}),
        status: err instanceof UpstreamError ? err.status : undefined,
        error: errorMessage(err),
      });
    }
  }
  // Every candidate we could try was skipped by the exact count (no attempt
  // actually ran): answer a clean 413 naming each candidate's exact count,
  // analogous to the pre-dispatch estimate-context-skip 413 above.
  if (lastError === undefined && exactSkipped.length > 0) {
    const detail = exactSkipped.map((s) => `${s.model}: ${s.exactTokens} tokens`).join(", ");
    throw new PayloadTooLargeError(
      `Exact input size exceeds the configured context window of every candidate (${detail})`,
    );
  }
  // R15: only the FINAL surfaced transport failure is typed (504 timeout /
  // 502 unreachable); intermediate ones already drove failover above.
  if (lastError instanceof UpstreamRequestError) {
    throw toTransportError(lastError);
  }
  // R14: a context-too-long 400 that survived every failover candidate is a
  // request-size limit — answer 413 request_too_large preserving upstream wording.
  // The original UpstreamError stays as `cause` so opt-in upstream-error capture
  // still persists the raw 1261 body (noteUpstreamError unwraps it).
  if (lastError instanceof UpstreamError && isContextTooLong(lastError)) {
    throw new PayloadTooLargeError(contextTooLongMessage(lastError), { cause: lastError });
  }
  throw lastError;
}
