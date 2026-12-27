/**
 * Threshold-triggered deterministic context pruning (opt-in via the
 * `tokenOptimization` config block; disabled by default).
 *
 * Why threshold-triggered: rewriting history on EVERY turn would change the
 * prompt prefix each request and destroy the provider prompt cache (a ~200k
 * token cached prefix is the production norm). So the inbound body is only
 * transformed when its cheap size estimate exceeds `compactAboveTokens`;
 * below the threshold the ORIGINAL body object is returned untouched (same
 * reference), leaving the cached prefix byte-stable.
 *
 * ORDERING CONTRACT (required server wiring): the body passed here MUST already
 * be MCP-normalized (`normalizeMcpContentBlocks`). MCP-connector blocks
 * (`mcp_tool_use` / `mcp_tool_result`) carry real tool input/result content
 * this optimizer must see as standard `tool_use` / `tool_result` blocks;
 * running pruning first would leave that content invisible to the char cap.
 * The caller is responsible for the order — see the server wiring notes.
 *
 * Cache-stable compaction frontier: a naive `keepRecentAssistantTurns` window
 * slides every turn — each new assistant turn re-classifies the previous
 * boundary, so the previously-compacted prefix is re-billed fresh and the cache
 * is invalidated on every crossing. Instead, when the caller supplies a
 * session id + {@link CompactionFrontierStore}, the boundary at which compaction
 * happened is FROZEN per session: later passes compact only messages before the
 * frozen frontier, so the compacted prefix stays byte-identical between
 * threshold crossings. The frozen frontier only advances (hysteresis) when the
 * un-compacted tail alone exceeds the threshold again — a controlled, rare
 * re-freeze rather than per-turn churn. Without a session id/store the behavior
 * is deterministic and stateless (the keep-window boundary), matching the
 * legacy semantics.
 *
 * When triggered, two deterministic, idempotent rewrites run over OLD turns
 * only (messages before the frontier — never the newest message, and never the
 * newest assistant turn):
 *   - `stripOldThinking`: `thinking` / `redacted_thinking` blocks are removed
 *     from old assistant messages.
 *   - `pruneOldToolResults`: an old `tool_result` whose serialized content
 *     exceeds `maxOldToolResultChars` is replaced by a compact placeholder
 *     keeping a head + tail slice plus the original byte size and a sha256
 *     prefix, so the model can tell content was elided (and how to ask for it
 *     again). Block type, `tool_use_id`, and string-vs-text-block-array shape
 *     are preserved; `tool_use` blocks and tool_use↔tool_result pairing are
 *     never touched. A content that already starts with the exact placeholder
 *     marker grammar is left alone, so running the optimizer twice is a no-op.
 *
 * Size estimate: the ONE shared ruler `estimateInputTokensFromBytes`
 * (src/failover.ts) — `ceil(utf8ByteLength(JSON.stringify(body)) / 2) × 1.1`,
 * calibrated at 2 bytes/token on production traffic (JSON/code/base64 measure
 * ~1.85–2.2, so the old `bytes / 4` prose heuristic undercounted ~2.2x) with a
 * 10% safety margin, so the threshold fires ~10% early in real tokens rather
 * than after the window is at risk. It is deliberately cheap; it only gates
 * whether pruning runs, it is not a token count. The byte length is computed
 * AT MOST ONCE per pass: the caller may pass a precomputed byte length (the
 * server already measures the inbound body at the trust boundary), and it is
 * never serialized at all when the optimizer is disabled.
 *
 * A/B experiment arm (option `arm`, hashed per session by
 * `selectOptimizerArm` in src/session-affinity.ts from
 * `tokenOptimization.experimentActiveWeight` / `experimentControlWeight`):
 * the `control` arm forwards the ORIGINAL body untouched — no pruning, no
 * frontier write — but still reports the size estimate with `triggered:
 * false`, so control turns are recorded for analysis exactly like active ones.
 * The default arm (`active`, also what every session gets with no experiment
 * or no session id) is the normal optimizer described above.
 *
 * The `maxOldToolResultChars` cap is in UTF-16 code units (JS string length);
 * placeholder slicing is surrogate-pair-safe so a multi-byte emoji is never
 * split into an invalid half.
 *
 * The input body is never mutated: when a rewrite happens a new body (with
 * new message/block objects along the changed paths only) is returned. With a
 * frontier store the pass records the frozen boundary (the only side effect).
 */
import { createHash } from "node:crypto";
import type { TokenOptimizationConfig } from "../config.ts";
import { estimateInputTokensFromBytes } from "../failover.ts";
import type { TurnOptimizerArm, TurnOptimizerStats } from "../logging/log-types.ts";
import { logger } from "../logging/logger.ts";
import type { JsonObject } from "./relay.ts";

