/**
 * Shared upstream/relay helper tests — hermetic (no network).
 *
 * Covers Task 23 (parseJsonObject / parseUpstreamJson trust-boundary
 * validation) + Task 27 (assertUpstreamOk / relayHeadersFrom).
 */
import { describe, expect, test } from "bun:test";
import { BadRequestError, PayloadTooLargeError, UpstreamError } from "../src/errors.ts";
import type { IRResponse } from "../src/ir/types.ts";
import {
  assertInboundLimits,
  assertMessageContentIterable,
  assertUpstreamOk,
  coerceToolInput,
  estimateTokensFromChars,
  hasOwn,
  irToAnthropicResponse,
  isCustomTool,
  MAX_JSON_DEPTH,
  MAX_TOOL_RESULT_CHARS,
  MAX_UPSTREAM_BODY_BYTES,
  normalizeImageSource,
  PASSTHROUGH_RELAY_HEADERS,
  parseJsonObject,
  parseUpstreamJson,
  readBodyWithLimit,
  readUpstreamText,
  relayHeadersFrom,
  sanitizeToolCallId,
  toolResultContentToString,
  validateInboundBlock,
} from "../src/paths/relay.ts";
import type { RouteTarget } from "../src/router.ts";

// Minimal RouteTarget stub (only path + invocationId are read by the helpers).
const route = { path: "https://x/model/m/converse", invocationId: "m-1" } as unknown as RouteTarget;

describe("parseJsonObject", () => {
  test("returns the parsed object for a JSON object", () => {
    expect(parseJsonObject('{"a":1,"b":"x"}')).toEqual({ a: 1, b: "x" });
  });

  test("throws BadRequestError on invalid JSON", () => {
    expect(() => parseJsonObject("{not json")).toThrow(BadRequestError);
    expect(() => parseJsonObject("{not json")).toThrow(/not valid JSON/);
  });

  test("throws BadRequestError on a non-object (array / scalar / null)", () => {
    expect(() => parseJsonObject("[1,2,3]")).toThrow(/must be a JSON object/);
    expect(() => parseJsonObject('"a string"')).toThrow(/must be a JSON object/);
    expect(() => parseJsonObject("42")).toThrow(/must be a JSON object/);
    expect(() => parseJsonObject("null")).toThrow(/must be a JSON object/);
  });

  test("uses the provided label in the error message", () => {
    expect(() => parseJsonObject("[]", "Upstream body")).toThrow(
      /Upstream body must be a JSON object/,
    );
  });
});

