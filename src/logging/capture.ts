/**
 * Capture helpers that turn a proxy Response into a TurnRecord for the LogStore.
 *
 * All paths produce Anthropic-shaped output (either a JSON message body or an
 * Anthropic SSE stream), so capture works uniformly in Anthropic terms:
 *   - Non-streaming: parse the JSON body; extract content, stop_reason, usage.
 *   - Streaming: tee the SSE stream — one branch relays to the client
 *     unchanged, the other accumulates events to reconstruct the assistant
 *     content, final stop_reason, and token usage.
 *
 * Capture is best-effort and never blocks or alters the client response. Body
 * accumulation is additionally BOUNDED so a burst of large turns cannot grow the
 * process without limit: a per-turn byte cap clips one turn's body
 * (`body_state: "truncated"`) and a process-wide in-flight byte budget shared by
 * every concurrent capture sheds the body of new turns (`body_state: "shed"`)
 * while their metadata is still recorded. Only the tee'd log branch is ever
 * dropped — the client stream is never affected. A stream CUT EARLY (client
 * disconnect, capture timeout) likewise records `body_state: "truncated"`, so a
 * partial payload is never indistinguishable from a complete one.
 */
import { DEFAULT_LOG_IN_FLIGHT_BUDGET_BYTES, DEFAULT_LOG_MAX_TURN_BYTES } from "../config.ts";
import { coerceToolInput, isCustomTool } from "../paths/relay.ts";
import type { LogStore } from "./log-store.ts";
import type {
  BodyState,
  PromptSurface,
  TurnOptimizerStats,
  TurnRecord,
  TurnTelemetry,
} from "./log-types.ts";
import { errorMessage, logger } from "./logger.ts";

/**
 * Summarize a request's `tools` array into a ToolTrace: which tools were
 * forwarded (custom, with a real schema) and which were dropped (Anthropic
 * server-tools with no `input_schema`). Returns undefined when no tools were
 * offered, so the field is omitted from the record. Tolerant of untrusted
 * shapes — anything that isn't a well-formed tool object is ignored.
 */
export function summarizeTools(tools: unknown): ToolTrace | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const customTools: string[] = [];
  const droppedServerTools: { name: string; type: string | undefined }[] = [];
  for (const t of tools) {
    if (typeof t !== "object" || t === null) continue;
    const tool = t as { name?: unknown; type?: unknown; input_schema?: unknown };
    const name = typeof tool.name === "string" ? tool.name : "(unnamed)";
    if (isCustomTool(tool)) {
      customTools.push(name);
    } else {
      droppedServerTools.push({
        name,
        type: typeof tool.type === "string" ? tool.type : undefined,
      });
    }
  }
  return { customTools, droppedServerTools };
}

/**
 * Run a detached best-effort task, swallowing any rejection with a diagnostic.
 *
 * The capture tasks already wrap their body in try/catch, but attaching a
 * terminal `.catch` here is defense-in-depth: if a future edit adds an `await`
 * *before* the inner try (e.g. before `getReader()`), it would otherwise become
 * an unhandled promise rejection. Capture is never allowed to crash the process.
 */
function runDetached(task: () => Promise<void>, label: string): void {
  task().catch((err) => {
    logger.warn(`log capture task rejected (${label})`, { message: errorMessage(err) });
  });
}

/**
 * Swallow a best-effort cancel's rejection. A `ReadableStreamDefaultReader.cancel`
 * can reject when the branch has ERRORED or when a tee tears down a source whose
 * own `cancel` throws; the capture must never surface that rejection. One shared
 * helper (instead of four inline `.catch(() => {})` arrows) keeps the swallow
 * path a single, exercised function.
 */
function swallowRejection(promise: Promise<unknown>): void {
  void promise.catch(() => {});
}

/** Context describing the request being captured. */
export interface CaptureContext {
  readonly sessionId: string;
  readonly canonicalModel: string;
  readonly invocationModel: string;
  readonly backend: string;
  readonly translationPath: string;
  readonly system: unknown;
  readonly messages: unknown;
  /**
   * Byte length of the WHOLE inbound request body (as read at the trust
   * boundary). It is a PROXY for message size: a request with huge tool schemas
   * and a small conversation trips the same threshold. When present and greater
   * than the per-turn cap, the stored turn keeps its metadata but stores
   * `messages: []` plus a `messagesOmitted` marker rather than the full
   * conversation — a single oversized request must not blow the body budget.
   */
  readonly inboundBytes?: number;
  /**
   * The full instruction-surface fingerprint (system + tool schemas + injected
   * instruction envelopes) this request ran under. Forwarded verbatim onto the
   * {@link TurnRecord} so the turn links to the exact prompt version; when
   * absent, LogStore falls back to the system-only version. Accepts a deferred
   * thunk so the caller can keep the ~244 KB canonical serialization off the
   * request/TTFB path — the thunk is only invoked inside the detached capture
   * task (never synchronously on the response path).
   */
  readonly promptSurface?: PromptSurface | (() => PromptSurface);
  /** Tool-offer trace for the request (offered/dropped tools). Optional. */
  readonly tools?: ToolTrace;
  /**
   * LABEL of the credential-pool entry that served the request
   * (VIRTUAL_MODELS.md cost attribution). The key VALUE never appears here.
   */
  readonly servingKeyLabel?: string;
  /**
   * Canonical id of the candidate that actually SERVED the turn (after any
   * failover), e.g. `deepseek.anthropic.global.deepseek-flash`. Carries the
   * provider prefix, so per-provider token reporting reads it straight from
   * the turn index instead of mapping native model ids back to providers.
   */
  readonly modelServed?: string;
  /**
   * Inbound effort the client sent (`output_config.effort`, else
   * `ccpp_reasoning_effort`), extracted at the trust boundary by the caller.
   * A short enum string only — never prompt content.
   */
  readonly effort?: string;
  /** Inbound `thinking.type` (`enabled|disabled|adaptive`), when sent. */
  readonly thinkingType?: string;
  /**
   * Token-optimizer summary of the attempt that SERVED the turn (arm,
   * triggered, outbound byte sizes, block counts), threaded from inference so
   * the writer persists it beside the turn in `turn_optimizer`. Absent when
   * the optimizer was disabled — no row is written then. Counters and one
   * enum only — never prompt content.
   */
  readonly optimizer?: TurnOptimizerStats;
  /** Failover attempts beyond the first that served this turn (metrics). */
  readonly failoverAttempts?: number;
  readonly requestedAt: string;
}

