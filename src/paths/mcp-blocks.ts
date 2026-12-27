/**
 * Normalize Anthropic MCP-connector content blocks for downstream providers.
 *
 * Claude Code stores/replays client-side MCP tool calls in the conversation
 * history as Anthropic's MCP-connector block types:
 *   - `mcp_tool_use`    { type, id, name, server_name, input }   (assistant)
 *   - `mcp_tool_result` { type, tool_use_id, is_error, content } (user)
 *   - `mcp_tool_listing` (assistant, pinned tool list)
 *
 * Only Anthropic's own Messages API understands those variants. Third-party
 * Anthropic-compatible providers reject them (live 2026-12-27: DeepSeek
 * `422 unknown variant 'mcp_tool_use'`, Meta `400 did not match any
 * supported type`), which breaks any session that has called an MCP tool.
 *
 * Claude Code offers local MCP tools to the model under the standard tool
 * name `mcp__<server>__<tool>` (e.g. `mcp__swarm__swarm_recent`), so the
 * faithful translation is:
 *   mcp_tool_use    -> tool_use    { id, name: "mcp__<server>__<name>", input }
 *   mcp_tool_result -> tool_result { tool_use_id, content, is_error? }
 *   mcp_tool_listing -> text block carrying the JSON (no standard equivalent)
 *
 * Pass-through block fields (e.g. `cache_control`) are preserved on rewritten
 * blocks; only the MCP-connector discriminant fields (`type`, `id`,
 * `server_name`, `tool_use_id`, `is_error`, `content`) are replaced. A malformed
 * `tool_use_id` is never forwarded as an invalid wire shape: a `tool_result`
 * with no usable id is dropped, unless a synthesized `tool_use` id from a
 * malformed `mcp_tool_use` is still waiting to be paired (positional, in-order).
 *
 * The transform is pure and identity-preserving: it returns the SAME body
 * reference when nothing needs rewriting (so the passthrough path keeps its
 * single-clone accounting), and never mutates the caller's body (turn capture
 * reads the original inbound messages).
 */
import type { JsonObject } from "./relay.ts";

/** True for a plain (non-null, non-array) object. */
function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Canonical tool name a provider sees for an MCP tool call:
 * `mcp__<server_name>__<name>` — matching how Claude Code declares local MCP
 * tools in the request's `tools` array. Without a server name the plain tool
 * name is kept; an already-prefixed name is passed through unchanged.
 */
export function mcpToolName(serverName: string, name: string): string {
  if (serverName === "") return name;
  const prefix = `mcp__${serverName}__`;
  return name.startsWith(prefix) ? name : `${prefix}${name}`;
}

/** Counts of normalized blocks (for logging). */
export interface McpNormalizeStats {
  readonly mcpToolUse: number;
  readonly mcpToolResult: number;
  readonly mcpToolListing: number;
  /** `tool_result` blocks dropped because they had no usable `tool_use_id` and no positional pair. */
  readonly droppedToolResults: number;
}

export interface McpNormalizeResult {
  /** The rewritten body, or the SAME reference when nothing changed. */
  readonly body: JsonObject;
  readonly changed: boolean;
  readonly stats: McpNormalizeStats;
}

/** Mutable counter shape threaded through one normalization pass. */
interface MutableStats {
  mcpToolUse: number;
  mcpToolResult: number;
  mcpToolListing: number;
  droppedToolResults: number;
}

/** Sentinel returned by {@link normalizeBlock} when a malformed block is dropped. */
const DROP_BLOCK: unique symbol = Symbol("drop-mcp-block");

/** Mutable pairing state threaded through one normalization pass. */
interface PairingState {
  /** Synthesized tool_use ids (from malformed `mcp_tool_use`) awaiting a result. */
  readonly pendingSynthesized: string[];
  /** Monotonic counter for DETERMINISTIC synthesized ids (never random). */
  synthSeq: number;
}

/** A deterministic synthesized id for a malformed (missing/empty/non-string) `mcp_tool_use.id`. */
function synthesizeToolUseId(state: PairingState): string {
  const id = `call_mcp_synth_${state.synthSeq}`;
  state.synthSeq += 1;
  return id;
}