describe("assertUpstreamOk", () => {
  test("resolves for a 2xx response", async () => {
    const res = new Response("{}", { status: 200 });
    await expect(assertUpstreamOk(res, route)).resolves.toBeUndefined();
  });

  test("throws UpstreamError with body + context for a non-2xx response", async () => {
    const res = new Response('{"error":"nope"}', { status: 503 });
    try {
      await assertUpstreamOk(res, route);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(UpstreamError);
      const ue = err as UpstreamError;
      expect(ue.status).toBe(503);
      expect(ue.upstreamBody).toBe('{"error":"nope"}');
      expect(ue.context).toEqual({ route: route.path, model: route.invocationId });
    }
  });

  test("requireBody: throws a 502 (not a 200 error envelope) when the body is null", async () => {
    // A 204 has a null body.
    const res = new Response(null, { status: 204 });
    try {
      await assertUpstreamOk(res, route, { requireBody: true });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(UpstreamError);
      const ue = err as UpstreamError;
      expect(ue.status).toBe(502);
      expect(ue.message).toBe("Upstream returned an empty response body");
    }
    // Without requireBody, a null-body 2xx is fine.
    await expect(
      assertUpstreamOk(new Response(null, { status: 204 }), route),
    ).resolves.toBeUndefined();
  });

  test("truncates a large upstream error body (bounded read, not unbounded buffering)", async () => {
    const big = "y".repeat(MAX_UPSTREAM_BODY_BYTES + 64);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const res = new Response(stream, { status: 500 });
    let thrown: unknown;
    try {
      await assertUpstreamOk(res, route);
      throw new Error("should have thrown");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(UpstreamError);
    const ue = thrown as UpstreamError;
    expect(ue.status).toBe(500);
    expect(ue.upstreamBody ?? "").toContain("upstream body truncated");
    expect((ue.upstreamBody ?? "").length).toBeLessThan(big.length);
  });
});

describe("parseUpstreamJson", () => {
  test("returns the parsed object for a JSON object body", async () => {
    const res = new Response('{"output":{"x":1}}', { status: 200 });
    expect(await parseUpstreamJson<{ output: { x: number } }>(res, route)).toEqual({
      output: { x: 1 },
    });
  });

  test("throws a 502 UpstreamError on a non-JSON body", async () => {
    const res = new Response("<html>gateway error</html>", { status: 200 });
    await expect(parseUpstreamJson(res, route)).rejects.toMatchObject({ status: 502 });
  });

  test("throws a 502 UpstreamError on a non-object JSON body", async () => {
    const res = new Response("[1,2,3]", { status: 200 });
    await expect(parseUpstreamJson(res, route)).rejects.toMatchObject({ status: 502 });
  });

  test("throws a 502 UpstreamError when the upstream JSON nests deeper than the limit", async () => {
    // A Response body is single-use, so build a fresh one per assertion.
    const deepResponse = () => {
      let deep = "true";
      for (let i = 0; i < MAX_JSON_DEPTH + 2; i++) deep = `{"a":${deep}}`;
      return new Response(deep, { status: 200 });
    };
    await expect(parseUpstreamJson(deepResponse(), route)).rejects.toMatchObject({ status: 502 });
    await expect(parseUpstreamJson(deepResponse(), route)).rejects.toThrow(/nests deeper than/);
  });

  test("throws a 502 UpstreamError when the upstream body exceeds the size cap", async () => {
    // A Response body is single-use, so build a fresh one per assertion.
    const oversizedResponse = () => {
      const chunk = new Uint8Array(64 * 1024).fill(32); // spaces — invalid JSON, cap fires first
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < 20; i++) c.enqueue(chunk); // 20 * 64 KiB = 1.25 MiB
          c.close();
        },
      });
      return new Response(stream, { status: 200 });
    };
    await expect(parseUpstreamJson(oversizedResponse(), route)).rejects.toMatchObject({
      status: 502,
    });
    await expect(parseUpstreamJson(oversizedResponse(), route)).rejects.toThrow(
      /exceeds the .*-byte limit/,
    );
  });
});

describe("relayHeadersFrom", () => {
  test("copies only the named present headers", () => {
    const res = new Response("ok", {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store", "x-other": "1" },
    });
    expect(relayHeadersFrom(res, PASSTHROUGH_RELAY_HEADERS)).toEqual({
      "content-type": "application/json",
      "cache-control": "no-store",
    });
  });

  test("omits headers that are absent", () => {
    const res = new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    expect(relayHeadersFrom(res, PASSTHROUGH_RELAY_HEADERS)).toEqual({
      "content-type": "text/plain",
    });
  });
});

