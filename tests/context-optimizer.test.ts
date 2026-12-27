/**
 * Context optimizer (threshold-triggered deterministic pruning) unit tests.
 *
 * Pure-module tests over hand-built inbound Messages bodies (our own request
 * rewriting — no provider payloads fabricated). The invariants under test:
 * below-threshold/disabled = same object reference (prompt-cache prefix
 * untouched); above it, old thinking blocks are stripped and oversized old
 * tool_result contents become a deterministic head+tail placeholder, with
 * tool_use↔tool_result pairing, block shapes, and idempotence preserved.
 */
import { describe, expect, test } from "bun:test";
import type { TokenOptimizationConfig } from "../src/config.ts";
import { estimateInputTokensFromBytes } from "../src/failover.ts";
import {
  createCompactionFrontierStore,
  estimateTokens,
  optimizeContext,
  PRUNED_MARKER_PREFIX,
} from "../src/paths/context-optimizer.ts";
import { normalizeMcpContentBlocks } from "../src/paths/mcp-blocks.ts";
import type { JsonObject } from "../src/paths/relay.ts";

function cfg(overrides: Partial<TokenOptimizationConfig> = {}): TokenOptimizationConfig {
  return {
    enabled: true,
    compactAboveTokens: 10,
    keepRecentAssistantTurns: 2,
    pruneOldToolResults: true,
    maxOldToolResultChars: 200,
    stripOldThinking: true,
    ...overrides,
  };
}

const LONG_STRING = `HEAD-${"x".repeat(400)}-TAIL`;
const LONG_ARRAY_HEAD = "A".repeat(300);
const LONG_ARRAY_TAIL = `${"B".repeat(300)}-END`;

/** Four assistant turns; tool results t1/t2 are "old" at keep=2, t3 is recent. */
function conversation(): JsonObject {
  return {
    model: "some-model",
    max_tokens: 1024,
    system: "system prompt",
    messages: [
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "old reasoning A", signature: "sig-a" },
          { type: "text", text: "first" },
          { type: "tool_use", id: "t1", name: "Read", input: { path: "a" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: LONG_STRING }],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "old reasoning B" },
          { type: "redacted_thinking", data: "opaque-b" },
          { type: "text", text: "second" },
          { type: "tool_use", id: "t2", name: "Read", input: { path: "b" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t2",
            content: [
              { type: "text", text: LONG_ARRAY_HEAD },
              { type: "text", text: LONG_ARRAY_TAIL },
            ],
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "recent reasoning C" },
          { type: "text", text: "third" },
          { type: "tool_use", id: "t3", name: "Read", input: { path: "c" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t3", content: LONG_STRING }],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "latest reasoning D" },
          { type: "text", text: "done" },
        ],
      },
    ],
  };
}

function messagesOf(body: JsonObject): JsonObject[] {
  return body.messages as JsonObject[];
}

function contentOf(body: JsonObject, index: number): JsonObject[] {
  return messagesOf(body)[index]?.content as JsonObject[];
}

function toolUseIds(body: JsonObject): string[] {
  const ids: string[] = [];
  for (const message of messagesOf(body)) {
    for (const block of message.content as JsonObject[]) {
      if (block.type === "tool_use") ids.push(block.id as string);
    }
  }
  return ids;
}

function toolResultIds(body: JsonObject): string[] {
  const ids: string[] = [];
  for (const message of messagesOf(body)) {
    for (const block of message.content as JsonObject[]) {
      if (block.type === "tool_result") ids.push(block.tool_use_id as string);
    }
  }
  return ids;
}

