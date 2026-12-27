/**
 * MCP-connector block normalization tests.
 *
 * Claude Code replays client-side MCP tool calls as Anthropic MCP-connector
 * blocks (`mcp_tool_use` / `mcp_tool_result`). Third-party Anthropic-compatible
 * providers reject those variants (live 2026-12-27: DeepSeek `422 unknown
 * variant 'mcp_tool_use'`, Meta `400`), so the proxy rewrites them into
 * standard `tool_use` / `tool_result` blocks whose tool name matches the
 * `mcp__<server>__<tool>` names Claude Code declares in `tools[]`.
 */
import { describe, expect, test } from "bun:test";
import { mcpToolName, normalizeMcpContentBlocks } from "../src/paths/mcp-blocks.ts";
import { handlePassthroughMessages } from "../src/paths/passthrough.ts";
import type { RouteTarget } from "../src/router.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";

const useBlock = {
  type: "mcp_tool_use",
  id: "call_36c0845ba89e4f11b68b83fc",
  name: "webReader",
  server_name: "web_reader",
  input: { url: "https://example.com", return_format: "markdown" },
};

const resultBlock = {
  type: "mcp_tool_result",
  tool_use_id: "call_36c0845ba89e4f11b68b83fc",
  is_error: false,
  content: [{ type: "text", text: "hello" }],
};

describe("mcpToolName", () => {
  test("joins server_name and tool name in Claude Code's mcp__server__tool form", () => {
    expect(mcpToolName("web_reader", "webReader")).toBe("mcp__web_reader__webReader");
    expect(mcpToolName("chrome-devtools", "click")).toBe("mcp__chrome-devtools__click");
  });

  test("keeps an already-prefixed name and a missing server name unchanged", () => {
    expect(mcpToolName("swarm", "mcp__swarm__swarm_recent")).toBe("mcp__swarm__swarm_recent");
    expect(mcpToolName("", "webReader")).toBe("webReader");
  });
});

describe("normalizeMcpContentBlocks", () => {
  test("rewrites mcp_tool_use / mcp_tool_result into tool_use / tool_result", () => {
    const body = {
      model: "x",
      max_tokens: 64,
      messages: [
        { role: "user", content: "Call the tool." },
        { role: "assistant", content: [useBlock] },
        { role: "user", content: [resultBlock, { type: "text", text: "Thanks" }] },
      ],
    };
    const { body: out, changed, stats } = normalizeMcpContentBlocks(body);
    expect(changed).toBe(true);
    expect(stats).toEqual({ mcpToolUse: 1, mcpToolResult: 1, mcpToolListing: 0 });

    const msgs = out.messages as Array<{ role: string; content: unknown[] }>;
    expect(msgs[1]?.content[0]).toEqual({
      type: "tool_use",
      id: "call_36c0845ba89e4f11b68b83fc",
      name: "mcp__web_reader__webReader",
      input: { url: "https://example.com", return_format: "markdown" },
    });
    expect(msgs[2]?.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "call_36c0845ba89e4f11b68b83fc",
      is_error: false,
      content: [{ type: "text", text: "hello" }],
    });
    const inputMessages = body.messages as Array<{ content: Array<{ type: string }> }>;
    // Non-MCP block is reused by reference.
    expect(msgs[2]?.content[1]).toBe(inputMessages[2]?.content[1]);
    // Caller body is untouched (capture reads the original inbound history).
    expect(inputMessages[1]?.content[0]?.type).toBe("mcp_tool_use");
  });

  test("returns the SAME body reference when no MCP block is present", () => {
    const body = {
      model: "x",
      messages: [{ role: "user", content: [{ type: "text", text: "plain" }] }],
    };
    const res = normalizeMcpContentBlocks(body);
    expect(res.changed).toBe(false);
    expect(res.body).toBe(body);
    expect(res.stats).toEqual({ mcpToolUse: 0, mcpToolResult: 0, mcpToolListing: 0 });
  });

  test("is idempotent: a normalized body passes through unchanged", () => {
    const once = normalizeMcpContentBlocks({
      model: "x",
      messages: [
        { role: "assistant", content: [useBlock] },
        { role: "user", content: [resultBlock] },
      ],
    }).body;
    const twice = normalizeMcpContentBlocks(once);
    expect(twice.changed).toBe(false);
    expect(twice.body).toBe(once);
  });

  test("handles string tool_result content, missing ids, and listing blocks", () => {
    const body = {
      model: "x",
      messages: [
        {
          role: "assistant",
          content: [
            { type: "mcp_tool_use", name: "ping", server_name: "srv", input: {} },
            { type: "mcp_tool_listing", tools: [{ name: "ping" }] },
          ],
        },
        {
          role: "user",
          content: [{ type: "mcp_tool_result", tool_use_id: "x", content: "pong" }],
        },
      ],
    };
    const { body: out, stats } = normalizeMcpContentBlocks(body);
    const assistant = (out.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]
      ?.content;
    const use = assistant?.[0];
    expect(use?.type).toBe("tool_use");
    expect(use?.name).toBe("mcp__srv__ping");
    expect(typeof use?.id).toBe("string");
    expect(assistant?.[1]?.type).toBe("text");
    expect(String(assistant?.[1]?.text)).toContain("[mcp_tool_listing]");
    const result = (out.messages as Array<{ content: Array<Record<string, unknown>> }>)[1]
      ?.content[0];
    expect(result).toEqual({
      type: "tool_result",
      tool_use_id: "x",
      content: "pong",
    });
    expect(stats).toEqual({ mcpToolUse: 1, mcpToolResult: 1, mcpToolListing: 1 });
  });
});

describe("normalized MCP history reaches the upstream as standard blocks", () => {
  function passthroughRoute(): RouteTarget {
    const base = "https://api.meta.ai/v1/messages";
    return {
      provider: "meta",
      backend: "anthropic",
      translationPath: "passthrough",
      awsRegion: "",
      origin: "https://api.meta.ai",
      path: base,
      streamPath: base,
      countTokensPath: `${base}/count_tokens`,
      invocationId: "muse-ember-1.1",
      isAnthropic: true,
      externalAnthropic: true,
    };
  }

  test("outbound body carries tool_use/tool_result, never mcp_* variants", async () => {
    const inbound = { get: (n: string) => (n === "anthropic-version" ? "2023-06-01" : null) };
    const body = {
      model: "x",
      max_tokens: 64,
      messages: [
        { role: "user", content: "Call the tool." },
        { role: "assistant", content: [useBlock] },
        { role: "user", content: [resultBlock] },
      ],
    };
    const outbound = normalizeMcpContentBlocks(body).body;
    const mock = installFetchMock({ text: readFixtureText("meta-messages.json") });
    try {
      const res = await handlePassthroughMessages(
        passthroughRoute(),
        inbound,
        "tok",
        outbound,
        "x-api-key",
      );
      expect(res.status).toBe(200);
      const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as {
        messages: Array<{ content: string | Array<{ type: string; name?: string }> }>;
      };
      const sentTypes = sent.messages.flatMap((m) =>
        typeof m.content === "string" ? [m.content] : m.content.map((b) => b.type),
      );
      expect(sentTypes).toContain("tool_use");
      expect(sentTypes).toContain("tool_result");
      expect(sentTypes.some((t) => t.startsWith("mcp_"))).toBe(false);
      const assistantContent = sent.messages[1]?.content;
      const firstBlock = typeof assistantContent === "string" ? undefined : assistantContent?.[0];
      expect(firstBlock?.name).toBe("mcp__web_reader__webReader");
    } finally {
      mock.restore();
    }
  });
});