describe("irToAnthropicResponse", () => {
  test("maps text/tool_use/tool_result/image blocks + flat usage", () => {
    const ir: IRResponse = {
      role: "assistant",
      content: [
        { type: "text", text: "hi" },
        { type: "tool_use", id: "t1", name: "calc", input: { a: 1 } },
        { type: "tool_result", toolUseId: "t1", content: "42" },
        { type: "image", mediaType: "image/png", data: "AAAA" },
      ],
      stopReason: "end_turn",
      usage: { inputTokens: 5, outputTokens: 7 },
    };
    const out = irToAnthropicResponse(ir, "my-model");
    expect(out.type).toBe("message");
    expect(out.model).toBe("my-model");
    expect(out.stop_reason).toBe("end_turn");
    expect(out.content).toEqual([
      { type: "text", text: "hi" },
      { type: "tool_use", id: "t1", name: "calc", input: { a: 1 } },
      { type: "tool_result", tool_use_id: "t1", content: "42" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
    expect(out.usage).toEqual({ input_tokens: 5, output_tokens: 7 });
    expect(String(out.id).startsWith("msg_")).toBe(true);
  });

  test("serializes a url-source IR image as an Anthropic url source", () => {
    const ir: IRResponse = {
      role: "assistant",
      content: [{ type: "image", mediaType: "image/png", url: "https://example.com/img.png" }],
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
    const out = irToAnthropicResponse(ir, "m");
    expect(out.content).toEqual([
      { type: "image", source: { type: "url", url: "https://example.com/img.png" } },
    ]);
  });

  test("SR9: emits stop_sequence from the IR when present, else null", () => {
    const base: IRResponse = {
      role: "assistant",
      content: [{ type: "text", text: "x" }],
      stopReason: "stop_sequence",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
    expect(irToAnthropicResponse({ ...base, stopSequence: "BLUE" }, "m").stop_sequence).toBe(
      "BLUE",
    );
    expect(irToAnthropicResponse(base, "m").stop_sequence).toBeNull();
  });

  test("emits cache_read / cache_creation usage only when the IR carries them", () => {
    const ir: IRResponse = {
      role: "assistant",
      content: [{ type: "text", text: "x" }],
      stopReason: "end_turn",
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadInputTokens: 3,
        cacheWriteInputTokens: 4,
      },
    };
    const out = irToAnthropicResponse(ir, "m");
    expect(out.usage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 4,
    });
  });

  // OpenAI-wire prompt_tokens INCLUDES the cached subset; the Anthropic face
  // must report input_tokens EXCLUDING it (the mantle path passes the flag).
  test("inputTokensIncludeCached subtracts the cached subset at the emitter (Path M)", () => {
    const ir: IRResponse = {
      role: "assistant",
      content: [{ type: "text", text: "x" }],
      stopReason: "end_turn",
      usage: {
        inputTokens: 1700, // raw OpenAI prompt_tokens (cached 1650 included)
        outputTokens: 7,
        cacheReadInputTokens: 1650,
      },
    };
    const out = irToAnthropicResponse(ir, "m", { inputTokensIncludeCached: true });
    expect(out.usage).toEqual({
      input_tokens: 50, // 1700 - 1650 — Anthropic semantics
      output_tokens: 7,
      cache_read_input_tokens: 1650,
    });
    // The raw IR is never modified — only the emitted body normalizes.
    expect(ir.usage.inputTokens).toBe(1700);
  });

  test("inputTokensIncludeCached with no cached subset emits input unchanged", () => {
    const ir: IRResponse = {
      role: "assistant",
      content: [{ type: "text", text: "x" }],
      stopReason: "end_turn",
      usage: { inputTokens: 1700, outputTokens: 7 },
    };
    const out = irToAnthropicResponse(ir, "m", { inputTokensIncludeCached: true });
    expect(out.usage).toEqual({ input_tokens: 1700, output_tokens: 7 });
  });

  test("inputTokensIncludeCached clamps at zero when cached exceeds input (defensive)", () => {
    const ir: IRResponse = {
      role: "assistant",
      content: [{ type: "text", text: "x" }],
      stopReason: "end_turn",
      usage: { inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 300 },
    };
    const out = irToAnthropicResponse(ir, "m", { inputTokensIncludeCached: true });
    expect((out.usage as Record<string, unknown>).input_tokens).toBe(0);
  });

  test("serializes a thinking block WITH its signature (signed, e.g. Converse)", () => {
    const ir: IRResponse = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "let me reason", signature: "sig-abc" },
        { type: "text", text: "answer" },
      ],
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
    const out = irToAnthropicResponse(ir, "m");
    expect(out.content).toEqual([
      { type: "thinking", thinking: "let me reason", signature: "sig-abc" },
      { type: "text", text: "answer" },
    ]);
  });

  test("serializes a thinking block WITHOUT a signature (unsigned, e.g. OpenAI reasoning)", () => {
    const ir: IRResponse = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "unsigned reasoning" }],
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
    const out = irToAnthropicResponse(ir, "m");
    // No fabricated signature: the key must be absent, not null/empty.
    expect(out.content).toEqual([{ type: "thinking", thinking: "unsigned reasoning" }]);
    const block = (out.content as Record<string, unknown>[])[0];
    expect(block && "signature" in block).toBe(false);
  });

  test("assertNever default throws on an unknown IR block type (defensive)", () => {
    // The switch is exhaustive over IRContentBlock, so the default arm is
    // unreachable through the type system — exercise it directly so it stays a
    // loud failure rather than a silent fall-through if the union ever drifts.
    const ir = {
      role: "assistant",
      content: [{ type: "wat" }],
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1 },
    } as unknown as IRResponse;
    expect(() => irToAnthropicResponse(ir, "m")).toThrow(/Unexpected value did not match any case/);
  });
});