/**
 * A summary of the tools a client offered in a request, split by whether the
 * proxy could forward them. Server-tools (Anthropic built-ins with no
 * `input_schema`, e.g. "bash_20250825") are dropped on the Converse/Mantle
 * paths and listed under `droppedServerTools` — a ready-made catalog of which
 * built-ins would need MCP equivalents for non-Anthropic backends.
 */
export interface ToolTrace {
  /** Custom tools forwarded to the backend (name only; schemas can be large). */
  readonly customTools: string[];
  /** Anthropic server-tools dropped on this path: `{ name, type }`. */
  readonly droppedServerTools: { name: string; type: string | undefined }[];
}

/** Anthropic-wire `usage` object (superset of the fields we extract). */
export interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens_details?: { thinking_tokens?: number; reasoning_tokens?: number };
  reasoning_tokens?: number;
  thinking_tokens?: number;
}

/** Anthropic-wire message body (non-streaming JSON response). */
export interface AnthropicMessageBody {
  content?: unknown;
  stop_reason?: string | null;
  usage?: AnthropicUsage;
}

/** Token fields extracted from one Anthropic-wire `usage` object. */
export interface ExtractedUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly thinkingTokens?: number;
}

/** Finite, non-negative number coercion for usage counters; undefined otherwise. */
function usageNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Extract the token counters from an Anthropic-wire `usage` object. Shared by
 * non-streaming turn capture and the always-on metadata observer so both read
 * the exact same fields (incl. `cache_creation_input_tokens`, newly extracted).
 */
export function extractUsage(usage: unknown): ExtractedUsage {
  if (typeof usage !== "object" || usage === null) return {};
  const u = usage as Record<string, unknown>;
  const inputTokens = usageNumber(u.input_tokens);
  const outputTokens = usageNumber(u.output_tokens);
  const cacheReadTokens = usageNumber(u.cache_read_input_tokens);
  const cacheCreationTokens = usageNumber(u.cache_creation_input_tokens);
  const thinkingTokens = extractThinkingTokens(usage);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
  };
}

/** Bound a telemetry enum string (effort/thinking type) to a short safe token. */
function telemetryEnum(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const cleaned = v.trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Extract the inbound effort/thinking enums from a parsed request body:
 * `output_config.effort` first, else the `ccpp_reasoning_effort` extension;
 * `thinking.type` for the thinking mode. Best-effort — absent/garbled fields
 * yield undefined. Exported for the dispatchers + tests.
 */
export function extractRequestTelemetry(body: unknown): {
  effort?: string;
  thinkingType?: string;
} {
  if (typeof body !== "object" || body === null) return {};
  const record = body as Record<string, unknown>;
  const outputConfig =
    typeof record.output_config === "object" && record.output_config !== null
      ? (record.output_config as Record<string, unknown>)
      : undefined;
  const thinking =
    typeof record.thinking === "object" && record.thinking !== null
      ? (record.thinking as Record<string, unknown>)
      : undefined;
  const effort = telemetryEnum(outputConfig?.effort) ?? telemetryEnum(record.ccpp_reasoning_effort);
  const thinkingType = telemetryEnum(thinking?.type);
  return {
    ...(effort !== undefined ? { effort } : {}),
    ...(thinkingType !== undefined ? { thinkingType } : {}),
  };
}

/**
 * Thinking/reasoning tokens from an Anthropic-wire `usage` object: primarily
 * `output_tokens_details.thinking_tokens` (Meta/DeepSeek native wire), with
 * `reasoning_tokens` spellings as best-effort fallbacks for IR-shaped usage.
 * Undefined when the upstream reported none (0 is a real, reportable value
 * and is preserved).
 */
export function extractThinkingTokens(usage: unknown): number | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  const details =
    typeof u.output_tokens_details === "object" && u.output_tokens_details !== null
      ? (u.output_tokens_details as Record<string, unknown>)
      : undefined;
  for (const candidate of [
    details?.thinking_tokens,
    details?.reasoning_tokens,
    u.reasoning_tokens,
    u.thinking_tokens,
  ]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
      return Math.floor(candidate);
    }
  }
  return undefined;
}

/**
 * Assemble the {@link TurnTelemetry} for one captured turn. `toolUseCount` is
 * always known at capture time (0 when the assistant emitted no tool_use), so
 * it is always set; the other fields appear only when actually observed.
 * Returns undefined when there is nothing worth persisting (defensive — the
 * count normally guarantees an object).
 */
function buildTelemetry(
  ctx: CaptureContext,
  thinkingTokens: number | undefined,
  toolUseCount: number,
): TurnTelemetry {
  const effort = telemetryEnum(ctx.effort);
  const thinkingType = telemetryEnum(ctx.thinkingType);
  return {
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(thinkingType !== undefined ? { thinkingType } : {}),
    toolUseCount,
  };
}

/**
 * Wall-clock milliseconds from the inbound request to the recorded response. Both
 * timestamps already ride on the turn, so this only derives the delta; it yields
 * undefined rather than NaN or a negative when a timestamp is unusable.
 */
