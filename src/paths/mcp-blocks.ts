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
}

export interface McpNormalizeResult {
  /** The rewritten body, or the SAME reference when nothing changed. */
  readonly body: JsonObject;
  readonly changed: boolean;
  readonly stats: McpNormalizeStats;
}

/** Rewrite one content block, or return it unchanged when it is not an MCP block. */
function normalizeBlock(
  block: unknown,
  stats: {
    mcpToolUse: number;
    mcpToolResult: number;
    mcpToolListing: number;
  },
): unknown {
  if (!isPlainObject(block)) return block;
  switch (block.type) {
    case "mcp_tool_use": {
      stats.mcpToolUse += 1;
      const id =
        typeof block.id === "string" && block.id !== "" ? block.id : `call_${crypto.randomUUID()}`;
      const name = typeof block.name === "string" ? block.name : "";
      const serverName = typeof block.server_name === "string" ? block.server_name : "";
      return {
        type: "tool_use",
        id,
        name: mcpToolName(serverName, name),
        input: isPlainObject(block.input) ? block.input : {},
      };
    }
    case "mcp_tool_result": {
      stats.mcpToolResult += 1;
      return {
        type: "tool_result",
        tool_use_id: block.tool_use_id,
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
 * present (no clone).
 */
export function normalizeMcpContentBlocks(body: JsonObject): McpNormalizeResult {
  const stats = { mcpToolUse: 0, mcpToolResult: 0, mcpToolListing: 0 };
  const messages = body.messages;
  if (!Array.isArray(messages)) {
    return { body, changed: false, stats };
  }

  let messagesChanged = false;
  const nextMessages = messages.map((message) => {
    if (!isPlainObject(message) || !Array.isArray(message.content)) return message;
    let contentChanged = false;
    const nextContent = message.content.map((block) => {
      const next = normalizeBlock(block, stats);
      if (next !== block) contentChanged = true;
      return next;
    });
    if (!contentChanged) return message;
    messagesChanged = true;
    return { ...message, content: nextContent };
  });

  if (stats.mcpToolUse === 0 && stats.mcpToolResult === 0 && stats.mcpToolListing === 0) {
    return { body, changed: false, stats };
  }
  if (!messagesChanged) {
    return { body, changed: false, stats };
  }
  return { body: { ...body, messages: nextMessages }, changed: true, stats };
}