describe("coerceToolInput (G10/SEC-10)", () => {
  test("valid JSON object is returned as-is", () => {
    expect(coerceToolInput('{"city":"Paris","n":2}')).toEqual({ city: "Paris", n: 2 });
  });

  test("empty / undefined arguments -> {}", () => {
    expect(coerceToolInput("")).toEqual({});
    expect(coerceToolInput(undefined)).toEqual({});
  });

  test("truncated / malformed JSON -> {}", () => {
    expect(coerceToolInput('{"city":')).toEqual({});
    expect(coerceToolInput("{not valid")).toEqual({});
  });

  test("non-object JSON (string/number/array/null) -> {}", () => {
    expect(coerceToolInput('"just a string"')).toEqual({});
    expect(coerceToolInput("42")).toEqual({});
    expect(coerceToolInput("[1,2,3]")).toEqual({});
    expect(coerceToolInput("null")).toEqual({});
  });
});

describe("estimateTokensFromChars (PC7)", () => {
  test("returns 0 for empty output", () => {
    expect(estimateTokensFromChars(0)).toBe(0);
    expect(estimateTokensFromChars(-5)).toBe(0);
  });

  test("estimates ~1 token per 4 chars, rounding up, min 1", () => {
    expect(estimateTokensFromChars(1)).toBe(1);
    expect(estimateTokensFromChars(4)).toBe(1);
    expect(estimateTokensFromChars(5)).toBe(2);
    expect(estimateTokensFromChars(400)).toBe(100);
  });
});

describe("sanitizeToolCallId (G3/SR8)", () => {
  test("passes an already-valid id through unchanged", () => {
    expect(sanitizeToolCallId("call_abc-123")).toBe("call_abc-123");
  });

  test("replaces disallowed characters with underscore", () => {
    expect(sanitizeToolCallId("toolu:01ABC/xyz.def")).toBe("toolu_01ABC_xyz_def");
  });

  test("is deterministic — a tool_use id and its tool_result id sanitize identically", () => {
    const raw = "toolu_01A#b@c";
    expect(sanitizeToolCallId(raw)).toBe(sanitizeToolCallId(raw));
  });

  test("falls back to a stable placeholder for an empty/all-invalid id", () => {
    expect(sanitizeToolCallId("")).toBe("tool_call");
  });
});

describe("normalizeImageSource (TC6)", () => {
  test("base64 with a supported media_type passes through", () => {
    const out = normalizeImageSource({ type: "base64", media_type: "image/jpeg", data: "abc" });
    expect(out).toEqual({ mediaType: "image/jpeg", data: "abc" });
  });

  test("base64 with an unknown media_type defaults to image/png", () => {
    const out = normalizeImageSource({ type: "base64", media_type: "image/tiff", data: "abc" });
    expect(out?.mediaType).toBe("image/png");
    expect(out?.data).toBe("abc");
  });

  test("url source is normalized (no media_type)", () => {
    const out = normalizeImageSource({ type: "url", url: "https://x/img.png" });
    expect(out).toEqual({ mediaType: "", url: "https://x/img.png" });
  });

  test("malformed / unrecognized sources return undefined", () => {
    expect(normalizeImageSource(null)).toBeUndefined();
    expect(normalizeImageSource({ type: "base64", media_type: "image/png" })).toBeUndefined();
    expect(normalizeImageSource({ type: "url" })).toBeUndefined();
    expect(normalizeImageSource({ type: "other", data: "x" })).toBeUndefined();
  });
});

describe("assertInboundLimits (SEC-4)", () => {
  const limits = { maxMessages: 3, maxContentBlocksPerMessage: 2, maxTools: 2 };

  test("passes a request within all caps", () => {
    expect(() =>
      assertInboundLimits(
        {
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          tools: [{ name: "t", input_schema: {} }],
        },
        limits,
      ),
    ).not.toThrow();
  });

  test("rejects too many messages", () => {
    const messages = Array.from({ length: 4 }, () => ({ role: "user", content: "x" }));
    expect(() => assertInboundLimits({ messages }, limits)).toThrow(BadRequestError);
    expect(() => assertInboundLimits({ messages }, limits)).toThrow(/exceeding the 3 limit/);
  });

  test("rejects too many content blocks in a message", () => {
    const content = [
      { type: "text", text: "a" },
      { type: "text", text: "b" },
      { type: "text", text: "c" },
    ];
    expect(() => assertInboundLimits({ messages: [{ role: "user", content }] }, limits)).toThrow(
      /content blocks, exceeding/,
    );
  });

  test("rejects too many tools", () => {
    const tools = [{ name: "a" }, { name: "b" }, { name: "c" }];
    expect(() => assertInboundLimits({ tools }, limits)).toThrow(/tools, exceeding the 2 limit/);
  });

  test("ignores non-array messages/tools (shape validated elsewhere)", () => {
    expect(() => assertInboundLimits({ messages: "nope", tools: 5 }, limits)).not.toThrow();
  });
});