/** Marker prefix every pruned placeholder starts with (idempotence check). */
export const PRUNED_MARKER_PREFIX = "[ccpp-pruned ";

/**
 * Exact grammar of a pruned-placeholder marker line, used for idempotence:
 * `[ccpp-pruned <bytes> bytes sha256:<8 hex>]`. A content that merely STARTS
 * with the literal prefix (a genuine tool result that happens to begin with
 * "[ccpp-pruned ") is NOT treated as already pruned.
 */
const PRUNED_MARKER_RE = /^\[ccpp-pruned \d+ bytes sha256:[0-9a-f]{8}\]/;

/** Placeholder text substituted for a thinking-only assistant message whose
 *  blocks were all stripped (an empty content array would be invalid). */
const THINKING_OMITTED_TEXT = "[reasoning omitted by ccpp token optimizer]";

/**
 * Summary of one optimizer pass — the shape persisted per turn in
 * `turn_optimizer` (counts are exact; byte sizes are JSON-utf8). Declared
 * once in log-types.ts so the optimizer and the logging spine cannot drift.
 */
export type ContextOptimizationStats = TurnOptimizerStats;

export interface ContextOptimizationResult {
  /** Transformed body, or the ORIGINAL object (same reference) when nothing changed. */
  readonly body: JsonObject;
  readonly stats: ContextOptimizationStats;
}

/**
 * Per-session compaction-frontier state. The server injects a bounded/TTL
 * implementation (see {@link createCompactionFrontierStore}) so frontiers
 * survive hot-reloads and never grow unbounded. The value is the message index
 * up to which compaction already ran for that session.
 */
export interface CompactionFrontierStore {
  get(sessionId: string): number | undefined;
  set(sessionId: string, frontier: number): void;
}

/** Options for {@link optimizeContext} (all optional — the legacy call shape still works). */
export interface ContextOptimizationOptions {
  /**
   * Precomputed JSON-utf8 byte length of `body` (the server already measured
   * it at the trust boundary). Saves the one `JSON.stringify` when the
   * optimizer is enabled. When omitted it is computed once from `body`.
   */
  readonly bytes?: number;
  /** Session identity (Claude Code's `x-claude-code-session-id`) for the frozen frontier. */
  readonly sessionId?: string;
  /** Injected frontier state; absent → deterministic stateless behavior. */
  readonly frontierStore?: CompactionFrontierStore;
  /**
   * Target-aware thinking safety: pass `false` for targets whose wire replay
   * depends on the thinking blocks (z.ai `zaiWire` reasoning_content, native
   * Anthropic passthrough). When false, `stripOldThinking` is never applied —
   * tool_result pruning still runs.
   */
  readonly stripThinking?: boolean;
  /**
   * A/B experiment arm for this request (see the module doc and
   * `selectOptimizerArm`). Defaults to `"active"`; `"control"` returns the
   * ORIGINAL body without pruning or touching the frontier store, reporting
   * `triggered: false` plus the size estimate.
   */
  readonly arm?: TurnOptimizerArm;
  /** Metrics counter hook, invoked once when a pass actually pruned content. */
  readonly onPruned?: (stats: ContextOptimizationStats) => void;
}

const encoder = new TextEncoder();

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

/** Cheap request-size estimate — the shared calibrated ruler (see module doc). */
export function estimateTokens(body: JsonObject): number {
  return estimateInputTokensFromBytes(jsonBytes(body));
}

/** sha256 hex prefix (8 chars) of a string's utf8 bytes. */
function sha256Prefix8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

/** True when a string begins with the exact pruned-placeholder marker grammar. */
function isPrunedPlaceholder(text: string): boolean {
  return PRUNED_MARKER_RE.test(text);
}

/** Slice [0, end) without splitting a surrogate pair at the cut. */
function surrogateSafeHead(text: string, end: number): string {
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) return text.slice(0, end - 1);
  }
  return text.slice(0, end);
}

/** Slice [start, length) without splitting a surrogate pair at the cut. */
function surrogateSafeTail(text: string, start: number): string {
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) return text.slice(start + 1);
  }
  return text.slice(start);
}

/**
 * Build the deterministic placeholder for an oversized tool_result content:
 * `[ccpp-pruned <bytes> bytes sha256:<8>]\n<head>\n…\n<tail>`, where head+tail
 * share the `maxChars` budget left after the marker line. When the budget is
 * exhausted (tiny cap) the marker alone is the placeholder — the caller still
 * refuses to grow the content (returns the original instead).
 */
