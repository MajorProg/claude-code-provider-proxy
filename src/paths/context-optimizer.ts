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
 * When triggered, two deterministic, idempotent rewrites run over OLD turns
 * only (everything except the last `keepRecentAssistantTurns` assistant
 * turns — and never the newest message):
 *   - `stripOldThinking`: `thinking` / `redacted_thinking` blocks are removed
 *     from old assistant messages.
 *   - `pruneOldToolResults`: an old `tool_result` whose serialized content
 *     exceeds `maxOldToolResultChars` is replaced by a compact placeholder
 *     keeping a head + tail slice plus the original byte size and a sha256
 *     prefix, so the model can tell content was elided (and how to ask for it
 *     again). Block type, `tool_use_id`, and string-vs-text-block-array shape
 *     are preserved; `tool_use` blocks and tool_use↔tool_result pairing are
 *     never touched. A content that already starts with the placeholder
 *     marker is left alone, so running the optimizer twice is a no-op.
 *
 * Size estimate: `ceil(utf8ByteLength(JSON.stringify(body)) / 4)` — the
 * standard ~4-bytes-per-token heuristic. It is deliberately cheap (one
 * serialization of a body the server already holds parsed); it only gates
 * whether pruning runs, it is not a token count.
 *
 * The input body is never mutated: when a rewrite happens a new body (with
 * new message/block objects along the changed paths only) is returned.
 */
import { createHash } from "node:crypto";
import type { TokenOptimizationConfig } from "../config.ts";
import { logger } from "../logging/logger.ts";
import type { JsonObject } from "./relay.ts";

/** Marker prefix every pruned placeholder starts with (idempotence check). */
export const PRUNED_MARKER_PREFIX = "[ccpp-pruned ";

/** Placeholder text substituted for a thinking-only assistant message whose
 *  blocks were all stripped (an empty content array would be invalid). */
const THINKING_OMITTED_TEXT = "[reasoning omitted by ccpp token optimizer]";

/** Summary of one optimizer pass. Counts are exact; byte sizes are JSON-utf8. */
export interface ContextOptimizationStats {
  /** True when the size estimate exceeded the threshold and pruning ran. */
  readonly triggered: boolean;
  /** Cheap size estimate of the inbound body (utf8 bytes / 4). */
  readonly estimatedTokens: number;
  /** `thinking`/`redacted_thinking` blocks removed. */
  readonly thinkingBlocksRemoved: number;
  /** `tool_result` blocks replaced by a placeholder. */
  readonly toolResultsPruned: number;
  /** JSON utf8 byte length before the pass. */
  readonly bytesBefore: number;
  /** JSON utf8 byte length after the pass (= `bytesBefore` when unchanged). */
  readonly bytesAfter: number;
}

export interface ContextOptimizationResult {
  /** Transformed body, or the ORIGINAL object (same reference) when nothing changed. */
  readonly body: JsonObject;
  readonly stats: ContextOptimizationStats;
}

const encoder = new TextEncoder();

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

/** Cheap request-size estimate: utf8 JSON bytes / 4 (see module doc). */
export function estimateTokens(body: JsonObject): number {
  return Math.ceil(jsonBytes(body) / 4);
}

/** sha256 hex prefix (8 chars) of a string's utf8 bytes. */
function sha256Prefix8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

/**
 * Build the deterministic placeholder for an oversized tool_result content:
 * `[ccpp-pruned <bytes> bytes sha256:<8>]\n<head>\n…\n<tail>`, where head+tail
 * share the `maxChars` budget left after the marker line. When the budget is
 * exhausted (tiny cap) the marker alone is the placeholder.
 */
