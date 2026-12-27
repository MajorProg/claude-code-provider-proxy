/**
 * Path-neutral inbound normalization for the IR-based translation paths
 * (Path C — Converse, Path M — OpenAI/Mantle).
 *
 * Claude Code and other clients send an Anthropic request that is valid for the
 * *native* Anthropic route (Path P, relayed verbatim) but contains shapes the
 * non-Anthropic backends reject:
 *
 *   1. `role: "system"` messages injected into the `messages` array
 *      (`<system-reminder>` blocks). Neither Converse nor OpenAI accept a system
 *      turn in the conversation; the text belongs in the system prompt.
 *   2. Empty/whitespace text blocks (`{ type: "text", text: "   " }`) — Converse
 *      rejects an empty/whitespace content block outright.
 *   3. Anthropic *server-tools* (`{ type: "bash_20250825", name: "Bash" }`, no
 *      `input_schema`) — no equivalent on Converse/OpenAI; forwarding one emits
 *      an `undefined` schema the upstream rejects with a 400.
 *
 * This module performs all three normalizations ONCE, producing a cleaned view
 * that both C and M consume. The per-path *output* mapping (system -> Converse
 * `system[]` vs a leading OpenAI system message) stays in each translator, as do
 * backend-specific rules (e.g. Converse's "must end on a user turn").
 *
 * Path P (passthrough) MUST NOT use this — it relays the body verbatim so the
 * native Anthropic route keeps full fidelity (server-tools, reminders, etc.).
 */
import { BadRequestError } from "../errors.ts";
import { logger } from "../logging/logger.ts";
import { isCustomTool } from "./relay.ts";

/** A conversation turn after normalization: user/assistant only. */
export interface NormalizedMessage {
  readonly role: "user" | "assistant";
  readonly content: unknown;
}

/** A custom tool that survived server-tool filtering (guaranteed schema). */
export interface NormalizedTool {
  readonly name: string;
  readonly description?: string;
  readonly input_schema: Record<string, unknown>;
}

/** The path-neutral, cleaned request consumed by the IR translators. */
export interface NormalizedRequest {
  /** System text parts, in order: dedicated `system` first, then hoisted ones. */
  readonly system: string[];
  /** User/assistant turns only (system-role hoisted out, empty turns dropped). */
  readonly messages: NormalizedMessage[];
  /** Custom tools only (Anthropic server-tools removed). */
  readonly tools: NormalizedTool[];
}

/** Internal turn carrying the demotion marker used by tool reconciliation. */
interface Turn {
  readonly role: "user" | "assistant";
  readonly content: unknown;
  /**
   * True when this user turn was demoted from a mid-conversation `role:
   * "system"` message (SEC-5). Tool reconciliation treats such turns as
   * transparent when pairing a `tool_use` with the following real user turn.
   */
  readonly demoted: boolean;
}

/** Flatten an Anthropic `system` field (string or block array) to plain text. */
export function systemFieldToText(system: unknown): string {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    const texts: string[] = [];
    let dropped = 0;
    for (const b of system) {
      if (b && typeof b === "object" && "text" in b) {
        const t = (b as { text: unknown }).text;
        if (typeof t === "string") {
          texts.push(t);
          continue;
        }
      }
      dropped++;
    }
    if (dropped > 0) {
      // TC5: a system prompt may contain non-text blocks (e.g. an image, or a
      // malformed entry). We can't fold those into the flat system string, so
      // they are dropped — surface it at debug rather than silently.
      logger.debug("dropped non-text system prompt block(s)", { dropped, total: system.length });
    }
    // TC5: join with a consistent blank-line separator (was "" — which glued
    // adjacent system blocks together, e.g. two paragraphs becoming one).
    return texts.join("\n\n");
  }
  return "";
}

