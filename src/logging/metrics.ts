/**
 * In-memory Prometheus metrics (`GET /metrics`).
 *
 * Design (deliberately simple + reliable):
 *   - ONE process-wide registry ({@link metricsRegistry}); counters live for
 *     the process lifetime and reset on restart (no persistence — Prometheus
 *     scrapes derive rates from the monotonic counters).
 *   - SINGLE OWNER: the always-on request observer
 *     (`src/logging/request-metadata.ts`) records request + latency + failover
 *     + TTFB + token counters once per successful inference request (capture on
 *     or off, logging enabled or not); the dispatch-error path records the
 *     same request/latency/failover observation once per failure. The server
 *     completion hook no longer observes metrics for messages/chat and turn
 *     capture no longer records tokens, so nothing is double-counted.
 *   - Label sets derive ONLY from observed traffic (provider × served model
 *     × HTTP status, plus the caller key LABEL and virtual tier name on the
 *     request/token families), sanitized + length-bounded, AND hard-capped:
 *     at most {@link MAX_MODEL_LABELS} distinct (provider, model) pairs
 *     (shared across request/token/failover families) and at most
 *     {@link MAX_KEY_TIER_LABELS} distinct (key_label, tier) pairs (ONE
 *     shared set across request/token families, so both families render the
 *     same labels for the same request). Each overflow collapses to
 *     `other`/`other` — both dimensions can collapse independently — so
 *     client-controlled labels cannot grow the series set without bound. No
 *     prompt content, key values, or session ids ever become labels.
 *   - Latency and TTFB are exported as global `_sum`/`_count` pairs (no
 *     labels) — per-label histograms would multiply series by every model.
 *     `_count` only counts observations that actually carried a finite,
 *     non-negative value (unknown values are skipped, not coerced to 0).
 *     With the single owner, latency is one definition (request receipt to
 *     response completion) for every inference request.
 *   - Recording is synchronous and lock-free: JavaScript is single-threaded
 *     and no method yields, so a turn's counters and label admission are
 *     atomic with respect to concurrent requests in the same process.
 */

const MAX_LABEL_LENGTH = 128;

/**
 * Hard ceiling on distinct (provider, model) label pairs per registry. One
 * slot is reserved for the overflow bucket, so at most `MAX_MODEL_LABELS - 1`
 * distinct real pairs are tracked; any further pair collapses to
 * `{provider: "other", model: "other"}` with its counters aggregated there.
 */
export const MAX_MODEL_LABELS = 200;

/**
 * Hard ceiling on distinct (key_label, tier) pairs, shared across the
 * request/token families. One slot is reserved for the overflow bucket, so at
 * most `MAX_KEY_TIER_LABELS - 1` real pairs are admitted; any further pair
 * collapses to `{keyLabel: "other", tier: "other"}` in every family.
 */
export const MAX_KEY_TIER_LABELS = 100;