function latencyBetween(requestedAt: string, respondedAt: string): number | undefined {
  const start = Date.parse(requestedAt);
  const end = Date.parse(respondedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  return Math.max(0, end - start);
}

/* ===================== bounded body capture ===================== */

/** UTF-8 byte length of a string — the unit the body caps are expressed in. */
function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** Positive-integer coercion; undefined for anything else (never throws). */
function positiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

/**
 * Live capture counters + the current limits — for hermetic tests and for a
 * viewer/status surface. `bytesInFlight` is the reservation currently held by
 * in-progress captures; the two counters are cumulative since process start.
 */
export interface CaptureCounters {
  /** Bytes currently reserved by in-progress captures (shared budget). */
  readonly bytesInFlight: number;
  /** Turns whose body was dropped because the global budget was exhausted. */
  readonly turnsShed: number;
  /** Turns whose body was clipped to the per-turn cap. */
  readonly turnsTruncated: number;
  /** Current per-turn body cap (bytes). */
  readonly maxTurnBytes: number;
  /** Current global in-flight body budget (bytes). */
  readonly inFlightBudgetBytes: number;
}

/**
 * Shared, process-wide accounting for captured body bytes.
 *
 * Capture is bounded on two axes so a burst of large turns can never grow the
 * process without limit:
 *   - a PER-TURN cap (`maxTurnBytes`): a single turn's body beyond it is clipped
 *     and recorded `body_state: "truncated"`;
 *   - a GLOBAL in-flight budget (`inFlightBudgetBytes`) shared across all
 *     concurrent captures: once reserved bytes reach it, NEW turns shed their
 *     body (`body_state: "shed"`) while their metadata is still recorded.
 *
 * Only the log branch touches this; the client response is never affected.
 * `journal`/disk is irrelevant here — this is pure in-memory admission control.
 */
export class CaptureBudget {
  private maxTurn = DEFAULT_LOG_MAX_TURN_BYTES;
  private budget = DEFAULT_LOG_IN_FLIGHT_BUDGET_BYTES;
  private bytes = 0;
  private shedCount = 0;
  private truncatedCount = 0;

  constructor(
    maxTurnBytes: number = DEFAULT_LOG_MAX_TURN_BYTES,
    inFlightBudgetBytes: number = DEFAULT_LOG_IN_FLIGHT_BUDGET_BYTES,
  ) {
    this.maxTurn = positiveInt(maxTurnBytes) ?? DEFAULT_LOG_MAX_TURN_BYTES;
    this.budget = positiveInt(inFlightBudgetBytes) ?? DEFAULT_LOG_IN_FLIGHT_BUDGET_BYTES;
  }

  get maxTurnBytes(): number {
    return this.maxTurn;
  }

  get inFlightBudgetBytes(): number {
    return this.budget;
  }

  /** Bytes available before the global in-flight budget is exhausted. */
  freeBytes(): number {
    return this.budget - this.bytes;
  }

  /** Reserve `n` bytes; returns false (leaving the accounting unchanged) when it
   *  would exceed the global budget. */
  reserve(n: number): boolean {
    if (n <= 0) return true;
    if (this.bytes + n > this.budget) return false;
    this.bytes += n;
    return true;
  }

  /** Release `n` previously reserved bytes (saturating at zero). */
  release(n: number): void {
    if (n > 0) this.bytes = Math.max(0, this.bytes - n);
  }

  noteShed(): void {
    this.shedCount += 1;
  }

  noteTruncated(): void {
    this.truncatedCount += 1;
  }

  /** Apply new limits (idempotent); non-positive/absent values are ignored. */
  configure(limits: { maxTurnBytes?: number; inFlightBudgetBytes?: number }): void {
    const maxTurnBytes = positiveInt(limits.maxTurnBytes);
    const inFlightBudgetBytes = positiveInt(limits.inFlightBudgetBytes);
    if (maxTurnBytes !== undefined) this.maxTurn = maxTurnBytes;
    if (inFlightBudgetBytes !== undefined) this.budget = inFlightBudgetBytes;
  }

  /** Zero the in-flight accounting and counters (tests / hot-reload). */
  reset(): void {
    this.bytes = 0;
    this.shedCount = 0;
    this.truncatedCount = 0;
  }

  snapshot(): CaptureCounters {
    return {
      bytesInFlight: this.bytes,
      turnsShed: this.shedCount,
      turnsTruncated: this.truncatedCount,
      maxTurnBytes: this.maxTurn,
      inFlightBudgetBytes: this.budget,
    };
  }
}

/** The process-wide budget shared by every concurrent capture. */
const sharedCaptureBudget = new CaptureBudget();

/** Apply resolved `logging.*` limits to the shared budget (idempotent). */
export function configureCaptureBudget(limits: {
  maxTurnBytes?: number;
  inFlightBudgetBytes?: number;
}): void {
  sharedCaptureBudget.configure(limits);
}

/** Live capture counters + current limits (for tests and the log viewer). */
export function captureCounters(): CaptureCounters {
  return sharedCaptureBudget.snapshot();
}

/** Zero the shared budget's in-flight bytes and counters (tests). */
export function resetCaptureBudget(): void {
  sharedCaptureBudget.reset();
}

/**
 * Resolve the capture budget for a store. A store that already carries the
 * resolved logging limits (`maxTurnBytes` / `inFlightBudgetBytes`) wins — those
 * come from config and may be tuned per deployment; otherwise the shared
 * budget's defaults (the same config defaults) apply. The budget is
 * process-wide so its in-flight accounting spans ALL concurrent captures.
 */
export function captureBudgetFor(store: LogStore): CaptureBudget {
  const source = store as unknown as {
    maxTurnBytes?: unknown;
    inFlightBudgetBytes?: unknown;
  };
  const maxTurnBytes = positiveInt(source.maxTurnBytes);
  const inFlightBudgetBytes = positiveInt(source.inFlightBudgetBytes);
  if (maxTurnBytes !== undefined || inFlightBudgetBytes !== undefined) {
    sharedCaptureBudget.configure({
      ...(maxTurnBytes !== undefined ? { maxTurnBytes } : {}),
      ...(inFlightBudgetBytes !== undefined ? { inFlightBudgetBytes } : {}),
    });
  }
  return sharedCaptureBudget;
}

/**
 * Per-turn body meter. Draws from a shared {@link CaptureBudget}, clipping this
 * turn at the per-turn cap and shedding its body when the global budget is
 * exhausted. Bulk content is accumulated only while `active`; metadata (token
 * usage, stop reason, tool-call names) is tracked by the caller regardless, so a
 * shed or truncated turn still yields a complete index row.
 */
class BodyCapture {
  private state: BodyState = "full";
  private reserved = 0;

  constructor(private readonly budget: CaptureBudget) {
    // Admission happens at capture start: once the shared budget is exhausted,
    // this turn's body is shed (metadata still flows).
    if (budget.freeBytes() <= 0) this.markShed();
  }

  get maxTurnBytes(): number {
    return this.budget.maxTurnBytes;
  }

  get bodyState(): BodyState {
    return this.state;
  }

  get shed(): boolean {
    return this.state === "shed";
  }

  get truncated(): boolean {
    return this.state === "truncated";
  }

  /** True while more bulk content may still be accepted (state is "full"). */
  get accepting(): boolean {
    return this.state === "full";
  }

  /** Reserve `bytes` of bulk body content; false once no more may be accepted. */
  accept(bytes: number): boolean {
    if (this.state !== "full") return false;
    if (this.reserved + bytes > this.budget.maxTurnBytes) {
      this.truncate();
      return false;
    }
    if (!this.budget.reserve(bytes)) {
      this.markShed();
      return false;
    }
    this.reserved += bytes;
    return true;
  }

  /** Mark this turn's body clipped at the per-turn cap (once). */
  truncate(): void {
    if (this.state !== "full") return;
    this.state = "truncated";
    this.budget.noteTruncated();
  }

  private markShed(): void {
    if (this.state === "shed") return;
    this.state = "shed";
    this.budget.noteShed();
    // A shed body is not kept: return any reservation to the shared budget.
    this.budget.release(this.reserved);
    this.reserved = 0;
  }

  /** Release this turn's reservation (once the turn is handed off / abandoned). */
  dispose(): void {
    this.budget.release(this.reserved);
    this.reserved = 0;
  }
}

/** Tool-call NAMES (in call order) from a reconstructed content array. */
function extractToolCallNames(content: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "tool_use") {
      const name = (block as { name?: unknown }).name;
      names.push(typeof name === "string" ? name : "(unnamed)");
    }
  }
  return names;
}