/** True for a plain (non-null, non-array) object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract the plain text of a message's content (string or block array). */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        b && typeof b === "object" && "type" in b && (b as { type: unknown }).type === "text"
          ? String((b as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return "";
}

/** True when a content block is an empty/whitespace-only text block (no payload). */
function isEmptyTextBlock(block: unknown): boolean {
  return (
    isObject(block) &&
    block.type === "text" &&
    String((block as { text?: unknown }).text ?? "").trim().length === 0
  );
}

/**
 * Drop empty/whitespace-only text blocks from a message's content. A string
 * content is returned as-is (empty strings are handled at the message level).
 * Returns the filtered content and whether any usable content remains.
 */
function stripEmptyBlocks(content: string | unknown[]): { content: unknown; hasContent: boolean } {
  if (typeof content === "string") {
    return { content, hasContent: content.length > 0 };
  }
  const filtered = content.filter((b) => !isEmptyTextBlock(b));
  return { content: filtered, hasContent: filtered.length > 0 };
}

/**
 * Normalize an inbound Anthropic request (parsed JSON object) for the IR paths.
 * Pure and path-neutral; never mutates the input.
 */
export function normalizeForIrPaths(req: Record<string, unknown>): NormalizedRequest {
  const system: string[] = [];

  // 1. Dedicated system prompt first (if any, non-empty).
  const dedicated = systemFieldToText(req.system);
  if (dedicated.length > 0) system.push(dedicated);

  // 2. Walk messages: hoist LEADING system-role text into the system prompt,
  //    drop empty turns, keep the rest. SEC-5: only a system-role message that
  //    appears BEFORE the first user turn is trusted as system-prompt material.
  //    A `role: "system"` message injected AFTER the conversation has started is
  //    not silently promoted into the authoritative system prompt (that would
  //    let mid-conversation content escalate its trust); it is demoted to a
  //    normal user turn so its text is still delivered but clearly attributed to
  //    the conversation, not the system prompt.
  const rawMessages = Array.isArray(req.messages) ? req.messages : [];
  const turns: Turn[] = [];
  let seenUserTurn = false;
  for (let index = 0; index < rawMessages.length; index++) {
    const m = rawMessages[index];
    if (!isObject(m)) continue;
    const msg = m as { role?: unknown; content?: unknown };
    if (msg.role === "system") {
      const text = messageText(msg.content);
      if (text.length === 0) continue;
      if (!seenUserTurn) {
        // Leading system message: trusted, hoist into the system prompt.
        system.push(text);
      } else {
        // Mid-conversation system message: demote to a user turn (trust-preserving).
        turns.push({ role: "user", content: text, demoted: true });
      }
      continue;
    }
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const content = msg.content;
    if (typeof content !== "string" && !Array.isArray(content)) {
      throw new BadRequestError(
        `messages[${index}].content must be a string or an array of content blocks`,
      );
    }
    const { content: stripped, hasContent } = stripEmptyBlocks(content);
    if (!hasContent) continue;
    // SEC-5/LOW: mark the first user turn only once a NON-EMPTY user turn is
    // actually kept — an empty user turn (dropped above) must not make a later
    // system message look "mid-conversation".
    if (msg.role === "user") seenUserTurn = true;
    turns.push({ role: msg.role, content: stripped, demoted: false });
  }

  // 3. Keep only custom tools (server-tools have no Converse/OpenAI equivalent).
  const rawTools = Array.isArray(req.tools) ? req.tools : [];
  const tools: NormalizedTool[] = [];
  for (const t of rawTools) {
    if (typeof t !== "object" || t === null) continue;
    const tool = t as { name?: unknown; description?: unknown; input_schema?: unknown };
    if (!isCustomTool(tool)) continue;
    tools.push({
      name: typeof tool.name === "string" ? tool.name : "",
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      input_schema: tool.input_schema as Record<string, unknown>,
    });
  }

  // 4. Reconcile tool_use <-> tool_result across turns (G2). Strict backends
  //    (verified live: Bedrock Mantle's Mistral rejects "Unexpected role 'tool'
  //    after role 'user'"; Anthropic 400s on both dangling and orphan) require
  //    every assistant tool_use to be answered by a tool_result in the next
  //    turn, and every tool_result to reference a known tool_use.
  const reconciled = reconcileToolBlocks(turns);
  const messages: NormalizedMessage[] = reconciled.map(({ role, content }) => ({ role, content }));

  return { system, messages, tools };
}

/** Collect the `tool_use` ids declared in a message's content. */
function toolUseIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const b of content) {
    if (isObject(b) && b.type === "tool_use" && typeof (b as { id?: unknown }).id === "string") {
      ids.push((b as { id: string }).id);
    }
  }
  return ids;
}