describe("optimizeContext gating", () => {
  test("disabled (no config) returns the original body reference", () => {
    const body = conversation();
    const { body: out, stats } = optimizeContext(body, undefined);
    expect(out).toBe(body);
    expect(stats.triggered).toBe(false);
  });

  test("disabled (enabled: false) returns the original body reference", () => {
    const body = conversation();
    const { body: out, stats } = optimizeContext(body, cfg({ enabled: false }));
    expect(out).toBe(body);
    expect(stats.triggered).toBe(false);
  });

  test("below the threshold returns the original body reference (cache prefix stable)", () => {
    const body = conversation();
    const { body: out, stats } = optimizeContext(
      body,
      cfg({ compactAboveTokens: estimateTokens(body) + 1000 }),
    );
    expect(out).toBe(body);
    expect(stats.triggered).toBe(false);
    expect(stats.toolResultsPruned).toBe(0);
    expect(stats.thinkingBlocksRemoved).toBe(0);
  });

  test("estimateTokens is the shared calibrated ruler: ceil(bytes / 2 x 1.1)", () => {
    // "{}" = 2 bytes -> ceil(2 / 2 x 1.1) = ceil(1.1) = 2
    expect(estimateTokens({})).toBe(2);
    // {"a":"12345678"} = 16 bytes -> ceil(8 x 1.1) = ceil(8.8)
    expect(estimateTokens({ a: "12345678" })).toBe(9);
    // ONE ruler with the context-window guard: the optimizer estimate is
    // byte-for-byte failover's estimate over the same serialization.
    const body = conversation();
    const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
    expect(estimateTokens(body)).toBe(estimateInputTokensFromBytes(bytes));
    // Calibrated on production traffic (JSON/code/base64 ~1.85-2.2 bytes per
    // token): 4,000 bytes is ~2,000 tokens (+10% margin), not the ~1,000 the
    // old bytes/4 prose heuristic reported — a ~2.2x undercount.
    expect(estimateInputTokensFromBytes(4000)).toBe(2200);
    expect(estimateInputTokensFromBytes(100)).toBe(55); // exact on round lengths
  });
});