describe("SEC-3 DoS guards", () => {
  test("rejects JSON nested deeper than the depth limit (400)", () => {
    let deep = "true";
    for (let i = 0; i < 80; i++) deep = `{"a":${deep}}`;
    expect(() => parseJsonObject(deep)).toThrow(BadRequestError);
    expect(() => parseJsonObject(deep)).toThrow(/nests deeper than/);
  });

  test("accepts JSON within the depth limit", () => {
    let ok = "1";
    for (let i = 0; i < 10; i++) ok = `{"a":${ok}}`;
    expect(() => parseJsonObject(ok)).not.toThrow();
  });

  test("truncates an oversized tool-result string with a marker", () => {
    const huge = "x".repeat(MAX_TOOL_RESULT_CHARS + 10_000);
    const out = toolResultContentToString(huge);
    expect(out.length).toBeLessThan(huge.length);
    expect(out).toContain("tool result truncated");
    expect(out.startsWith("x".repeat(100))).toBe(true);
  });

  test("leaves a normal tool-result untouched", () => {
    expect(toolResultContentToString("small result")).toBe("small result");
  });
});

describe("parseJsonObject prototype-pollution guard (SEC-2)", () => {
  test("strips __proto__ and does not pollute Object.prototype", () => {
    const obj = parseJsonObject('{"a":1,"__proto__":{"polluted":true}}');
    expect(obj.a).toBe(1);
    expect(Object.hasOwn(obj, "__proto__")).toBe(false);
    // Nothing leaked onto the global prototype.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("strips constructor/prototype keys anywhere in the tree", () => {
    const obj = parseJsonObject(
      '{"messages":[{"role":"user","constructor":"x","nested":{"prototype":"y","ok":1}}]}',
    ) as { messages: Array<Record<string, unknown>> };
    const m = obj.messages[0] as Record<string, unknown>;
    expect(Object.hasOwn(m, "constructor")).toBe(false);
    const nested = m.nested as Record<string, unknown>;
    expect(Object.hasOwn(nested, "prototype")).toBe(false);
    expect(nested.ok).toBe(1);
  });

  test("hasOwn ignores inherited keys", () => {
    const obj = parseJsonObject('{"real":1}');
    expect(hasOwn(obj, "real")).toBe(true);
    expect(hasOwn(obj, "toString")).toBe(false); // inherited, not own
  });
});

describe("parseJsonObject single-traversal strip (E2)", () => {
  // The pollution strip and the depth cap now share ONE walk (a plain JSON.parse
  // + this traversal) instead of a parse reviver followed by a second pass. The
  // SEC-2 guarantee is unchanged and must hold at EVERY depth, arrays included.
  test("strips pollution keys nested inside objects AND arrays at every depth", () => {
    const raw =
      '{"messages":[{"role":"user","content":[{"type":"text",' +
      '"constructor":"x","prototype":"y","text":"hi"}]}],' +
      '"outer":{"inner":{"__proto__":{"polluted":true},"ok":1}}}';
    const obj = parseJsonObject(raw) as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
      outer: { inner: Record<string, unknown> };
    };
    const block = obj.messages[0]?.content[0] as Record<string, unknown>;
    expect(Object.hasOwn(block, "constructor")).toBe(false);
    expect(Object.hasOwn(block, "prototype")).toBe(false);
    expect(block.text).toBe("hi"); // neighbours survive

    const inner = obj.outer.inner;
    expect(Object.hasOwn(inner, "__proto__")).toBe(false);
    expect(inner.ok).toBe(1); // sibling of a stripped deep key survives
    // Nothing leaked onto the global prototype.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("throws at exactly MAX_JSON_DEPTH+1, accepts exactly MAX_JSON_DEPTH", () => {
    const wrap = (n: number): string => {
      let s = "true";
      for (let i = 0; i < n; i++) s = `{"a":${s}}`;
      return s;
    };
    expect(() => parseJsonObject(wrap(MAX_JSON_DEPTH))).not.toThrow();
    expect(() => parseJsonObject(wrap(MAX_JSON_DEPTH + 1))).toThrow(BadRequestError);
    expect(() => parseJsonObject(wrap(MAX_JSON_DEPTH + 1))).toThrow(/nests deeper than/);
  });

  test("still parses a valid deep-but-legal payload with its values intact", () => {
    let inner: Record<string, unknown> = { leaf: 42 };
    for (let i = 0; i < 20; i++) inner = { nested: inner };
    const parsed = parseJsonObject(JSON.stringify(inner)) as Record<string, unknown>;
    let node: unknown = parsed;
    for (let i = 0; i < 20; i++) node = (node as Record<string, unknown>).nested;
    expect((node as Record<string, unknown>).leaf).toBe(42);
  });
});