function buildPlaceholder(content: string, maxChars: number): string {
  const bytes = encoder.encode(content).byteLength;
  const marker = `${PRUNED_MARKER_PREFIX}${bytes} bytes sha256:${sha256Prefix8(content)}]`;
  // "\n…\n" = 4 chars separating marker/head/tail; +2 chars for the two \n joins.
  const budget = Math.max(0, maxChars - marker.length - 4);
  if (budget <= 0) return marker;
  const headLen = Math.ceil(budget / 2);
  const tailLen = Math.floor(budget / 2);
  const head = surrogateSafeHead(content, headLen);
  const tail = tailLen > 0 ? surrogateSafeTail(content, content.length - tailLen) : "";
  return tail.length > 0 ? `${marker}\n${head}\n…\n${tail}` : `${marker}\n${head}`;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Prune one `tool_result` block's content. Returns the (possibly new) content,
 * or the original content reference when nothing should change: content at or
 * under the cap, an existing placeholder (idempotence), a placeholder that
 * would not shrink the content, or a shape we do not safely understand
 * (non-string/non-text-block content, mixed block arrays). String content stays
 * a string; an all-text-block array stays an array (first block's pass-through
 * metadata — e.g. `cache_control` — is preserved on the placeholder block).
 */
function pruneToolResultContent(content: unknown, maxChars: number): unknown {
  if (typeof content === "string") {
    if (content.length <= maxChars || isPrunedPlaceholder(content)) return content;
    const placeholder = buildPlaceholder(content, maxChars);
    return placeholder.length >= content.length ? content : placeholder;
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const block of content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
        return content; // unknown/mixed shape — leave untouched
      }
      texts.push(block.text);
    }
    const joined = texts.join("");
    if (joined.length <= maxChars || isPrunedPlaceholder(joined)) return content;
    const placeholder = buildPlaceholder(joined, maxChars);
    if (placeholder.length >= joined.length) return content;
    const first = content[0] as JsonObject;
    const { type: _type, text: _text, ...meta } = first;
    return [{ ...meta, type: "text", text: placeholder }];
  }
  return content;
}

/**
 * Stats of a pass that did NOT prune: disabled, below the threshold, or the
 * control arm. The estimate is still reported from the (precomputed) byte
 * length so a control row shows how close the turn came to the threshold.
 */
function untriggeredStats(bytesBefore: number, arm: TurnOptimizerArm): ContextOptimizationStats {
  return {
    arm,
    triggered: false,
    estimatedTokens: estimateInputTokensFromBytes(bytesBefore),
    thinkingBlocksRemoved: 0,
    toolResultsPruned: 0,
    bytesBefore,
    bytesAfter: bytesBefore,
    frontier: 0,
  };
}

/** Derive the natural (unfrozen) compaction frontier from the keep window. */
function naturalFrontier(messages: unknown[], keep: number): number {
  const assistantIndices: number[] = [];
  messages.forEach((message, index) => {
    if (isRecord(message) && message.role === "assistant") assistantIndices.push(index);
  });
  if (assistantIndices.length === 0) return messages.length;
  // Always protect at least the newest assistant turn (a trailing tool_result
  // may depend on the thinking that produced its tool_use).
  const keepProtected = Math.max(1, keep);
  return assistantIndices[Math.max(0, assistantIndices.length - keepProtected)] as number;
}

/**
 * Resolve the compaction frontier for this pass. With a session id + store the
 * boundary is FROZEN at the first compaction and only advances (hysteresis)
 * when the un-compacted tail alone exceeds the threshold; otherwise it is the
 * deterministic natural keep-window boundary.
 */
function resolveFrontier(
  body: JsonObject,
  messages: unknown[],
  natural: number,
  compactAboveTokens: number,
  options: ContextOptimizationOptions,
): number {
  const store = options.frontierStore;
  const sessionId = options.sessionId;
  if (store === undefined || sessionId === undefined || sessionId === "") {
    return natural;
  }
  const stored = store.get(sessionId);
  if (stored === undefined || stored > natural) {
    // First compaction for this session, or the conversation shrank below the
    // frozen boundary (re-freeze at the smaller natural boundary).
    store.set(sessionId, natural);
    return natural;
  }
  if (natural > stored) {
    // Tail grew past the frozen boundary. Hysteresis: only advance the frozen
    // frontier once the remaining tail alone re-triggers the threshold — minor
    // growth keeps the compacted prefix byte-stable.
    const tailBytes = jsonBytes({ ...body, messages: messages.slice(stored) });
    if (estimateInputTokensFromBytes(tailBytes) > compactAboveTokens) {
      store.set(sessionId, natural);
      return natural;
    }
  }
  return stored;
}

/**
 * Apply the configured pruning to an inbound Messages body. The body MUST be
 * MCP-normalized already (see the module ordering contract). With no frontier
 * store the pass is pure apart from the summary log line; with a store it also
 * records the frozen frontier. Never mutates `body`.
 */