/**
 * Reserve for the NON-content envelope of a stored turn record (session/model
 * ids, timestamps, usage, stop reason, tool names, JSON keys). The writer sheds
 * a body whose WHOLE encoded record exceeds `maxTurnBytes`, so capture must
 * leave this headroom when sizing `messages` + `responseContent` together —
 * otherwise a response that fits on its own is shed whole because the envelope
 * tipped the combined record over the cap.
 */
const TURN_ENVELOPE_BYTES = 1024;

/**
 * The `messages` (and optional `messagesOmitted`) fields for a turn record,
 * sized TOGETHER with the already-clipped response so a fitting response is not
 * shed whole by the writer's whole-record cap.
 *
 * The inbound `messages` array is OMITTED — stored as `[]` with a marker — when
 * either:
 *   - the WHOLE request body exceeded the per-turn cap (`inboundBytes`, a proxy
 *     for message size: a request with huge tool schemas and a small
 *     conversation trips the same threshold); or
 *   - the conversation + response + envelope would exceed the cap together, in
 *     which case the CONVERSATION (the less valuable half) is dropped so the
 *     response survives.
 *
 * The rest of the record (usage, stop reason, tool calls, response content) is
 * unaffected, and `bodyState` is deliberately untouched — it describes the
 * RESPONSE capture, a different axis.
 */
function messagesFieldsFor(
  ctx: CaptureContext,
  responseBytes: number,
  limitBytes: number,
): Pick<TurnRecord, "messages" | "messagesOmitted"> {
  const inboundBytes = ctx.inboundBytes;
  if (inboundBytes !== undefined && inboundBytes > limitBytes) {
    return { messages: [], messagesOmitted: { inboundBytes, limitBytes } };
  }
  const messagesBytes = utf8Bytes(JSON.stringify(ctx.messages));
  if (messagesBytes + responseBytes + TURN_ENVELOPE_BYTES > limitBytes) {
    return { messages: [], messagesOmitted: { inboundBytes: messagesBytes, limitBytes } };
  }
  return { messages: ctx.messages };
}

/**
 * Per-content-block JSON byte sizes, computed ONCE. Sizing a non-streaming body
 * this way lets both the whole-array fit check and the clipped-array size come
 * from arithmetic — no throwaway `JSON.stringify` of the entire array.
 */
function contentBlockSizes(content: readonly unknown[]): number[] {
  return content.map((block) => utf8Bytes(JSON.stringify(block)));
}

/** Exact JSON byte length of a block array given its serialized block sizes:
 *  `[` + blocks joined by `,` + `]` (2 bytes when empty). */
function arrayBytes(sizes: readonly number[]): number {
  if (sizes.length === 0) return 2; // "[]"
  let total = 2 + (sizes.length - 1); // brackets + N-1 separators
  for (const size of sizes) total += size;
  return total;
}

/**
 * Keep whole content blocks until adding the next would exceed `maxBytes` — a
 * faithful clip of an oversized non-streaming body (blocks are the smallest unit
 * that stays individually JSON-valid; the result is still a valid block array).
 * Reuses the sizes from {@link contentBlockSizes} so a block is serialized once,
 * never again for the clip. Returns the kept blocks AND their EXACT JSON byte
 * size (for the budget reservation): the fit check uses the true array size,
 * while the clip point keeps the prior block-at-a-time rule so the truncation
 * boundary is byte-for-byte unchanged.
 */
function clipBlocks(
  content: readonly unknown[],
  sizes: readonly number[],
  maxBytes: number,
): { blocks: unknown[]; bytes: number } {
  const out: unknown[] = [];
  const keptSizes: number[] = [];
  let bytes = 2; // the enclosing "[]"
  for (let i = 0; i < content.length; i++) {
    const size = sizes[i] ?? 0;
    // The FIRST block adds just its size (the brackets are already counted);
    // every later block adds a separating comma before it. Over-counting the
    // first block's comma would drop a block that fits the cap EXACTLY.
    const add = keptSizes.length === 0 ? size : size + 1;
    if (bytes + add > maxBytes) break;
    out.push(content[i]);
    keptSizes.push(size);
    bytes += add;
  }
  return { blocks: out, bytes: arrayBytes(keptSizes) };
}

/** The bounded-capture decision for one non-streaming body's content array. */
export interface ContentCapturePlan {
  /** EXACT JSON byte size of the blocks to store (for the shared-budget reservation). */
  readonly bytes: number;
  /** Blocks to keep — all of them, or a whole-block clip of the front of the array. */
  readonly stored: unknown[];
  /** True when the cap forced one or more trailing blocks to be dropped. */
  readonly truncated: boolean;
}

/**
 * Decide how much of a non-streaming response's content array fits the per-turn
 * cap, sizing the array by summing per-block JSON sizes ONCE (no throwaway
 * `JSON.stringify` of the whole body). The exact fit boundary is preserved: the
 * array is kept whole when its true JSON size is within the cap, and clipped
 * block-by-block only when it is not. Extracted so the byte-exact sizing is
 * directly testable, independent of the writer's own whole-payload cap.
 */
export function planContentCapture(
  content: readonly unknown[],
  maxBytes: number,
): ContentCapturePlan {
  const sizes = contentBlockSizes(content);
  const full = arrayBytes(sizes);
  if (full <= maxBytes) {
    return { bytes: full, stored: content as unknown[], truncated: false };
  }
  const clipped = clipBlocks(content, sizes, maxBytes);
  return { bytes: clipped.bytes, stored: clipped.blocks, truncated: true };
}

/* ===================== response capture ===================== */

/**
 * Resolve a {@link CaptureContext.promptSurface} to a concrete
 * {@link PromptSurface}. A deferred thunk is invoked here — the caller passes a
 * thunk precisely so this (possibly expensive) canonicalization happens inside
 * the detached capture task, not on the response path.
 */
export function resolveCapturePromptSurface(
  surface: PromptSurface | (() => PromptSurface) | undefined,
): PromptSurface | undefined {
  if (surface === undefined) return undefined;
  return typeof surface === "function" ? surface() : surface;
}