/** Rewrite one content block, or return it unchanged when it is not an MCP block. */
function normalizeBlock(
  block: unknown,
  stats: MutableStats,
  state: PairingState,
): unknown | typeof DROP_BLOCK {
  if (!isPlainObject(block)) return block;
  switch (block.type) {
    case "mcp_tool_use": {
      stats.mcpToolUse += 1;
      const name = typeof block.name === "string" ? block.name : "";
      const serverName = typeof block.server_name === "string" ? block.server_name : "";
      let id: string;
      if (typeof block.id === "string" && block.id !== "") {
        id = block.id;
      } else {
        // Deterministic (positional) synthesis — never crypto.randomUUID, so
        // re-normalizing the same body yields the same id and the matching
        // tool_result pairs identically.
        id = synthesizeToolUseId(state);
        state.pendingSynthesized.push(id);
      }
      const {
        type: _type,
        id: _id,
        name: _name,
        server_name: _serverName,
        input: _input,
        ...rest
      } = block;
      return {
        ...rest,
        type: "tool_use",
        id,
        name: mcpToolName(serverName, name),
        input: isPlainObject(block.input) ? block.input : {},
      };
    }
    case "mcp_tool_result": {
      stats.mcpToolResult += 1;
      const rawId = block.tool_use_id;
      let toolUseId: string | undefined;
      if (typeof rawId === "string" && rawId !== "") {
        toolUseId = rawId;
        // A valid id that matches a waiting synthesized use consumes that pair.
        const idx = state.pendingSynthesized.indexOf(rawId);
        if (idx !== -1) state.pendingSynthesized.splice(idx, 1);
      } else if (state.pendingSynthesized.length > 0) {
        // Malformed/missing tool_use_id: pair positionally with the next
        // synthesized tool_use (Claude Code emits use/result pairs in order).
        toolUseId = state.pendingSynthesized.shift();
      } else {
        // No usable id and nothing to pair with — dropping keeps the wire shape
        // valid (a tool_result without tool_use_id is rejected by strict
        // backends); the dangling tool_use is answered by a synthetic result in
        // the IR normalizer instead.
        stats.droppedToolResults += 1;
        return DROP_BLOCK;
      }
      const {
        type: _type,
        tool_use_id: _toolUseId,
        is_error: _isError,
        content: _content,
        ...rest
      } = block;
      return {
        ...rest,
        type: "tool_result",
        tool_use_id: toolUseId,
        ...(typeof block.is_error === "boolean" ? { is_error: block.is_error } : {}),
        content: block.content ?? [],
      };
    }
    case "mcp_tool_listing": {
      stats.mcpToolListing += 1;
      // No standard content-block equivalent: preserve the information as text.
      return {
        type: "text",
        text: `[mcp_tool_listing] ${JSON.stringify(block)}`,
      };
    }
    default:
      return block;
  }
}

/**
 * Normalize MCP-connector blocks in `body.messages` into standard Anthropic
 * content blocks. Returns the original body reference when no MCP block is
 * present (no clone). Never mutates the caller's body.
 */
export function normalizeMcpContentBlocks(body: JsonObject): McpNormalizeResult {
  const stats: MutableStats = {
    mcpToolUse: 0,
    mcpToolResult: 0,
    mcpToolListing: 0,
    droppedToolResults: 0,
  };
  const messages = body.messages;
  if (!Array.isArray(messages)) {
    return { body, changed: false, stats };
  }

  const state: PairingState = { pendingSynthesized: [], synthSeq: 0 };
  const nextMessages: unknown[] = [];
  for (const message of messages) {
    if (!isPlainObject(message) || !Array.isArray(message.content)) {
      nextMessages.push(message);
      continue;
    }
    // A new assistant message starts a fresh positional-pairing batch: any
    // synthesized use id from a previous round that was never answered is
    // dangling (the IR normalizer injects its synthetic result later), so it
    // must not steal a result from the next round.
    if (message.role === "assistant") state.pendingSynthesized.length = 0;
    const nextContent: unknown[] = [];
    let contentChanged = false;
    for (const block of message.content) {
      const next = normalizeBlock(block, stats, state);
      if (next === DROP_BLOCK) {
        contentChanged = true;
        continue;
      }
      nextContent.push(next);
      if (next !== block) contentChanged = true;
    }
    if (!contentChanged) {
      nextMessages.push(message);
    } else {
      nextMessages.push({ ...message, content: nextContent });
    }
  }

  if (
    stats.mcpToolUse === 0 &&
    stats.mcpToolResult === 0 &&
    stats.mcpToolListing === 0 &&
    stats.droppedToolResults === 0
  ) {
    return { body, changed: false, stats };
  }
  return { body: { ...body, messages: nextMessages }, changed: true, stats };
}