/** Escape a label value per the Prometheus text exposition format. */
function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Sanitize + bound a label value; empty becomes the given fallback. */
function sanitizeLabel(value: string | undefined, fallback = "unknown"): string {
  const raw = value ?? "";
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 32 || code === 127 ? "_" : ch;
    if (cleaned.length >= MAX_LABEL_LENGTH) break;
  }
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Finite, non-negative token/latency coercion (never NaN into a counter). */
function nonNegative(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Normalize an HTTP status to a 3-digit code, or "0" when not a valid status. */
function sanitizeStatus(value: number): string {
  const code = Number.isFinite(value) ? Math.floor(value) : 0;
  return code >= 100 && code <= 599 ? String(code) : "0";
}

interface ModelKey {
  readonly provider: string;
  readonly model: string;
}

interface KeyTier {
  readonly keyLabel: string;
  readonly tier: string;
}

interface RequestLabels extends ModelKey, KeyTier {
  readonly status: string;
}

type SeriesLabels = ModelKey & KeyTier;

const OVERFLOW_LABEL: ModelKey = { provider: "other", model: "other" };
const OVERFLOW_KEY_TIER: KeyTier = { keyLabel: "other", tier: "other" };

interface TokenCounters {
  input: number;
  output: number;
  cacheRead: number;
  thinking: number;
}

/** One captured-turn / request observation fed to the registry. */
export interface MetricsObservation {
  /** Serving provider id (first canonical segment), or "unknown". */
  readonly provider?: string | undefined;
  /** Served canonical model id (fallback: requested), or "unknown". */
  readonly model?: string | undefined;
  /** Caller key LABEL (never the key value); defaults to "unknown". */
  readonly keyLabel?: string | undefined;
  /** Virtual tier name, or "direct" for a direct model; defaults to "direct". */
  readonly tier?: string | undefined;
  /** HTTP status code of the inference response. */
  readonly status: number;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cacheReadTokens?: number | undefined;
  readonly thinkingTokens?: number | undefined;
  /**
   * End-to-end latency in ms (request receipt -> response completion), when
   * known. Undefined/non-finite/negative values are NOT counted at all.
   */
  readonly latencyMs?: number | undefined;
  /**
   * Time to first response body chunk in ms, when known. Undefined/non-finite/
   * negative values are NOT counted at all.
   */
  readonly ttfbMs?: number | undefined;
  /** Failover attempts beyond the first for this request (0 = primary). */
  readonly failoverAttempts?: number | undefined;
}

/**
 * Bounded in-memory counters rendered in Prometheus text exposition format.
 * Maps are keyed by the sanitized label tuple joined with NUL (a character
 * {@link sanitizeLabel} has already removed), so they cannot collide.
 */
export class MetricsRegistry {
  readonly #requests = new Map<string, number>();
  readonly #requestLabels = new Map<string, RequestLabels>();
  readonly #tokens = new Map<string, TokenCounters>();
  readonly #tokenLabels = new Map<string, SeriesLabels>();
  readonly #failovers = new Map<string, number>();
  readonly #failoverLabels = new Map<string, ModelKey>();
  /** Admitted sanitized provider\0model keys (bounds cardinality). */
  readonly #labelKeys = new Set<string>();
  /** Admitted sanitized key_label\0tier keys (shared request/token). */
  readonly #keyTierKeys = new Set<string>();
  #latencySum = 0;
  #latencyCount = 0;
  #ttfbSum = 0;
  #ttfbCount = 0;
  /** Cumulative bytes elided from old context by the token optimizer. */
  #contextPrunedBytes = 0;
  /** Number of requests where the token optimizer pruned old context. */
  #contextPrunedTurns = 0;

  /** Zero every counter (tests). */
  reset(): void {
    this.#requests.clear();
    this.#requestLabels.clear();
    this.#tokens.clear();
    this.#tokenLabels.clear();
    this.#failovers.clear();
    this.#failoverLabels.clear();
    this.#labelKeys.clear();
    this.#keyTierKeys.clear();
    this.#latencySum = 0;
    this.#latencyCount = 0;
    this.#ttfbSum = 0;
    this.#ttfbCount = 0;
    this.#contextPrunedBytes = 0;
    this.#contextPrunedTurns = 0;
  }

  /**
   * Admit a sanitized (provider, model) pair into the bounded label set, or
   * collapse it to the shared overflow bucket once the cap is reached. Keeping
   * the admission decision here (and reusing the returned pair for every
   * family) ensures request/token/failover series for the same model agree.
   */
  #admitModel(provider: string, model: string): ModelKey {
    const key = `${provider}\u0000${model}`;
    if (this.#labelKeys.has(key)) return { provider, model };
    if (this.#labelKeys.size >= MAX_MODEL_LABELS - 1) return OVERFLOW_LABEL;
    this.#labelKeys.add(key);
    return { provider, model };
  }

  /**
   * Admit a sanitized (key_label, tier) pair into the shared bounded set, or
   * collapse it to the shared overflow bucket once the cap is reached. One
   * set serves both request and token families so the same pair resolves to
   * the same labels everywhere.
   */
  #admitKeyTier(keyLabel: string, tier: string): KeyTier {
    const key = `${keyLabel}\u0000${tier}`;
    if (this.#keyTierKeys.has(key)) return { keyLabel, tier };
    if (this.#keyTierKeys.size >= MAX_KEY_TIER_LABELS - 1) return OVERFLOW_KEY_TIER;
    this.#keyTierKeys.add(key);
    return { keyLabel, tier };
  }

  /**
   * Record one inference request completion: `ccpp_requests_total`,
   * latency sum/count, and failover attempts beyond the first.
   */
  observeRequest(obs: MetricsObservation): void {
    const { provider, model } = this.#admitModel(
      sanitizeLabel(obs.provider),
      sanitizeLabel(obs.model),
    );
    const { keyLabel, tier } = this.#admitKeyTier(
      sanitizeLabel(obs.keyLabel),
      sanitizeLabel(obs.tier, "direct"),
    );
    const status = sanitizeStatus(obs.status);
    const key = `${provider}\u0000${model}\u0000${status}\u0000${keyLabel}\u0000${tier}`;
    this.#requests.set(key, (this.#requests.get(key) ?? 0) + 1);
    if (!this.#requestLabels.has(key)) {
      this.#requestLabels.set(key, { provider, model, status, keyLabel, tier });
    }
    // Only a real latency observation moves the sum/count; an absent/NaN/negative
    // latency must not fabricate a 0ms observation.
    if (obs.latencyMs !== undefined && Number.isFinite(obs.latencyMs) && obs.latencyMs >= 0) {
      this.#latencySum += obs.latencyMs;
      this.#latencyCount += 1;
    }
    if (obs.ttfbMs !== undefined && Number.isFinite(obs.ttfbMs) && obs.ttfbMs >= 0) {
      this.#ttfbSum += obs.ttfbMs;
      this.#ttfbCount += 1;
    }
    const extra = Math.floor(nonNegative(obs.failoverAttempts));
    if (extra > 0) {
      const fkey = `${provider}\u0000${model}`;
      this.#failovers.set(fkey, (this.#failovers.get(fkey) ?? 0) + extra);
      if (!this.#failoverLabels.has(fkey)) this.#failoverLabels.set(fkey, { provider, model });
    }
  }

  /**
   * Record the token counters of one captured turn. Called at capture
   * completion (non-streaming parse done / stream fully pumped), never on
   * the request path.
   */
  observeTokens(
    obs: Pick<
      MetricsObservation,
      | "provider"
      | "model"
      | "keyLabel"
      | "tier"
      | "inputTokens"
      | "outputTokens"
      | "cacheReadTokens"
      | "thinkingTokens"
    >,
  ): void {
    const { provider, model } = this.#admitModel(
      sanitizeLabel(obs.provider),
      sanitizeLabel(obs.model),
    );
    const { keyLabel, tier } = this.#admitKeyTier(
      sanitizeLabel(obs.keyLabel),
      sanitizeLabel(obs.tier, "direct"),
    );
    const key = `${provider}\u0000${model}\u0000${keyLabel}\u0000${tier}`;
    let counters = this.#tokens.get(key);
    if (counters === undefined) {
      counters = { input: 0, output: 0, cacheRead: 0, thinking: 0 };
      this.#tokens.set(key, counters);
      this.#tokenLabels.set(key, { provider, model, keyLabel, tier });
    }
    counters.input += nonNegative(obs.inputTokens);
    counters.output += nonNegative(obs.outputTokens);
    counters.cacheRead += nonNegative(obs.cacheReadTokens);
    counters.thinking += nonNegative(obs.thinkingTokens);
  }

  /** Record a whole captured turn in one call (request + tokens + latency). */
  observeTurn(obs: MetricsObservation): void {
    this.observeRequest(obs);
    this.observeTokens(obs);
  }

  /**
   * Record one token-optimizer pruning pass. GLOBAL counters (no labels): the
   * optimizer runs BEFORE routing resolves the serving provider/model, so the
   * only honest label would be the requested tier id — which would reintroduce
   * unbounded client-controlled cardinality. Bytes = bytesBefore - bytesAfter.
   */
  observeContextPruned(stats: { bytesBefore: number; bytesAfter: number }): void {
    const before = nonNegative(stats.bytesBefore);
    const after = nonNegative(stats.bytesAfter);
    if (before > after) this.#contextPrunedBytes += before - after;
    this.#contextPrunedTurns += 1;
  }

  /** Render the Prometheus text exposition format (HELP/TYPE + samples). */
  render(cooldownKeys = 0): string {
    const lines: string[] = [];
    lines.push(
      "# HELP ccpp_requests_total Inference requests completed, by provider, served model, HTTP status, key label and tier.",
    );
    lines.push("# TYPE ccpp_requests_total counter");
    for (const [key, value] of this.#requests) {
      const l = this.#requestLabels.get(key);
      if (!l) continue;
      lines.push(
        `ccpp_requests_total{provider="${escapeLabelValue(l.provider)}",model="${escapeLabelValue(l.model)}",status="${l.status}",key_label="${escapeLabelValue(l.keyLabel)}",tier="${escapeLabelValue(l.tier)}"} ${value}`,
      );
    }

    const tokenFamilies: readonly {
      name: string;
      help: string;
      pick: (c: TokenCounters) => number;
    }[] = [
      {
        name: "ccpp_tokens_input_total",
        help: "Input tokens reported by upstreams, by provider, served model, key label and tier.",
        pick: (c) => c.input,
      },
      {
        name: "ccpp_tokens_output_total",
        help: "Output tokens reported by upstreams, by provider, served model, key label and tier.",
        pick: (c) => c.output,
      },
      {
        name: "ccpp_tokens_cache_read_total",
        help: "Cache-read input tokens reported by upstreams, by provider, model, key label and tier.",
        pick: (c) => c.cacheRead,
      },
      {
        name: "ccpp_tokens_thinking_total",
        help: "Thinking/reasoning tokens reported by upstreams (output_tokens_details.thinking_tokens), by provider, model, key label and tier.",
        pick: (c) => c.thinking,
      },
    ];
    for (const family of tokenFamilies) {
      lines.push(`# HELP ${family.name} ${family.help}`);
      lines.push(`# TYPE ${family.name} counter`);
      for (const [key, counters] of this.#tokens) {
        const l = this.#tokenLabels.get(key);
        if (!l) continue;
        lines.push(
          `${family.name}{provider="${escapeLabelValue(l.provider)}",model="${escapeLabelValue(l.model)}",key_label="${escapeLabelValue(l.keyLabel)}",tier="${escapeLabelValue(l.tier)}"} ${family.pick(counters)}`,
        );
      }
    }

    lines.push(
      "# HELP ccpp_request_latency_ms_sum Inference latency in milliseconds (request receipt to response completion; sum over observations with known latency).",
    );
    lines.push("# TYPE ccpp_request_latency_ms_sum counter");
    lines.push(`ccpp_request_latency_ms_sum ${this.#latencySum}`);
    lines.push(
      "# HELP ccpp_request_latency_ms_count Inference latency observations with known latency.",
    );
    lines.push("# TYPE ccpp_request_latency_ms_count counter");
    lines.push(`ccpp_request_latency_ms_count ${this.#latencyCount}`);

    lines.push(
      "# HELP ccpp_ttfb_ms_sum Time to first response body chunk in milliseconds (sum over observations with known TTFB).",
    );
    lines.push("# TYPE ccpp_ttfb_ms_sum counter");
    lines.push(`ccpp_ttfb_ms_sum ${this.#ttfbSum}`);
    lines.push("# HELP ccpp_ttfb_ms_count TTFB observations with known TTFB.");
    lines.push("# TYPE ccpp_ttfb_ms_count counter");
    lines.push(`ccpp_ttfb_ms_count ${this.#ttfbCount}`);

    lines.push(
      "# HELP ccpp_failover_attempts_total Failover attempts beyond the first attempt, by provider and served model.",
    );
    lines.push("# TYPE ccpp_failover_attempts_total counter");
    for (const [key, value] of this.#failovers) {
      const l = this.#failoverLabels.get(key);
      if (!l) continue;
      lines.push(
        `ccpp_failover_attempts_total{provider="${escapeLabelValue(l.provider)}",model="${escapeLabelValue(l.model)}"} ${value}`,
      );
    }

    const cooldown = Math.floor(nonNegative(cooldownKeys));
    lines.push(
      "# HELP ccpp_cooldown_keys Credential-pool keys currently benched by a 429 cooldown.",
    );
    lines.push("# TYPE ccpp_cooldown_keys gauge");
    lines.push(`ccpp_cooldown_keys ${cooldown}`);

    lines.push(
      "# HELP ccpp_context_pruned_bytes_total Bytes elided from old context by the token optimizer.",
    );
    lines.push("# TYPE ccpp_context_pruned_bytes_total counter");
    lines.push(`ccpp_context_pruned_bytes_total ${this.#contextPrunedBytes}`);
    lines.push(
      "# HELP ccpp_context_pruned_total Requests where the token optimizer pruned old context.",
    );
    lines.push("# TYPE ccpp_context_pruned_total counter");
    lines.push(`ccpp_context_pruned_total ${this.#contextPrunedTurns}`);

    return `${lines.join("\n")}\n`;
  }
}

/** The process-wide registry the server + capture seams record into. */
export const metricsRegistry = new MetricsRegistry();

/** Zero the process-wide registry (tests only). */
export function resetMetricsRegistryForTests(): void {
  metricsRegistry.reset();
}