/** Build and store a turn record from a non-streaming Anthropic response body. */
async function captureNonStreaming(
  store: LogStore,
  ctx: CaptureContext,
  systemHash: string | null,
  body: AnthropicMessageBody,
  budget: CaptureBudget,
): Promise<void> {
  const content: unknown[] = Array.isArray(body.content) ? (body.content as unknown[]) : [];
  // Metadata (tool-call names) is extracted BEFORE any body decision, so it
  // survives a shed/truncated body.
  const toolCalls = extractToolCallNames(content);
  const meter = new BodyCapture(budget);
  const promptSurface = resolveCapturePromptSurface(ctx.promptSurface);
  const extracted = extractUsage(body.usage);
  let stored: unknown[] = [];
  let messages: Pick<TurnRecord, "messages" | "messagesOmitted"> = {
    messages: ctx.messages,
  };
  try {
    if (!meter.shed) {
      // Size the content ONCE (per-block JSON sums) and reuse it for the clip —
      // the whole body is never serialized just to be sized, and the byte
      // thresholds are unchanged. The response is clipped against the per-turn
      // cap; whether the conversation can ride along is decided by
      // messagesFieldsFor against the SAME cap (envelope headroom reserved).
      const plan = planContentCapture(content, meter.maxTurnBytes);
      if (meter.accept(plan.bytes)) {
        stored = plan.stored;
        if (plan.truncated) meter.truncate();
        messages = messagesFieldsFor(ctx, plan.bytes, meter.maxTurnBytes);
      }
    }
    const respondedAt = new Date().toISOString();
    const latencyMs = latencyBetween(ctx.requestedAt, respondedAt);
    const turn: TurnRecord = {
      sessionId: ctx.sessionId,
      canonicalModel: ctx.canonicalModel,
      invocationModel: ctx.invocationModel,
      backend: ctx.backend,
      translationPath: ctx.translationPath,
      streamed: false,
      systemHash,
      ...messages,
      ...(promptSurface ? { promptSurface } : {}),
      ...(ctx.tools ? { tools: ctx.tools } : {}),
      ...(ctx.servingKeyLabel ? { servingKeyLabel: ctx.servingKeyLabel } : {}),
      ...(ctx.modelServed ? { modelServed: ctx.modelServed } : {}),
      responseContent: stored,
      stopReason: body.stop_reason ?? null,
      usage: {
        inputTokens: extracted.inputTokens ?? 0,
        outputTokens: extracted.outputTokens ?? 0,
        ...(extracted.cacheCreationTokens !== undefined
          ? { cacheCreationTokens: extracted.cacheCreationTokens }
          : {}),
      },
      ...(extracted.cacheReadTokens !== undefined
        ? { cacheReadTokens: extracted.cacheReadTokens }
        : {}),
      telemetry: buildTelemetry(ctx, extracted.thinkingTokens, toolCalls.length),
      ...(ctx.optimizer ? { optimizer: ctx.optimizer } : {}),
      toolCalls,
      bodyState: meter.bodyState,
      requestedAt: ctx.requestedAt,
      respondedAt,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
    };
    await store.recordTurn(turn);
  } finally {
    meter.dispose();
  }
}

/**
 * Record a non-streaming turn for a parsed Anthropic message body. Records the
 * system prompt (deduped) then the turn; used by `captureTurn` and by the
 * unified response observer (which parses the body once for both turn capture
 * and request metadata — no second tee).
 */
export async function recordCapturedJsonTurn(
  store: LogStore,
  ctx: CaptureContext,
  body: AnthropicMessageBody,
  budget: CaptureBudget,
): Promise<void> {
  const systemHash = await store.recordSystemPrompt(ctx.system);
  await captureNonStreaming(store, ctx, systemHash, body, budget);
}

/**
 * The streaming log-capture branch is a best-effort FOLLOWER of the client
 * branch (PC8): it is cancelled promptly when the client branch is cancelled
 * (see `captureStreaming`) or on client disconnect. An IDLE backstop
 * (`LoggingConfig.captureTimeoutMs`, threaded via `LogStore.captureTimeoutMs`)
 * only caps a hung upstream that stops producing data while its client branch
 * never ends.
 */

/**
 * Lightweight Anthropic usage/stop-reason state fed by decoded SSE events.
 * Every token field stays `null` until the upstream actually reports it (null
 * is distinct from a reported zero). `applyEvent` is shared by the full turn
 * accumulator and the metadata-only `StreamUsageAccumulator`, so the always-on
 * observer and turn capture read usage identically.
 */
export class UsageAccumulator {
  inputTokens: number | null = null;
  outputTokens: number | null = null;
  cacheReadTokens: number | null = null;
  cacheCreationTokens: number | null = null;
  thinkingTokens: number | null = null;
  stopReason: string | null = null;
  /**
   * True once any parsed SSE event OTHER than a synthetic `ping` frame was
   * seen. The response observer measures TTFB at the first non-ping data event
   * so proxy-injected keepalive pings (Path P keepAliveTee and the Paths C/M
   * AnthropicSseEmitter both emit `event: ping` / `{"type":"ping"}` every 5s
   * of upstream silence) never spoof the first-byte time.
   */
  hasNonPingEvent = false;

  applyEvent(ev: Record<string, unknown>): void {
    const type = ev.type as string | undefined;
    if (type !== "ping") this.hasNonPingEvent = true;
    if (type === "message_start") {
      const msg = ev.message as { usage?: unknown } | undefined;
      this.applyStartUsage(msg?.usage);
    } else if (type === "message_delta") {
      const delta = ev.delta as { stop_reason?: string | null } | undefined;
      if (delta && "stop_reason" in delta) this.stopReason = delta.stop_reason ?? null;
      this.applyDeltaUsage(ev.usage);
    }
  }

  private applyStartUsage(usage: unknown): void {
    if (typeof usage !== "object" || usage === null) return;
    const u = usage as Record<string, unknown>;
    if (typeof u.input_tokens === "number") this.inputTokens = u.input_tokens;
    if (typeof u.cache_read_input_tokens === "number") {
      this.cacheReadTokens = u.cache_read_input_tokens;
    }
    if (typeof u.cache_creation_input_tokens === "number") {
      this.cacheCreationTokens = u.cache_creation_input_tokens;
    }
    const thinking = extractThinkingTokens(usage);
    if (thinking !== undefined) this.thinkingTokens = thinking;
  }

  private applyDeltaUsage(usage: unknown): void {
    if (typeof usage !== "object" || usage === null) return;
    const u = usage as Record<string, unknown>;
    if (typeof u.output_tokens === "number") this.outputTokens = u.output_tokens;
    // Some upstreams only report input tokens at the end (OpenAI/Mantle streams).
    if (typeof u.input_tokens === "number" && u.input_tokens > 0) {
      this.inputTokens = u.input_tokens;
    }
    if (typeof u.cache_read_input_tokens === "number") {
      this.cacheReadTokens = u.cache_read_input_tokens;
    }
    if (typeof u.cache_creation_input_tokens === "number") {
      this.cacheCreationTokens = u.cache_creation_input_tokens;
    }
    const thinking = extractThinkingTokens(usage);
    if (thinking !== undefined) this.thinkingTokens = thinking;
  }
}