describe("optimizeContext triggered pruning", () => {
  test("strips old thinking, keeps the recent turns' thinking", () => {
    const { body, stats } = optimizeContext(conversation(), cfg());
    expect(stats.triggered).toBe(true);
    // A (1) + B thinking/redacted (2) removed; C and D kept.
    expect(stats.thinkingBlocksRemoved).toBe(3);
    expect(contentOf(body, 1).map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(contentOf(body, 3).map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(contentOf(body, 5)[0]?.type).toBe("thinking");
    expect(contentOf(body, 7)[0]?.type).toBe("thinking");
  });

  test("prunes oversized old string tool_result content to a head+tail placeholder", () => {
    const { body, stats } = optimizeContext(conversation(), cfg());
    expect(stats.toolResultsPruned).toBeGreaterThanOrEqual(1);
    const block = contentOf(body, 2)[0] as JsonObject;
    expect(block.type).toBe("tool_result");
    expect(block.tool_use_id).toBe("t1");
    const content = block.content as string;
    expect(typeof content).toBe("string");
    expect(content.startsWith(PRUNED_MARKER_PREFIX)).toBe(true);
    expect(content).toContain(`${new TextEncoder().encode(LONG_STRING).length} bytes`);
    expect(content).toContain("sha256:");
    expect(content).toContain("HEAD-");
    expect(content).toContain("-TAIL");
    expect(content.length).toBeLessThan(LONG_STRING.length);
  });

  test("prunes old text-block-array tool_result content, preserving array shape", () => {
    const { body } = optimizeContext(conversation(), cfg());
    const block = contentOf(body, 4)[0] as JsonObject;
    expect(block.tool_use_id).toBe("t2");
    const content = block.content as JsonObject[];
    expect(Array.isArray(content)).toBe(true);
    expect(content).toHaveLength(1);
    expect(content[0]?.type).toBe("text");
    const text = content[0]?.text as string;
    expect(text.startsWith(PRUNED_MARKER_PREFIX)).toBe(true);
    expect(text).toContain("AAA");
    expect(text).toContain("-END");
  });

  test("recent tool_result (after the kept assistant turns) is untouched", () => {
    const { body } = optimizeContext(conversation(), cfg());
    const block = contentOf(body, 6)[0] as JsonObject;
    expect(block.content).toBe(LONG_STRING);
  });

  test("tool_use blocks and pairing are preserved; stats report the saving", () => {
    const original = conversation();
    const { body, stats } = optimizeContext(original, cfg());
    expect(toolUseIds(body)).toEqual(toolUseIds(original));
    expect(toolResultIds(body)).toEqual(toolResultIds(original));
    expect(stats.toolResultsPruned).toBe(2);
    expect(stats.bytesAfter).toBeLessThan(stats.bytesBefore);
  });

  test("the original body is not mutated", () => {
    const original = conversation();
    const snapshot = JSON.stringify(original);
    optimizeContext(original, cfg());
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  test("idempotent: a second pass changes nothing and returns the same reference", () => {
    const first = optimizeContext(conversation(), cfg());
    const second = optimizeContext(first.body, cfg());
    expect(second.body).toBe(first.body);
    expect(second.stats.toolResultsPruned).toBe(0);
    expect(second.stats.thinkingBlocksRemoved).toBe(0);
  });

  test("stripOldThinking: false leaves thinking, still prunes tool results", () => {
    const { body, stats } = optimizeContext(conversation(), cfg({ stripOldThinking: false }));
    expect(stats.thinkingBlocksRemoved).toBe(0);
    expect(contentOf(body, 1)[0]?.type).toBe("thinking");
    expect(stats.toolResultsPruned).toBe(2);
  });

  test("pruneOldToolResults: false leaves tool results, still strips thinking", () => {
    const { body, stats } = optimizeContext(conversation(), cfg({ pruneOldToolResults: false }));
    expect(stats.toolResultsPruned).toBe(0);
    expect((contentOf(body, 2)[0] as JsonObject).content).toBe(LONG_STRING);
    expect(stats.thinkingBlocksRemoved).toBe(3);
  });
});

describe("optimizeContext edge cases", () => {
  test("an old tool_result at/under the cap is left alone", () => {
    const body: JsonObject = {
      model: "m",
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "old" },
            { type: "tool_use", id: "t1", name: "Read", input: {} },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "short" }] },
        { role: "assistant", content: [{ type: "text", text: "recent" }] },
      ],
    };
    const { body: out, stats } = optimizeContext(body, cfg({ keepRecentAssistantTurns: 1 }));
    expect(stats.triggered).toBe(true);
    expect(stats.toolResultsPruned).toBe(0);
    expect((contentOf(out, 2)[0] as JsonObject).content).toBe("short");
  });

  test("unknown tool_result content shapes are left untouched", () => {
    const imageContent = [{ type: "image", source: { type: "url", url: "https://x/y.png" } }];
    const body: JsonObject = {
      model: "m",
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: imageContent },
            { type: "tool_result", tool_use_id: "t2", content: 42 },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "recent" }] },
        { role: "user", content: "next" },
      ],
    };
    const { body: out, stats } = optimizeContext(body, cfg({ keepRecentAssistantTurns: 1 }));
    expect(stats.toolResultsPruned).toBe(0);
    expect((contentOf(out, 2)[0] as JsonObject).content).toBe(imageContent);
    expect((contentOf(out, 2)[1] as JsonObject).content).toBe(42);
  });

  test("keepRecentAssistantTurns: 0 strips/prunes everything except the newest message", () => {
    const { body, stats } = optimizeContext(conversation(), cfg({ keepRecentAssistantTurns: 0 }));
    // A, B, C thinking removed; D is in the newest message and survives.
    expect(stats.thinkingBlocksRemoved).toBe(4);
    expect(contentOf(body, 7)[0]?.type).toBe("thinking");
    // t1, t2, t3 results pruned (t3's message is no longer the newest-guarded
    // recent zone, and mid-conversation).
    expect(stats.toolResultsPruned).toBe(3);
    expect(toolResultIds(body)).toEqual(["t1", "t2", "t3"]);
  });

  test("a thinking-only old assistant message keeps a placeholder text block", () => {
    const body: JsonObject = {
      model: "m",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "thinking", thinking: "only reasoning" }] },
        { role: "assistant", content: [{ type: "text", text: "recent" }] },
      ],
    };
    const { body: out, stats } = optimizeContext(body, cfg({ keepRecentAssistantTurns: 1 }));
    expect(stats.thinkingBlocksRemoved).toBe(1);
    const content = contentOf(out, 1);
    expect(content).toHaveLength(1);
    expect(content[0]?.type).toBe("text");
  });

  test("no messages array: triggered estimate still returns the original reference", () => {
    const body: JsonObject = { model: "m", system: "x".repeat(500) };
    const { body: out, stats } = optimizeContext(body, cfg());
    expect(out).toBe(body);
    expect(stats.triggered).toBe(true);
    expect(stats.toolResultsPruned).toBe(0);
  });

  test("placeholder detection: content already carrying the marker is skipped", () => {
    const already = `${PRUNED_MARKER_PREFIX}9999 bytes sha256:deadbeef]\n${"y".repeat(500)}`;
    const body: JsonObject = {
      model: "m",
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: already }] },
        { role: "assistant", content: [{ type: "text", text: "recent" }] },
        { role: "user", content: "next" },
      ],
    };
    const { body: out, stats } = optimizeContext(body, cfg({ keepRecentAssistantTurns: 1 }));
    expect(stats.toolResultsPruned).toBe(0);
    expect((contentOf(out, 2)[0] as JsonObject).content).toBe(already);
  });
});