export function optimizeContext(
  body: JsonObject,
  config: TokenOptimizationConfig | undefined,
  options: ContextOptimizationOptions = {},
): ContextOptimizationResult {
  // Disabled: return the ORIGINAL reference without ever serializing the body.
  if (config === undefined || !config.enabled) {
    return { body, stats: untriggeredStats(options.bytes ?? 0, "active") };
  }

  const bytesBefore = options.bytes ?? jsonBytes(body);
  const estimatedTokens = estimateInputTokensFromBytes(bytesBefore);
  // Control arm: forward the ORIGINAL body — no pruning, no frontier write —
  // but keep the size estimate so the per-turn row is still informative.
  if (options.arm === "control") {
    return { body, stats: untriggeredStats(bytesBefore, "control") };
  }
  if (estimatedTokens <= config.compactAboveTokens) {
    return { body, stats: untriggeredStats(bytesBefore, "active") };
  }

  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      body,
      stats: { ...untriggeredStats(bytesBefore, "active"), triggered: true },
    };
  }

  const keep = Math.max(0, config.keepRecentAssistantTurns);
  const frontier = resolveFrontier(
    body,
    messages,
    naturalFrontier(messages, keep),
    config.compactAboveTokens,
    options,
  );
  const lastIndex = messages.length - 1;
  const stripThinking = options.stripThinking !== false && config.stripOldThinking;

  let thinkingBlocksRemoved = 0;
  let toolResultsPruned = 0;
  let changed = false;

  const outbound = messages.map((message, index) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return message;
    // The newest message is never pruned; the frontier protects the recent tail.
    if (index >= frontier || index === lastIndex) return message;
    let content: unknown[] = message.content;

    if (stripThinking && message.role === "assistant") {
      const kept = content.filter((block) => {
        if (isRecord(block) && (block.type === "thinking" || block.type === "redacted_thinking")) {
          thinkingBlocksRemoved += 1;
          return false;
        }
        return true;
      });
      if (kept.length !== content.length) {
        changed = true;
        content = kept.length > 0 ? kept : [{ type: "text", text: THINKING_OMITTED_TEXT }];
      }
    }

    if (config.pruneOldToolResults) {
      let contentChanged = false;
      const pruned = content.map((block) => {
        if (!isRecord(block) || block.type !== "tool_result") return block;
        const nextContent = pruneToolResultContent(block.content, config.maxOldToolResultChars);
        if (nextContent === block.content) return block;
        contentChanged = true;
        toolResultsPruned += 1;
        return { ...block, content: nextContent };
      });
      if (contentChanged) {
        changed = true;
        content = pruned;
      }
    }

    return content === message.content ? message : { ...message, content };
  });

  if (!changed) {
    return {
      body,
      stats: { ...untriggeredStats(bytesBefore, "active"), triggered: true, frontier },
    };
  }

  const nextBody = { ...body, messages: outbound };
  const bytesAfter = jsonBytes(nextBody);
  const stats: ContextOptimizationStats = {
    arm: "active",
    triggered: true,
    estimatedTokens,
    thinkingBlocksRemoved,
    toolResultsPruned,
    bytesBefore,
    bytesAfter,
    frontier,
  };
  options.onPruned?.(stats);
  logger.info("context optimizer pruned old context", {
    estimatedTokens,
    thinkingBlocksRemoved,
    toolResultsPruned,
    bytesBefore,
    bytesAfter,
    bytesSaved: bytesBefore - bytesAfter,
  });
  return { body: nextBody, stats };
}

/**
 * A bounded, TTL'd in-memory {@link CompactionFrontierStore} for the server to
 * inject (survives hot-reloads when constructed once per process; evicts the
 * oldest entry past `maxEntries`). `now` is injectable for tests.
 */
export function createCompactionFrontierStore(options?: {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}): CompactionFrontierStore {
  const maxEntries = options?.maxEntries ?? 1024;
  const ttlMs = options?.ttlMs ?? 60 * 60 * 1000;
  const now = options?.now ?? Date.now;
  const entries = new Map<string, { frontier: number; at: number }>();
  return {
    get(sessionId) {
      const entry = entries.get(sessionId);
      if (entry === undefined) return undefined;
      if (now() - entry.at > ttlMs) {
        entries.delete(sessionId);
        return undefined;
      }
      // Refresh recency so the LRU eviction keeps hot sessions.
      entries.delete(sessionId);
      entries.set(sessionId, entry);
      return entry.frontier;
    },
    set(sessionId, frontier) {
      entries.delete(sessionId);
      entries.set(sessionId, { frontier, at: now() });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
  };
}