/** True for a `tool_result` content block. */
function isToolResultBlock(block: unknown): block is Record<string, unknown> {
  return isObject(block) && block.type === "tool_result";
}

/** Collect the `tool_result` `tool_use_id`s referenced in a message's content. */
function toolResultIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const b of content) {
    if (isToolResultBlock(b) && typeof b.tool_use_id === "string") {
      ids.push(b.tool_use_id);
    }
  }
  return ids;
}

/** A synthetic tool_result block for a dangling tool_use id. */
function syntheticToolResult(id: string): {
  type: "tool_result";
  tool_use_id: string;
  content: string;
} {
  return {
    type: "tool_result",
    tool_use_id: id,
    content: "Tool result unavailable (not provided).",
  };
}

/** Convert a message content (string or block array) into a block array. */
function contentBlocks(content: unknown): unknown[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : (content as unknown[]);
}

/**
 * Prune orphan `tool_result` blocks from a user turn that is NOT directly
 * answered by an assistant `tool_use` (G2). Every such tool_result references a
 * tool_use that is not in the immediately preceding assistant turn — a strict
 * backend rejects it as orphaned. Returns null when the turn had nothing left.
 */
function pruneOrphanToolResults(msg: Turn): Turn | null {
  if (typeof msg.content === "string") return msg;
  const content = msg.content as unknown[];
  const pruned = content.filter((b) => !isToolResultBlock(b));
  if (pruned.length === content.length) return msg;
  if (pruned.length === 0) return null;
  return { role: msg.role, content: pruned, demoted: msg.demoted };
}

/**
 * Reconcile tool_use/tool_result pairing, returning a NEW message list (G2):
 *   - **Inject** a synthetic `tool_result` (placeholder content) for any
 *     assistant `tool_use` that has no matching `tool_result` in the next REAL
 *     user turn — a dangling tool_use otherwise becomes an assistant
 *     `tool_calls` with no answering `role:"tool"` message and 400s on strict
 *     backends.
 *   - **Prune** any `tool_result` whose `tool_use_id` does not correspond to a
 *     `tool_use` in the immediately preceding assistant turn (orphan). This runs
 *     for EVERY user turn, including the first message and a user turn following
 *     a text-only assistant (which declared no tool_use at all).
 *
 * A demoted mid-conversation system message (SEC-5) is a text-only user turn
 * with no tool_result blocks; it is skipped when pairing an assistant's
 * tool_use with the following real user turn, so it never forces a duplicate or
 * synthetic tool_result between the tool_use and its genuine tool_result. Only
 * adjacent assistant->user pairs are reconciled, mirroring Anthropic's own
 * "tool_result must respond to tool_use in the previous turn" rule. Pure — never
 * mutates the input messages or their content arrays.
 */
function reconcileToolBlocks(turns: Turn[]): Turn[] {
  const out: Turn[] = [];
  let i = 0;
  while (i < turns.length) {
    // `i < turns.length` guarantees the index is in range.
    const msg = turns[i] as Turn;
    if (msg.role !== "assistant") {
      const kept = pruneOrphanToolResults(msg);
      if (kept !== null) out.push(kept);
      i++;
      continue;
    }

    const pending = toolUseIds(msg.content);
    out.push(msg);
    if (pending.length === 0) {
      i++;
      continue;
    }
    const pendingSet = new Set(pending);

    // Skip demoted (system-derived) text-only user turns to find the real user
    // turn that answers this assistant.
    let j = i + 1;
    while (j < turns.length && turns[j]?.role === "user" && turns[j]?.demoted === true) {
      j++;
    }
    const next = turns[j];
    if (next && next.role === "user") {
      // Emit the skipped demoted turns verbatim (their text stays attributed to
      // the conversation), then pair the real user turn with this assistant.
      for (let k = i + 1; k < j; k++) out.push(turns[k] as Turn);
      const blocks = contentBlocks(next.content);
      const pruned = blocks.filter(
        (b) =>
          !isToolResultBlock(b) ||
          (typeof b.tool_use_id === "string" && pendingSet.has(b.tool_use_id)),
      );
      const present = new Set(toolResultIds(pruned));
      const missing = pending.filter((id) => !present.has(id));
      // Synthetic results precede any user text (matches OpenAI/Converse order).
      out.push({
        role: "user",
        content: [...missing.map(syntheticToolResult), ...pruned],
        demoted: false,
      });
      i = j + 1;
    } else {
      // No real user turn follows: keep any demoted turns, then insert one
      // carrying synthetic results for the dangling tool_use.
      for (let k = i + 1; k < j; k++) out.push(turns[k] as Turn);
      out.push({ role: "user", content: pending.map(syntheticToolResult), demoted: false });
      i = j;
    }
  }
  return out;
}