describe("optimizeContext — keep=0 newest-assistant protection", () => {
  test("keepRecentAssistantTurns: 0 never strips thinking from the last assistant turn", () => {
    const body: JsonObject = {
      model: "m",
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "old reasoning" },
            { type: "tool_use", id: "t1", name: "Read", input: {} },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "short" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "newest reasoning" },
            { type: "tool_use", id: "t2", name: "Read", input: {} },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t2", content: LONG_STRING }],
        },
      ],
    };
    const { body: out, stats } = optimizeContext(body, cfg({ keepRecentAssistantTurns: 0 }));
    // assistantIndices = [1,3]; only the first assistant (index 1) is old.
    expect(stats.thinkingBlocksRemoved).toBe(1);
    expect(contentOf(out, 3)[0]?.type).toBe("thinking");
    // The trailing tool_result is in the newest message and never pruned.
    expect((contentOf(out, 4)[0] as JsonObject).content).toBe(LONG_STRING);
  });
});

describe("optimizeContext — MCP-normalization ordering", () => {
  test("an MCP-derived tool_result is pruned after MCP normalization runs first", () => {
    const mcpBody: JsonObject = {
      model: "m",
      messages: [
        { role: "user", content: "read it" },
        {
          role: "assistant",
          content: [
            { type: "mcp_tool_use", id: "call_1", name: "read", server_name: "fs", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "mcp_tool_result",
              tool_use_id: "call_1",
              content: [{ type: "text", text: LONG_STRING }],
            },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "recent" }] },
      ],
    };
    // The optimizer's contract: the server must MCP-normalize BEFORE pruning,
    // so the MCP result content is visible as a standard tool_result.
    const normalized = normalizeMcpContentBlocks(mcpBody).body;
    const { body, stats } = optimizeContext(normalized, cfg({ keepRecentAssistantTurns: 1 }));
    expect(stats.toolResultsPruned).toBe(1);
    const block = (body.messages as JsonObject[])[2]?.content as JsonObject[];
    expect(block[0]?.type).toBe("tool_result");
    const content = (block[0] as JsonObject).content as JsonObject[];
    expect(String(content[0]?.text)).toContain(PRUNED_MARKER_PREFIX);
  });
});

