/**
 * In-memory Prometheus metrics (`GET /metrics`).
 *
 * Design (deliberately simple + reliable):
 *   - ONE process-wide registry ({@link metricsRegistry}); counters live for
 *     the process lifetime and reset on restart (no persistence — Prometheus
 *     scrapes derive rates from the monotonic counters).
 *   - Recording seams: successful captured turns are recorded at capture
 *     completion (stream end included — `capture.ts` calls
 *     {@link MetricsRegistry.observeTurn}); inference requests that never reach
 *     capture (errors, logging disabled) are recorded by the server completion
 *     hook via {@link MetricsRegistry.observeRequest}. A captured success is
 *     therefore counted exactly once (the server hook skips it).
 *   - Label sets derive ONLY from observed traffic (provider × served model
 *     × HTTP status), sanitized + length-bounded, so cardinality stays bounded
 *     by the configured models. No prompt content, keys, or session ids ever
 *     become labels.
 *   - Latency is exported as global `_sum`/`_count` pairs (no labels) —
 *     per-label histograms would multiply series by every model.
 */

const MAX_LABEL_LENGTH = 128;

/** Escape a label value per the Prometheus text exposition format. */
function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Sanitize + bound a label value; empty becomes "unknown". */
function sanitizeLabel(value: string | undefined): string {
  const raw = value ?? "";
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 32 || code === 127 ? "_" : ch;
    if (cleaned.length >= MAX_LABEL_LENGTH) break;
  }
  return cleaned.length > 0 ? cleaned : "unknown";
}

/** Finite, non-negative token/latency coercion (never NaN into a counter). */
function nonNegative(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

interface ModelKey {
  readonly provider: string;
  readonly model: string;
}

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
  /** HTTP status code of the inference response. */
  readonly status: number;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cacheReadTokens?: number | undefined;
  readonly thinkingTokens?: number | undefined;
  /** End-to-end latency in ms, when known. */
  readonly latencyMs?: number | undefined;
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
  readonly #requestLabels = new Map<string, ModelKey & { status: string }>();
  readonly #tokens = new Map<string, TokenCounters>();
  readonly #tokenLabels = new Map<string, ModelKey>();
  readonly #failovers = new Map<string, number>();
  #latencySum = 0;
  #latencyCount = 0;

  /** Zero every counter (tests). */
  reset(): void {
    this.#requests.clear();
    this.#requestLabels.clear();
    this.#tokens.clear();
    this.#tokenLabels.clear();
    this.#failovers.clear();
    this.#latencySum = 0;
    this.#latencyCount = 0;
  }

  /**
   * Record one inference request completion: `ccpp_requests_total`,
   * latency sum/count, and failover attempts beyond the first.
   */
  observeRequest(obs: MetricsObservation): void {
    const provider = sanitizeLabel(obs.provider);
    const model = sanitizeLabel(obs.model);
    const status = String(Math.floor(obs.status) || 0);
    const key = `${provider}\u0000${model}\u0000${status}`;
    this.#requests.set(key, (this.#requests.get(key) ?? 0) + 1);
    if (!this.#requestLabels.has(key)) this.#requestLabels.set(key, { provider, model, status });
    const latency = nonNegative(obs.latencyMs);
    this.#latencySum += latency;
    this.#latencyCount += 1;
    const extra = Math.floor(nonNegative(obs.failoverAttempts));
    if (extra > 0) {
      const fkey = `${provider}\u0000${model}`;
      this.#failovers.set(fkey, (this.#failovers.get(fkey) ?? 0) + extra);
      if (!this.#tokenLabels.has(fkey)) this.#tokenLabels.set(fkey, { provider, model });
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
      "provider" | "model" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "thinkingTokens"
    >,
  ): void {
    const provider = sanitizeLabel(obs.provider);
    const model = sanitizeLabel(obs.model);
    const key = `${provider}\u0000${model}`;
    let counters = this.#tokens.get(key);
    if (counters === undefined) {
      counters = { input: 0, output: 0, cacheRead: 0, thinking: 0 };
      this.#tokens.set(key, counters);
      this.#tokenLabels.set(key, { provider, model });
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

  /** Render the Prometheus text exposition format (HELP/TYPE + samples). */
  render(cooldownKeys = 0): string {
    const lines: string[] = [];
    lines.push(
      "# HELP ccpp_requests_total Inference requests completed, by provider, served model and HTTP status.",
    );
    lines.push("# TYPE ccpp_requests_total counter");
    for (const [key, value] of this.#requests) {
      const l = this.#requestLabels.get(key);
      if (!l) continue;
      lines.push(
        `ccpp_requests_total{provider="${escapeLabelValue(l.provider)}",model="${escapeLabelValue(l.model)}",status="${l.status}"} ${value}`,
      );
    }

    const tokenFamilies: readonly {
      name: string;
      help: string;
      pick: (c: TokenCounters) => number;
    }[] = [
      {
        name: "ccpp_tokens_input_total",
        help: "Input tokens reported by upstreams, by provider and served model.",
        pick: (c) => c.input,
      },
      {
        name: "ccpp_tokens_output_total",
        help: "Output tokens reported by upstreams, by provider and served model.",
        pick: (c) => c.output,
      },
      {
        name: "ccpp_tokens_cache_read_total",
        help: "Cache-read input tokens reported by upstreams.",
        pick: (c) => c.cacheRead,
      },
      {
        name: "ccpp_tokens_thinking_total",
        help: "Thinking/reasoning tokens reported by upstreams (output_tokens_details.thinking_tokens).",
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
          `${family.name}{provider="${escapeLabelValue(l.provider)}",model="${escapeLabelValue(l.model)}"} ${family.pick(counters)}`,
        );
      }
    }

    lines.push(
      "# HELP ccpp_request_latency_ms_sum End-to-end inference latency in milliseconds (sum over completed requests).",
    );
    lines.push("# TYPE ccpp_request_latency_ms_sum counter");
    lines.push(`ccpp_request_latency_ms_sum ${this.#latencySum}`);
    lines.push(
      "# HELP ccpp_request_latency_ms_count End-to-end inference latency observations (completed requests).",
    );
    lines.push("# TYPE ccpp_request_latency_ms_count counter");
    lines.push(`ccpp_request_latency_ms_count ${this.#latencyCount}`);

    lines.push(
      "# HELP ccpp_failover_attempts_total Failover attempts beyond the first attempt, by provider and served model.",
    );
    lines.push("# TYPE ccpp_failover_attempts_total counter");
    for (const [key, value] of this.#failovers) {
      const l = this.#tokenLabels.get(key);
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

    return `${lines.join("\n")}\n`;
  }
}

/** The process-wide registry the server + capture seams record into. */
export const metricsRegistry = new MetricsRegistry();

/** Zero the process-wide registry (tests only). */
export function resetMetricsRegistryForTests(): void {
  metricsRegistry.reset();
}