/** Cap on an un-terminated SSE line buffered by the metadata-only tracker. */
export const MAX_USAGE_SSE_LINE_CHARS = 1_048_576;

/**
 * Metadata-only SSE usage tracker: parses Anthropic SSE `data:` lines and
 * retains ONLY usage/stop-reason counters — never content. Used by the
 * always-on request observer when chat-turn capture is off (no body buffering,
 * bounded partial-line buffer).
 */
export class StreamUsageAccumulator {
  readonly usage = new UsageAccumulator();
  private buffer = "";
  private droppingLine = false;

  push(chunk: string): void {
    this.buffer += chunk;
    let start = 0;
    for (;;) {
      const nl = this.buffer.indexOf("\n", start);
      if (nl === -1) break;
      let end = nl;
      if (end > start && this.buffer.charCodeAt(end - 1) === 13) end--;
      const line = this.buffer.slice(start, end);
      start = nl + 1;
      if (!this.droppingLine) this.handleLine(line);
    }
    if (start > 0) {
      this.buffer = this.buffer.slice(start);
      if (this.droppingLine) this.droppingLine = false;
    }
    if (this.buffer.length > MAX_USAGE_SSE_LINE_CHARS) {
      // An un-terminated oversized line carries nothing we parse (usage events
      // are tiny); drop it and skip until its newline arrives.
      this.buffer = "";
      this.droppingLine = true;
    }
  }

  private handleLine(line: string): void {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trimStart();
    if (payload.length === 0) return;
    try {
      this.usage.applyEvent(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      // ignore non-JSON data lines
    }
  }
}

/**
 * Accumulates Anthropic SSE events to reconstruct content + usage + stop reason.
 * Fed decoded SSE text chunks; call `content()` to obtain the assembled result.
 *
 * Body accumulation is bounded by a {@link BodyCapture} (per-turn cap + the
 * shared global budget): text and tool-argument bytes stop accumulating once
 * either is hit. Token usage, stop reason and the ordered tool-call NAMES keep
 * being tracked regardless, so a truncated or shed turn still carries complete
 * metadata. `dispose()` releases the turn's budget reservation.
 */
export class AnthropicStreamAccumulator {
  private buffer = "";
  // Accumulate delta fragments in arrays and join once in content(): appending
  // to a growing string per delta is O(n^2) over a long streamed response.
  private textByIndex = new Map<number, string[]>();
  private toolByIndex = new Map<number, { id: string; name: string; json: string[] }>();
  private order: number[] = [];
  /** Tool names in call order — metadata, captured even when the body is shed. */
  readonly toolCalls: string[] = [];
  private readonly meter: BodyCapture;
  /** Set once the raw (unparsed) buffer overflows; stops all further processing. */
  private overflowed = false;
  /** UTF-8 byte length of the unparsed {@link buffer} (the cap's unit). */
  private bufferBytes = 0;
  /** Raw usage/stop-reason state (null = not reported by the upstream). */
  readonly usage = new UsageAccumulator();

  get inputTokens(): number {
    return this.usage.inputTokens ?? 0;
  }

  get outputTokens(): number {
    return this.usage.outputTokens ?? 0;
  }

  /**
   * Cached-read input tokens; only the Anthropic wire reports them. Null means
   * the upstream did not report the field at all, which is distinct from a
   * reported zero.
   */
  get cacheReadTokens(): number | null {
    return this.usage.cacheReadTokens;
  }

  /** Cache-creation input tokens (`cache_creation_input_tokens`), or null. */
  get cacheCreationTokens(): number | null {
    return this.usage.cacheCreationTokens;
  }

  /**
   * Thinking/reasoning tokens from `usage.output_tokens_details.thinking_tokens`
   * (message_start or message_delta). Null when the upstream reported none —
   * distinct from a reported zero.
   */
  get thinkingTokens(): number | null {
    return this.usage.thinkingTokens;
  }

  get stopReason(): string | null {
    return this.usage.stopReason;
  }

  constructor(budget: CaptureBudget = sharedCaptureBudget) {
    this.meter = new BodyCapture(budget);
  }

  /** This turn's body state after bounded capture: "full" | "truncated" | "shed". */
  get bodyState(): BodyState {
    return this.meter.bodyState;
  }

  /** Release this turn's budget reservation (call once the turn is handed off). */
  dispose(): void {
    this.meter.dispose();
  }

  push(chunk: string): void {
    // Once the raw buffer has overflowed, stop buffering entirely — a
    // hung/adversarial upstream must not grow memory without bound. Usage /
    // stop-reason / tool names already captured stand; the body is truncated.
    if (this.overflowed) return;
    this.buffer += chunk;
    this.bufferBytes += utf8Bytes(chunk);
    // PC10: MAX_CAPTURE counts DECODED content deltas, not the raw unparsed
    // buffer. A stream that never sends a newline (or a single giant data line)
    // would grow this.buffer without bound, so cap the raw buffer too — in
    // UTF-8 BYTES (the cap's unit; a JS string's `.length` is UTF-16 code
    // units and would under-count multi-byte content). On overflow, stop
    // buffering and mark the body truncated (best-effort — usage/stop-reason/
    // tool names captured so far stand).
    if (this.bufferBytes > this.meter.maxTurnBytes) {
      this.meter.truncate();
      this.overflowed = true;
      this.buffer = "";
      this.bufferBytes = 0;
      return;
    }
    // Read-cursor scan: advance `start` per line and slice the remainder ONCE
    // per push, instead of re-slicing the whole buffer per line (O(L^2)).
    let start = 0;
    for (;;) {
      const nl = this.buffer.indexOf("\n", start);
      if (nl === -1) break;
      let end = nl;
      if (end > start && this.buffer.charCodeAt(end - 1) === 13) end--; // strip trailing \r
      const line = this.buffer.slice(start, end);
      start = nl + 1;
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trimStart();
      if (payload.length === 0) continue;
      try {
        this.handleEvent(JSON.parse(payload) as Record<string, unknown>);
      } catch {
        // ignore non-JSON data lines
      }
    }
    if (start > 0) {
      this.buffer = this.buffer.slice(start);
      this.bufferBytes = utf8Bytes(this.buffer);
    }
  }