function buildPlaceholder(content: string, maxChars: number): string {
  const bytes = encoder.encode(content).byteLength;
  const marker = `${PRUNED_MARKER_PREFIX}${bytes} bytes sha256:${sha256Prefix8(content)}]`;
  const budget = Math.max(0, maxChars - marker.length - 3); // "\n…\n"
  if (budget <= 0) return marker;
  const headLen = Math.ceil(budget / 2);
  const tailLen = Math.floor(budget / 2);
  const head = content.slice(0, headLen);
  const tail = tailLen > 0 ? content.slice(-tailLen) : "";
  return tail.length > 0 ? `${marker}\n${head}\n…\n${tail}` : `${marker}\n${head}`;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Prune one `tool_result` block's content. Returns the (possibly new) content,
 * or the original content reference when nothing should change: content at or
 * under the cap, an existing placeholder (idempotence), or a shape we do not
 * safely understand (non-string/non-text-block content, mixed block arrays).
 * String content stays a string; an all-text-block array stays an array.
 */
function pruneToolResultContent(content: unknown, maxChars: number): unknown {
  if (typeof content === "string") {
    if (content.length <= maxChars || content.startsWith(PRUNED_MARKER_PREFIX)) return content;
    return buildPlaceholder(content, maxChars);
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
    if (joined.length <= maxChars || joined.startsWith(PRUNED_MARKER_PREFIX)) return content;
    return [{ type: "text", text: buildPlaceholder(joined, maxChars) }];
  }
  return content;
}

/**
 * Apply the configured pruning to an inbound Messages body. Pure apart from
 * the summary log line; never mutates `body`. See the module doc for the
 * threshold/idempotence/pairing invariants.
 */
export function optimizeContext(
  body: JsonObject,
  config: TokenOptimizationConfig | undefined,
): ContextOptimizationResult {
  const estimatedTokens = estimateTokens(body);
  const bytesBefore = jsonBytes(body);
  const disabledStats: ContextOptimizationStats = {
    triggered: false,
    estimatedTokens,
    thinkingBlocksRemoved: 0,
    toolResultsPruned: 0,
    bytesBefore,
    bytesAfter: bytesBefore,
  };
  if (config === undefined || !config.enabled) {
    return { body, stats: disabledStats };
  }
  if (estimatedTokens <= config.compactAboveTokens) {
    return { body, stats: disabledStats };
  }

  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      body,
      stats: { ...disabledStats, triggered: true },
    };
  }

  const keep = Math.max(0, config.keepRecentAssistantTurns);
  const assistantIndices: number[] = [];
  messages.forEach((message, index) => {
    if (isRecord(message) && message.role === "assistant") assistantIndices.push(index);
  });
  // Assistant messages strictly older than the kept tail lose their thinking.
  const oldAssistant = new Set(
    assistantIndices.slice(0, Math.max(0, assistantIndices.length - keep)),
  );
  // Tool results are pruned in messages older than the earliest KEPT assistant
  // turn (results answering older tool_use calls); with keep === 0 every
  // message is old. The newest message overall is never pruned.
  const earliestKeptAssistant =
    keep > 0 && assistantIndices.length > 0
      ? (assistantIndices[Math.max(0, assistantIndices.length - keep)] as number)
      : Number.POSITIVE_INFINITY;
  const lastIndex = messages.length - 1;

  let thinkingBlocksRemoved = 0;
  let toolResultsPruned = 0;
  let changed = false;

  const outbound = messages.map((message, index) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return message;
    let content: unknown[] = message.content;

    if (config.stripOldThinking && oldAssistant.has(index) && index !== lastIndex) {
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

    if (config.pruneOldToolResults && index < earliestKeptAssistant && index !== lastIndex) {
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
    return { body, stats: { ...disabledStats, triggered: true } };
  }

  const nextBody = { ...body, messages: outbound };
  const bytesAfter = jsonBytes(nextBody);
  logger.info("context optimizer pruned old context", {
    estimatedTokens,
    thinkingBlocksRemoved,
    toolResultsPruned,
    bytesBefore,
    bytesAfter,
    bytesSaved: bytesBefore - bytesAfter,
  });
  return {
    body: nextBody,
    stats: {
      triggered: true,
      estimatedTokens,
      thinkingBlocksRemoved,
      toolResultsPruned,
      bytesBefore,
      bytesAfter,
    },
  };
}