describe("readBodyWithLimit (SEC-1)", () => {
  test("returns the body AND its raw byte length when under the limit", async () => {
    const req = new Request("http://x/", { method: "POST", body: '{"a":1}' });
    expect(await readBodyWithLimit(req, 1024)).toEqual({ text: '{"a":1}', bytes: 7 });
  });

  test("the byte length counts UTF-8 bytes, not code units", async () => {
    // "é" is 2 UTF-8 bytes; the body's raw size must be reported as such.
    const body = '{"a":"é"}';
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(body));
        c.close();
      },
    });
    const req = { headers: { get: () => null }, body: stream, text: async () => "unused" };
    const { text, bytes } = await readBodyWithLimit(req, 1024);
    expect(text).toBe(body);
    expect(bytes).toBe(Buffer.byteLength(body, "utf8"));
    expect(bytes).toBe(body.length + 1); // one extra byte for é
  });

  test("fast-rejects via Content-Length before reading (413)", async () => {
    const req = {
      headers: { get: (n: string) => (n === "content-length" ? "999999" : null) },
      text: async () => {
        throw new Error("must not read the body when Content-Length over limit");
      },
    };
    await expect(readBodyWithLimit(req, 1024)).rejects.toThrow(PayloadTooLargeError);
    await expect(readBodyWithLimit(req, 1024)).rejects.toThrow(/exceeds the 1024-byte limit/);
  });

  test("swallows a releaseLock throw from an already-released reader", async () => {
    const req = {
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => ({ done: true, value: undefined }),
          releaseLock: () => {
            throw new Error("already released");
          },
          cancel: async () => {},
        }),
      },
      text: async () => "unused",
    };
    expect(await readBodyWithLimit(req as never, 1024)).toEqual({ text: "", bytes: 0 });
  });

  test("streamed cap: aborts a chunked body that exceeds the limit (413)", async () => {
    // A stream with no Content-Length that emits more than the cap.
    const big = new Uint8Array(4096).fill(65);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(big);
        c.enqueue(big);
        c.close();
      },
    });
    const req = {
      headers: { get: () => null },
      body: stream,
      text: async () => "unused",
    };
    await expect(readBodyWithLimit(req, 4096)).rejects.toThrow(PayloadTooLargeError);
  });
});

describe("readUpstreamText (SEC-3 bounded upstream read)", () => {
  test("returns the body unchanged when under the limit", async () => {
    const res = new Response('{"ok":true}', { status: 200 });
    expect(await readUpstreamText(res, 1024)).toEqual({ text: '{"ok":true}', truncated: false });
  });

  test("truncates an oversized body with a marker and sets truncated", async () => {
    const big = "x".repeat(2048);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const { text, truncated } = await readUpstreamText(new Response(stream, { status: 200 }), 1024);
    expect(truncated).toBe(true);
    expect(text).toContain("upstream body truncated");
    expect(text.startsWith("x".repeat(1024))).toBe(true);
    expect(text.length).toBeLessThan(big.length + 80);
  });

  test("a null body reads as empty text without truncation", async () => {
    expect(await readUpstreamText(new Response(null, { status: 204 }), 1024)).toEqual({
      text: "",
      truncated: false,
    });
  });

  test("survives a stream read error and a releaseLock throw", async () => {
    // Both are defensive arms: a broken upstream stream must relay what was
    // already read (never throw), and an already-released reader lock must be
    // ignored on the way out.
    const upstream = {
      body: {
        getReader: () => ({
          read: async () => {
            throw new Error("stream broke mid-body");
          },
          releaseLock: () => {
            throw new Error("already released");
          },
        }),
      },
      text: async () => "unused",
    } as unknown as { body?: ReadableStream<Uint8Array> | null; text(): Promise<string> };
    expect(await readUpstreamText(upstream, 1024)).toEqual({ text: "", truncated: false });
  });
});