describe("optimizeContext — frozen compaction frontier + hysteresis", () => {
  const huge = "x".repeat(2000);
  // Threshold sized for the calibrated estimate: the full body (~2.3 KB →
  // ~1.26k tokens) and the huge tail (~4.2 KB → ~2.3k) both exceed it, the
  // one-turn "minor" tail (~156 bytes → 86 tokens) does not.
  const THRESHOLD = 200;

  function growingConversation(tail: unknown[]): JsonObject {
    return {
      model: "m",
      messages: [
        { role: "user", content: "start" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: huge }] },
        { role: "assistant", content: [{ type: "text", text: "recent" }] },
        ...tail,
      ],
    };
  }

  test("the frontier freezes at first compaction and stays byte-stable for the same session", () => {
    const store = createCompactionFrontierStore();
    const opts = { sessionId: "sess-1", frontierStore: store };
    const config = cfg({ compactAboveTokens: THRESHOLD, keepRecentAssistantTurns: 1 });

    const first = optimizeContext(growingConversation([]), config, opts);
    expect(first.stats.triggered).toBe(true);
    expect(first.stats.frontier).toBe(3);
    const firstBytes = JSON.stringify(first.body);

    // Same body, same session: identical bytes (frontier frozen at 3).
    const second = optimizeContext(growingConversation([]), config, opts);
    expect(second.stats.frontier).toBe(3);
    expect(JSON.stringify(second.body)).toBe(firstBytes);
  });

  test("hysteresis: minor tail growth keeps the frozen frontier; a large tail re-freezes it", () => {
    const store = createCompactionFrontierStore();
    const opts = { sessionId: "sess-1", frontierStore: store };
    const config = cfg({ compactAboveTokens: THRESHOLD, keepRecentAssistantTurns: 1 });

    const first = optimizeContext(growingConversation([]), config, opts);
    expect(first.stats.frontier).toBe(3);

    // One more assistant turn advances the natural boundary to 4, but the tail
    // (messages >= 3) is tiny, so the frozen frontier stays 3 — cache-stable.
    const smallTail = optimizeContext(
      growingConversation([{ role: "assistant", content: [{ type: "text", text: "second" }] }]),
      config,
      opts,
    );
    expect(smallTail.stats.frontier).toBe(3);

    // A huge tail alone re-triggers the threshold -> the frontier advances once.
    const bigTail = optimizeContext(
      growingConversation([
        { role: "assistant", content: [{ type: "text", text: "second" }] },
        { role: "user", content: huge + huge },
      ]),
      config,
      opts,
    );
    expect(bigTail.stats.frontier).toBe(4);
  });

  test("a shrinking conversation re-freezes the frontier at the smaller natural boundary", () => {
    const store = createCompactionFrontierStore();
    const opts = { sessionId: "sess-1", frontierStore: store };
    const config = cfg({ compactAboveTokens: THRESHOLD, keepRecentAssistantTurns: 1 });

    const first = optimizeContext(growingConversation([]), config, opts);
    expect(first.stats.frontier).toBe(3);
    // Truncate to a single assistant: natural boundary is now 1 (< frozen 3).
    const shrunk = optimizeContext(
      {
        model: "m",
        messages: [
          { role: "user", content: "start" },
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: huge }] },
        ],
      },
      config,
      opts,
    );
    expect(shrunk.stats.frontier).toBe(1);
  });

  test("without a session id the frontier stays deterministic (stateless)", () => {
    const config = cfg({ compactAboveTokens: THRESHOLD, keepRecentAssistantTurns: 1 });
    const a = optimizeContext(growingConversation([]), config);
    const b = optimizeContext(growingConversation([]), config);
    expect(a.stats.frontier).toBe(3);
    expect(JSON.stringify(a.body)).toBe(JSON.stringify(b.body));
  });
});