  private handleEvent(ev: Record<string, unknown>): void {
    this.usage.applyEvent(ev);
    const type = ev.type as string | undefined;
    if (type === "content_block_start") {
      const index = ev.index as number;
      const block = ev.content_block as { type?: string; id?: string; name?: string } | undefined;
      if (block?.type === "text") {
        this.textByIndex.set(index, []);
        this.order.push(index);
      } else if (block?.type === "tool_use") {
        this.toolByIndex.set(index, { id: block.id ?? "", name: block.name ?? "", json: [] });
        this.order.push(index);
        // Tool names are metadata (a few bytes): recorded even when shed.
        this.toolCalls.push(block.name ?? "(unnamed)");
      }
    } else if (type === "content_block_delta") {
      const index = ev.index as number;
      const delta = ev.delta as { type?: string; text?: string; partial_json?: string } | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        // Bulk content: only kept while the body meter still accepts bytes. The
        // `accepting` guard short-circuits the byte measurement itself once the
        // body is clipped or shed — otherwise `utf8Bytes` would run on every
        // remaining delta of a long stream (accept would reject them anyway).
        // Thresholds are unchanged: `accept` already returns false in that state.
        if (this.meter.accepting && this.meter.accept(utf8Bytes(delta.text))) {
          let parts = this.textByIndex.get(index);
          if (parts === undefined) {
            parts = [];
            this.textByIndex.set(index, parts);
          }
          parts.push(delta.text);
        }
      } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const t = this.toolByIndex.get(index);
        if (t && this.meter.accepting && this.meter.accept(utf8Bytes(delta.partial_json))) {
          t.json.push(delta.partial_json);
        }
      }
    }
  }

  /** Reconstruct the Anthropic content-block array from accumulated deltas. */
  content(): unknown[] {
    // A shed body is not stored at all; metadata (usage/stop/tool names) stands.
    if (this.meter.shed) return [];
    const blocks: unknown[] = [];
    for (const index of this.order) {
      const text = this.textByIndex.get(index);
      if (text !== undefined) {
        blocks.push({ type: "text", text: text.join("") });
        continue;
      }
      const tool = this.toolByIndex.get(index);
      if (tool) {
        // G10/SEC-10: logged tool_use.input is always an object; a truncated or
        // malformed argument stream degrades to {} (never a raw string).
        blocks.push({
          type: "tool_use",
          id: tool.id,
          name: tool.name,
          input: coerceToolInput(tool.json.join("")),
        });
      }
    }
    if (this.meter.truncated) {
      blocks.push({
        type: "text",
        text: `\n[capture truncated: response exceeded ${this.meter.maxTurnBytes} bytes]`,
      });
    }
    return blocks;
  }
}

/** Options for {@link recordCapturedStreamTurn}. */
export interface RecordStreamTurnOptions {
  readonly systemHash: string | null;
  readonly promptSurface: PromptSurface | undefined;
  readonly budget: CaptureBudget;
  readonly earlyTerminated: boolean;
  readonly clientCancelled: boolean;
  readonly respondedAt?: string;
}

/**
 * Build and record one streaming turn from a populated
 * {@link AnthropicStreamAccumulator}. Shared by `captureTurn` and the unified
 * request observer so a single tee feeds both turn capture and metadata.
 */
export async function recordCapturedStreamTurn(
  store: LogStore,
  ctx: CaptureContext,
  acc: AnthropicStreamAccumulator,
  opts: RecordStreamTurnOptions,
): Promise<void> {
  const respondedAt = opts.respondedAt ?? new Date().toISOString();
  const latencyMs = latencyBetween(ctx.requestedAt, respondedAt);
  // A genuine early cut (timeout / client disconnect) downgrades a body that
  // the meter still called "full" to "truncated": the accumulation stopped
  // mid-stream, so the payload is partial. A body the meter already shed or
  // clipped keeps that more specific state.
  const bodyState =
    acc.bodyState === "full" && (opts.earlyTerminated || opts.clientCancelled)
      ? "truncated"
      : acc.bodyState;
  const responseBlocks = acc.content();
  const messages =
    acc.bodyState === "shed"
      ? { messages: ctx.messages }
      : messagesFieldsFor(
          ctx,
          arrayBytes(contentBlockSizes(responseBlocks)),
          opts.budget.maxTurnBytes,
        );
  const turn: TurnRecord = {
    sessionId: ctx.sessionId,
    canonicalModel: ctx.canonicalModel,
    invocationModel: ctx.invocationModel,
    backend: ctx.backend,
    translationPath: ctx.translationPath,
    streamed: true,
    systemHash: opts.systemHash,
    ...messages,
    ...(opts.promptSurface ? { promptSurface: opts.promptSurface } : {}),
    ...(ctx.tools ? { tools: ctx.tools } : {}),
    ...(ctx.servingKeyLabel ? { servingKeyLabel: ctx.servingKeyLabel } : {}),
    ...(ctx.modelServed ? { modelServed: ctx.modelServed } : {}),
    responseContent: responseBlocks,
    stopReason: acc.stopReason,
    usage: {
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      ...(acc.cacheCreationTokens !== null ? { cacheCreationTokens: acc.cacheCreationTokens } : {}),
    },
    ...(acc.cacheReadTokens !== null ? { cacheReadTokens: acc.cacheReadTokens } : {}),
    telemetry: buildTelemetry(ctx, acc.thinkingTokens ?? undefined, acc.toolCalls.length),
    ...(ctx.optimizer ? { optimizer: ctx.optimizer } : {}),
    toolCalls: acc.toolCalls,
    bodyState,
    requestedAt: ctx.requestedAt,
    respondedAt,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
  };
  await store.recordTurn(turn);
}

/**
 * Capture a completed dispatch. Records the system prompt (deduped) and the
 * turn. Returns the Response to send to the client (unchanged for non-streaming;
 * a tee-wrapped equivalent for streaming).
 *
 * NON-BLOCKING contract: storage writes never sit on the client's response
 * path. For streaming, the tee branch records in the background. For
 * non-streaming, the response is returned immediately and the system-prompt +
 * turn are recorded in a detached, error-wrapped task (reading a clone so the
 * client body is untouched). Best-effort: any failure is logged, never thrown.
 */