/**
 * Target JSON-Schema dialect for a tool's `input_schema` (TC3).
 *
 * - `"converse"` — Bedrock Converse. LIVE-VERIFIED to accept a full Anthropic
 *   input_schema verbatim ($schema, additionalProperties, enum, nested objects,
 *   $ref/$defs, const, type-arrays), so this is a conservative pass-through: we
 *   only strip the top-level `$schema` meta-key (a dialect declaration, not a
 *   constraint) to avoid any validator that treats an unknown draft URI as an
 *   error. No structural tightening.
 * - `"openai"` — OpenAI Chat Completions (Mantle + external `type:openai`),
 *   non-strict. LIVE-VERIFIED lenient on Mantle (gpt-oss accepts every edge
 *   keyword). Same conservative pass-through as Converse.
 * - `"openai-strict"` — OpenAI *strict* function-calling. Requires, at EVERY
 *   object node: `additionalProperties:false` and every declared property listed
 *   in `required`; and forbids several keywords ($schema, format, default,
 *   $ref/$defs, unevaluatedProperties, const). Applied ONLY when a target opts
 *   into strict mode (a lenient backend keeps the untightened schema).
 */
export type SchemaDialect = "converse" | "openai" | "openai-strict";

/** Keywords a strict OpenAI validator rejects; stripped in `openai-strict`. */
const OPENAI_STRICT_UNSUPPORTED = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "format",
  "default",
  "unevaluatedProperties",
  "patternProperties",
  "const",
]);

/**
 * Schema-object keys whose value is a MAP keyed by arbitrary names (property
 * names, regex patterns, dependency names) rather than schema keywords. The
 * strict-dialect keyword filter must never be applied to those keys: a property
 * literally named `format`, `default`, `const`, `$defs`, etc. is a legitimate
 * schema property, not an unsupported keyword.
 */
const PROPERTY_NAME_MAP_KEYS = new Set([
  "properties",
  "$defs",
  "definitions",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
]);

/** Normalize the entries of a property-name map (keys kept verbatim). */
function normalizePropertyMap(value: unknown, dialect: SchemaDialect): unknown {
  if (!isObject(value)) return normalizeSchemaNode(value, dialect);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = normalizeSchemaNode(child, dialect);
  }
  return out;
}

/** Normalize one JSON-Schema node (object/array/scalar), never mutating input. */
function normalizeSchemaNode(value: unknown, dialect: SchemaDialect): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => normalizeSchemaNode(item, dialect));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const strict = dialect === "openai-strict";

  for (const [key, child] of Object.entries(src)) {
    // Both non-strict dialects strip only the top-level meta `$schema` URI; the
    // strict dialect strips the wider unsupported-keyword set. Keyword stripping
    // runs BEFORE the map check so a forbidden map keyword ($defs/definitions/
    // patternProperties) is still dropped in strict mode.
    if (key === "$schema" && !strict) continue;
    if (strict && OPENAI_STRICT_UNSUPPORTED.has(key)) continue;
    out[key] = PROPERTY_NAME_MAP_KEYS.has(key)
      ? normalizePropertyMap(child, dialect)
      : normalizeSchemaNode(child, dialect);
  }

  if (strict && out.type === "object") {
    // Strict mode: forbid extra properties and require every declared property.
    out.additionalProperties = false;
    if (isObject(out.properties)) {
      out.required = Object.keys(out.properties);
    }
  }
  return out;
}

/**
 * Normalize a tool `input_schema` for a target dialect (TC3). Pure — returns a
 * new object, never mutates the input. Non-object inputs are returned as-is.
 */
export function normalizeToolSchema(schema: unknown, dialect: SchemaDialect): unknown {
  return normalizeSchemaNode(schema, dialect);
}