describe("optimizeContext — placeholder grammar, caps, surrogate safety, metadata", () => {
  function toolResultBody(content: unknown): JsonObject {
    return {
      model: "m",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content }] },
        { role: "assistant", content: [{ type: "text", text: "recent" }] },
        { role: "user", content: "next" },
      ],
    };
  }

  function prunedText(body: JsonObject): string {
    return String((contentOf(body, 2)[0] as JsonObject).content);
  }

  test("a content that only STARTS with the marker prefix is still pruned (exact grammar)", () => {
    const fakeMarker = `${PRUNED_MARKER_PREFIX}not-a-valid-marker]\n${"y".repeat(500)}`;
    const { body, stats } = optimizeContext(
      toolResultBody(fakeMarker),
      cfg({ keepRecentAssistantTurns: 1 }),
    );
    expect(stats.toolResultsPruned).toBe(1);
    expect(prunedText(body).startsWith(PRUNED_MARKER_PREFIX)).toBe(true);
  });

  test("a placeholder that would not shrink the content returns the original (never grow)", () => {
    const content = "shortish";
    const { body, stats } = optimizeContext(
      toolResultBody(content),
      cfg({ keepRecentAssistantTurns: 1, maxOldToolResultChars: 1 }),
    );
    expect(stats.toolResultsPruned).toBe(0);
    expect((contentOf(body, 2)[0] as JsonObject).content).toBe(content);
  });

  test("placeholder slicing never splits a surrogate pair", () => {
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const n = s.charCodeAt(i + 1);
          if (n < 0xdc00 || n > 0xdfff) return true;
          i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true;
        }
      }
      return false;
    };
    const emojiContent = "😀".repeat(60); // 120 UTF-16 code units
    const { body, stats } = optimizeContext(
      toolResultBody(emojiContent),
      cfg({ keepRecentAssistantTurns: 1, maxOldToolResultChars: 61 }), // odd head budget
    );
    expect(stats.toolResultsPruned).toBe(1);
    expect(hasLoneSurrogate(prunedText(body))).toBe(false);
  });

  test("text-block-array pruning preserves pass-through block metadata (cache_control)", () => {
    const body = toolResultBody([
      { type: "text", text: LONG_ARRAY_HEAD, cache_control: { type: "ephemeral" } },
      { type: "text", text: LONG_ARRAY_TAIL },
    ]);
    const { body: out } = optimizeContext(body, cfg({ keepRecentAssistantTurns: 1 }));
    const content = (contentOf(out, 2)[0] as JsonObject).content as JsonObject[];
    expect(content).toHaveLength(1);
    expect(content[0]?.type).toBe("text");
    expect(content[0]?.cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("optimizeContext — byte accounting + non-iterable content", () => {
  test("a precomputed byte length is honored (no re-serialization)", () => {
    const body = conversation();
    const { body: out, stats } = optimizeContext(body, cfg(), { bytes: 4 });
    expect(out).toBe(body);
    expect(stats.triggered).toBe(false);
    expect(stats.estimatedTokens).toBe(3); // ceil(4 / 2 x 1.1) = ceil(2.2)
  });

  test("a disabled pass reports the precomputed bytes without serializing", () => {
    const body = conversation();
    const { body: out, stats } = optimizeContext(body, undefined, { bytes: 100 });
    expect(out).toBe(body);
    expect(stats.triggered).toBe(false);
    expect(stats.arm).toBe("active"); // inert: nothing is persisted for a disabled pass
    expect(stats.bytesBefore).toBe(100);
    expect(stats.estimatedTokens).toBe(55); // ceil(100 / 2 x 1.1)
  });

  test("messages with non-array content are left untouched", () => {
    const body: JsonObject = {
      model: "m",
      messages: [
        { role: "user", content: "start" },
        { role: "assistant", content: "plain string assistant" },
        { role: "user", content: "next" },
      ],
    };
    const { body: out, stats } = optimizeContext(body, cfg({ keepRecentAssistantTurns: 0 }));
    expect(out).toBe(body);
    expect(stats.toolResultsPruned).toBe(0);
    expect(stats.thinkingBlocksRemoved).toBe(0);
  });
});

describe("optimizeContext — A/B experiment arm (option `arm`)", () => {
  test("default arm is active: a triggered pass reports arm 'active'", () => {
    const { stats } = optimizeContext(conversation(), cfg());
    expect(stats.arm).toBe("active");
    expect(stats.triggered).toBe(true);
  });

  test("control arm forwards the ORIGINAL reference untouched and records triggered=false", () => {
    const store = createCompactionFrontierStore();
    const original = conversation();
    const snapshot = JSON.stringify(original);
    const { body, stats } = optimizeContext(original, cfg(), {
      sessionId: "sess-ctl",
      frontierStore: store,
      arm: "control",
    });
    // Same reference — the cache prefix is untouched; never mutated either.
    expect(body).toBe(original);
    expect(JSON.stringify(original)).toBe(snapshot);
    // The estimate is still reported so the per-turn row shows how close the
    // control turn came to the threshold (here: far above it).
    expect(stats).toEqual({
      arm: "control",
      triggered: false,
      estimatedTokens: estimateTokens(original),
      bytesBefore: new TextEncoder().encode(snapshot).length,
      bytesAfter: new TextEncoder().encode(snapshot).length,
      thinkingBlocksRemoved: 0,
      toolResultsPruned: 0,
      frontier: 0,
    });
    expect(stats.estimatedTokens).toBeGreaterThan(cfg().compactAboveTokens);
    // No compaction happened, so no frontier was frozen for the session.
    expect(store.get("sess-ctl")).toBeUndefined();
  });

  test("control arm never fires onPruned, however far above the threshold", () => {
    let pruned = 0;
    const original = conversation();
    const { body, stats } = optimizeContext(original, cfg({ compactAboveTokens: 1 }), {
      arm: "control",
      onPruned: () => {
        pruned++;
      },
    });
    expect(body).toBe(original);
    expect(stats.triggered).toBe(false);
    expect(pruned).toBe(0);
  });

  test("the same body on the explicit active arm DOES prune (arms differ only by the option)", () => {
    const original = conversation();
    const active = optimizeContext(original, cfg(), { arm: "active" });
    expect(active.body).not.toBe(original);
    expect(active.stats.arm).toBe("active");
    expect(active.stats.triggered).toBe(true);
    expect(active.stats.toolResultsPruned).toBe(2);
    expect(active.stats.thinkingBlocksRemoved).toBe(3);
    const control = optimizeContext(original, cfg(), { arm: "control" });
    expect(control.body).toBe(original);
    expect(control.stats.arm).toBe("control");
  });

  test("a below-threshold active pass reports arm 'active' and triggered=false", () => {
    const body = conversation();
    const { body: out, stats } = optimizeContext(
      body,
      cfg({ compactAboveTokens: estimateTokens(body) + 1000 }),
    );
    expect(out).toBe(body);
    expect(stats.arm).toBe("active");
    expect(stats.triggered).toBe(false);
  });
});

describe("createCompactionFrontierStore bounds", () => {
  test("expires entries after ttlMs using the injectable clock", () => {
    let nowMs = 0;
    const store = createCompactionFrontierStore({ ttlMs: 1000, now: () => nowMs });
    store.set("sess", 3);
    nowMs = 500;
    expect(store.get("sess")).toBe(3);
    nowMs = 1501;
    expect(store.get("sess")).toBeUndefined();
  });

  test("evicts the oldest entry past maxEntries (LRU)", () => {
    const store = createCompactionFrontierStore({ maxEntries: 2 });
    store.set("a", 1);
    store.set("b", 2);
    // Touch "a" so "b" is the least-recently-used, then add a third.
    expect(store.get("a")).toBe(1);
    store.set("c", 3);
    expect(store.get("b")).toBeUndefined();
    expect(store.get("a")).toBe(1);
    expect(store.get("c")).toBe(3);
  });
});