export function captureTurn(
  store: LogStore,
  ctx: CaptureContext,
  response: Response,
  signal?: AbortSignal,
): Response {
  if (!store.isEnabled()) return response;
  // No turn to record — either chat-turn capture is off, or the request failed
  // and there is no response body to store. Either way the instruction surface
  // WAS used for this request, so it still belongs in the prompt library (which
  // is never subject to body retention). Nothing per-turn reaches disk.
  if (!response.ok || !store.capturesTurns()) {
    const promptSurface = resolveCapturePromptSurface(ctx.promptSurface);
    if (promptSurface) store.recordPromptSurface(promptSurface);
    return response;
  }
  const contentType = response.headers.get("content-type") ?? "";
  const budget = captureBudgetFor(store);

  if (contentType.includes("text/event-stream")) {
    return captureStreaming(store, ctx, response, signal, budget);
  }

  // Non-streaming: return the response immediately; record from a clone in the
  // background so storage-write latency is off the client's TTFB.
  const clone = response.clone();
  runDetached(async () => {
    try {
      const body = (await clone.json()) as AnthropicMessageBody;
      await recordCapturedJsonTurn(store, ctx, body, budget);
    } catch {
      // Static reason only: a JSON.parse failure message can quote a body token.
      logger.warn("log capture failed (non-streaming)", {
        session: ctx.sessionId,
        reason: "response body unreadable or invalid JSON",
      });
    }
  }, "non-streaming");
  return response;
}

/**
 * Tee the streaming response for the client immediately, and in the background
 * record the (deduped) system prompt followed by the reconstructed turn. The
 * log-branch reader lock is always released; a failure cancels the branch and
 * is swallowed with a diagnostic (best-effort).
 *
 * The detached log-branch pump is bounded two ways so it can never outlive the
 * useful request: it is cancelled when the inbound `signal` aborts (client
 * disconnect) and by an IDLE timeout (a hung upstream that produces no data for
 * `captureTimeoutMs`). Without this, a disconnected client would leave the tee'd
 * log branch pulling the upstream to completion — holding the socket open and
 * burning tokens/cost. A healthy long stream that keeps delivering data is never
 * truncated by the idle timeout.
 *
 * The client branch is built the same way regardless of shedding: bounded
 * capture only ever governs the log branch's accumulation, never what the client
 * receives.
 */
function captureStreaming(
  store: LogStore,
  ctx: CaptureContext,
  response: Response,
  signal: AbortSignal | undefined,
  budget: CaptureBudget,
): Response {
  if (!response.body) return response;
  const [clientBranch, logBranch] = response.body.tee();

  // PC8: the log branch is a FOLLOWER of the client branch. When the CLIENT
  // DISCONNECTS mid-stream, promptly cancel the log-branch read so the tee
  // doesn't keep the upstream socket alive for the slower/idle branch. A NORMAL
  // client-branch completion (end-of-stream) must NOT cancel the log branch:
  // the tee may still be delivering the final buffered events (message_delta /
  // usage), and cancelling there would record a complete body that is actually
  // truncated. `clientDone` therefore fires only on client-branch ERROR or
  // CANCEL, never on a normal close.
  //
  // `clientCancelled` distinguishes the two: it is set ONLY when the consumer
  // DISCONNECTS mid-stream (the monitored branch's `cancel` callback), never on a
  // normal end-of-stream close — so the capture can tell a partial body from a
  // complete one.
  let clientCancelled = false;
  const clientDone = new AbortController();
  const clientReader = clientBranch.getReader();
  const monitoredClientBranch = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await clientReader.read();
        if (done) {
          // Normal end-of-stream: close the relay but leave the log branch alone
          // so it drains the tee's remaining buffered events.
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        clientDone.abort(); // the upstream is gone; stop the log branch too
      }
    },
    cancel(reason) {
      clientCancelled = true; // client disconnected mid-stream
      swallowRejection(clientReader.cancel(reason));
      clientDone.abort();
    },
  });

  runDetached(async () => {
    const reader = logBranch.getReader();
    // Admit this capture against the shared budget at stream start (before any
    // await) so a burst of concurrent large streams sheds promptly.
    const acc = new AnthropicStreamAccumulator(budget);
    // Resolve the (possibly deferred) prompt surface inside the detached task —
    // never on the response path.
    const promptSurface = resolveCapturePromptSurface(ctx.promptSurface);
    // `earlyTerminated` marks a GENUINE cut: the capture timeout (hung upstream)
    // or the request-signal abort (client disconnect). It is NOT set by
    // `onClientDone`, which also fires on a normal end-of-stream. A turn cut this
    // way is recorded `body_state: "truncated"` so its (incomplete) payload is
    // not indistinguishable from a complete one.
    let earlyTerminated = false;
    // Idle-reset backstop: a hung upstream whose client branch never ends is
    // capped by the configured `captureTimeoutMs` of SILENCE, not by total wall
    // clock. The timer is re-armed after every delivered chunk, so a healthy
    // long stream (continuous data) is never truncated by the cap — only a
    // stream that goes idle for the whole window is cut.
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const armTimeout = (): void => {
      if (timeoutId !== null) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        earlyTerminated = true;
        swallowRejection(reader.cancel(new Error("log capture timed out")));
      }, store.captureTimeoutMs);
    };
    armTimeout();
    const onAbort = () => {
      earlyTerminated = true;
      swallowRejection(reader.cancel(new Error("client disconnected")));
    };
    // PC8: follow the client branch — when it is cancelled (or its read errors),
    // stop pumping the log branch. Fired by `clientDone.abort()`, which the
    // monitored branch only signals on ERROR or client CANCEL, never on a normal
    // end-of-stream (see the monitored branch above).
    const onClientDone = () => {
      swallowRejection(reader.cancel(new Error("client branch ended")));
    };
    if (clientDone.signal.aborted) onClientDone();
    else clientDone.signal.addEventListener("abort", onClientDone, { once: true });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const systemHash = await store.recordSystemPrompt(ctx.system);
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          acc.push(decoder.decode(value, { stream: true }));
          armTimeout(); // data flowed: the idle window starts over
        }
      }
      await recordCapturedStreamTurn(store, ctx, acc, {
        systemHash,
        promptSurface,
        budget,
        earlyTerminated,
        clientCancelled,
      });
    } catch (err) {
      try {
        await reader.cancel(err);
      } catch {
        // the branch was already cancelled/errored — nothing to do
      }
      logger.warn("log capture failed (streaming)", {
        session: ctx.sessionId,
        message: errorMessage(err),
      });
      return;
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (signal) signal.removeEventListener("abort", onAbort);
      clientDone.signal.removeEventListener("abort", onClientDone);
      acc.dispose();
      reader.releaseLock();
    }
  }, "streaming");

  const headers: Record<string, string> = {};
  const ct = response.headers.get("content-type");
  if (ct) headers["content-type"] = ct;
  const cc = response.headers.get("cache-control");
  if (cc) headers["cache-control"] = cc;
  return new Response(monitoredClientBranch, { status: response.status, headers });
}