describe("assertMessageContentIterable (SEC-6)", () => {
  test("accepts a string and an array of blocks", () => {
    expect(() => assertMessageContentIterable("hi")).not.toThrow();
    expect(() => assertMessageContentIterable([{ type: "text", text: "x" }])).not.toThrow();
    expect(() => assertMessageContentIterable([])).not.toThrow();
  });

  test("rejects non-string, non-array content as a 400 (never a TypeError 500)", () => {
    for (const bad of [42, true, null, { type: "text" }]) {
      expect(() => assertMessageContentIterable(bad)).toThrow(BadRequestError);
    }
    expect(() => assertMessageContentIterable(42)).toThrow(/must be a string or an array/);
  });
});

describe("validateInboundBlock (SEC-6)", () => {
  test("accepts known block types (incl. the real Claude thinking shape)", () => {
    expect(validateInboundBlock({ type: "text", text: "x" })).toBe("text");
    expect(validateInboundBlock({ type: "tool_use", id: "t", name: "n", input: {} })).toBe(
      "tool_use",
    );
    expect(validateInboundBlock({ type: "tool_result", tool_use_id: "t", content: "" })).toBe(
      "tool_result",
    );
    expect(validateInboundBlock({ type: "image", source: {} })).toBe("image");
    // Real Claude-on-Bedrock thinking block shape (live-verified): type/thinking/signature.
    expect(validateInboundBlock({ type: "thinking", thinking: "r", signature: "sig" })).toBe(
      "thinking",
    );
    expect(validateInboundBlock({ type: "redacted_thinking", data: "x" })).toBe(
      "redacted_thinking",
    );
  });

  test("throws BadRequestError (400) on an unknown type", () => {
    expect(() => validateInboundBlock({ type: "wat" })).toThrow(BadRequestError);
    expect(() => validateInboundBlock({ type: "wat" })).toThrow(/unknown type "wat"/);
  });

  test("throws BadRequestError on a missing/non-string type or non-object block", () => {
    expect(() => validateInboundBlock({})).toThrow(/missing a string "type"/);
    expect(() => validateInboundBlock({ type: 7 })).toThrow(/missing a string "type"/);
    expect(() => validateInboundBlock("nope")).toThrow(/must be an object/);
    expect(() => validateInboundBlock(null)).toThrow(/must be an object/);
    expect(() => validateInboundBlock([])).toThrow(/must be an object/);
  });

  test("weaves the label into the error", () => {
    expect(() => validateInboundBlock({ type: "x" }, "messages[2].content[0]")).toThrow(
      /messages\[2\]\.content\[0\] has unknown type/,
    );
  });
});

describe("toolResultContentToString (TC2)", () => {
  test("string content is returned verbatim", () => {
    expect(toolResultContentToString("hello")).toBe("hello");
  });

  test("array of text blocks concatenates their text", () => {
    expect(
      toolResultContentToString([
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ]),
    ).toBe("ab");
  });

  test("image block becomes a [image omitted] placeholder, NOT a base64 JSON dump", () => {
    const out = toolResultContentToString([
      { type: "text", text: "see:" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "AAAAref-base64-blob" },
      },
    ]);
    expect(out).toBe("see:[image omitted]");
    // The raw base64 data must NOT leak into the text.
    expect(out).not.toContain("AAAAref-base64-blob");
    expect(out).not.toContain("base64");
  });

  test("non-text, non-image structured blocks are still JSON-stringified", () => {
    expect(toolResultContentToString([{ type: "json", value: { k: 1 } }])).toBe(
      JSON.stringify({ type: "json", value: { k: 1 } }),
    );
  });
});

describe("isCustomTool", () => {
  test("true for a tool with an object input_schema", () => {
    expect(isCustomTool({ input_schema: { type: "object" } })).toBe(true);
    expect(isCustomTool({ input_schema: {} })).toBe(true);
  });

  test("false for Anthropic server-tools (no input_schema)", () => {
    expect(isCustomTool({} as { input_schema?: unknown })).toBe(false);
    expect(isCustomTool({ input_schema: undefined })).toBe(false);
  });

  test("false for non-object schemas (null/array/scalar)", () => {
    expect(isCustomTool({ input_schema: null })).toBe(false);
    expect(isCustomTool({ input_schema: [] })).toBe(false);
    expect(isCustomTool({ input_schema: "x" as unknown })).toBe(false);
  });
});
