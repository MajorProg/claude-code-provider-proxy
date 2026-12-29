/**
 * Reasoning-effort vocabulary + provider capability/translation (design §1.4,
 * swarm requirements R4–R8).
 *
 * One shared ladder (`minimal|low|medium|high|xhigh|max`) is accepted from
 * clients; each external provider capability describes how a canonical level
 * maps onto its wire (`output_config.effort`,
 * `anthropic_reasoning_effort`, `openai_reasoning_effort`) or that no effort
 * wire exists (`none` — explicit effort controls are rejected with a 400).
 * Bedrock targets have no capability (`undefined`) and keep their existing
 * native field behavior; only the proxy extension `ccpp_reasoning_effort` is
 * rejected everywhere it cannot be honored.
 *
 * Task 3.1 builds the module + tests; config/router/path wiring consumes it in
 * Tasks 3.2–3.3.
 */
import { BadRequestError, ConfigError } from "./errors.ts";
import type { JsonObject } from "./paths/relay.ts";

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const REASONING_EFFORT_LADDER: readonly ReasoningEffort[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** The provider-side effort wire (or `none` when effort controls are unsupported). */
export type ReasoningWire =
  | "none"
  | "output_config"
  | "anthropic_reasoning_effort"
  | "openai_reasoning_effort";

export const REASONING_WIRES: readonly ReasoningWire[] = [
  "none",
  "output_config",
  "anthropic_reasoning_effort",
  "openai_reasoning_effort",
];

/** How a client `thinking: {type: "disabled"}` request is handled on a target. */
export type ThinkingDisabledPolicy = "passthrough" | "to-low" | "reject";

const THINKING_DISABLED_POLICIES: readonly ThinkingDisabledPolicy[] = [
  "passthrough",
  "to-low",
  "reject",
];

/**
 * Resolved provider capability. `effortMap` is complete (raw config may
 * override a partial map; documented defaults fill the rest). For
 * `wire: "none"` the map is never consulted — every explicit effort control is
 * rejected before mapping — and only fills the interface's complete shape.
 */
export interface ProviderReasoningConfig {
  readonly wire: ReasoningWire;
  readonly effortMap: Readonly<Record<ReasoningEffort, ReasoningEffort>>;
  readonly defaultEffort?: ReasoningEffort;
  readonly thinkingDisabled: ThinkingDisabledPolicy;
}

/** True for a plain (non-null, non-array) object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `value` is a member of the reasoning-effort ladder. */
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    typeof value === "string" && (REASONING_EFFORT_LADDER as readonly string[]).includes(value)
  );
}

function isReasoningWire(value: unknown): value is ReasoningWire {
  return typeof value === "string" && (REASONING_WIRES as readonly string[]).includes(value);
}

function isThinkingDisabledPolicy(value: unknown): value is ThinkingDisabledPolicy {
  return (
    typeof value === "string" && (THINKING_DISABLED_POLICIES as readonly string[]).includes(value)
  );
}

/** True when the inbound body explicitly disables reasoning (`thinking.type === "disabled"`). */
function isThinkingDisabled(thinking: unknown): boolean {
  return isPlainObject(thinking) && thinking.type === "disabled";
}

/** Placeholder complete map for `wire: "none"` (never consulted — effort is rejected). */
const IDENTITY_EFFORT_MAP: Readonly<Record<ReasoningEffort, ReasoningEffort>> = Object.freeze({
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
});

/** Default maps for the wires that actually emit effort. */
function baseEffortMap(
  wire: Exclude<ReasoningWire, "none">,
): Record<ReasoningEffort, ReasoningEffort> {
  if (wire === "output_config") {
    // Identity on low..max; minimal (R7) maps to low.
    return {
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    };
  }
  // anthropic_reasoning_effort (DeepSeek) and openai_reasoning_effort (z.ai
  // zaiWire): minimal→low, low→low, medium→high, high→high, xhigh→max, max→max.
  return {
    minimal: "low",
    low: "low",
    medium: "high",
    high: "high",
    xhigh: "max",
    max: "max",
  };
}

/**
 * Documented default effort map for a wire. `none` has no map (rejects every
 * effort); the others return a fresh complete canonical→wire map.
 */
export function defaultEffortMap(
  wire: ReasoningWire,
): Record<ReasoningEffort, ReasoningEffort> | undefined {
  if (wire === "none") return undefined;
  return baseEffortMap(wire);
}

function assertLadderValue(value: unknown, path: string): ReasoningEffort {
  if (!isReasoningEffort(value)) {
    throw new ConfigError(`${path} must be one of ${REASONING_EFFORT_LADDER.join(", ")}`);
  }
  return value;
}

/** Resolve an explicit raw `reasoning: { wire, effortMap?, defaultEffort?, thinkingDisabled? }` block. */
function resolveExplicitReasoning(raw: unknown): ProviderReasoningConfig {
  if (!isPlainObject(raw)) {
    throw new ConfigError("provider reasoning block must be an object");
  }
  const wireRaw = raw.wire;
  if (!isReasoningWire(wireRaw)) {
    throw new ConfigError(`provider reasoning.wire must be one of ${REASONING_WIRES.join(", ")}`);
  }
  const wire = wireRaw;

  let effortMap: Record<ReasoningEffort, ReasoningEffort>;
  if (wire === "none") {
    if (raw.effortMap !== undefined) {
      throw new ConfigError('provider reasoning.effortMap is not allowed when wire is "none"');
    }
    effortMap = { ...IDENTITY_EFFORT_MAP };
  } else {
    effortMap = baseEffortMap(wire);
    const rawMap = raw.effortMap;
    if (rawMap !== undefined) {
      if (!isPlainObject(rawMap)) {
        throw new ConfigError("provider reasoning.effortMap must be an object");
      }
      for (const [key, value] of Object.entries(rawMap)) {
        if (!isReasoningEffort(key)) {
          throw new ConfigError(`provider reasoning.effortMap has unknown level "${key}"`);
        }
        effortMap[key] = assertLadderValue(value, `provider reasoning.effortMap.${key}`);
      }
    }
  }

  let defaultEffort: ReasoningEffort | undefined;
  if (raw.defaultEffort !== undefined) {
    if (wire === "none") {
      throw new ConfigError('provider reasoning.defaultEffort is not allowed when wire is "none"');
    }
    defaultEffort = assertLadderValue(raw.defaultEffort, "provider reasoning.defaultEffort");
  }

  let thinkingDisabled: ThinkingDisabledPolicy = "passthrough";
  if (raw.thinkingDisabled !== undefined) {
    if (!isThinkingDisabledPolicy(raw.thinkingDisabled)) {
      throw new ConfigError(
        `provider reasoning.thinkingDisabled must be one of ${THINKING_DISABLED_POLICIES.join(", ")}`,
      );
    }
    thinkingDisabled = raw.thinkingDisabled;
  }

  return {
    wire,
    effortMap,
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    thinkingDisabled,
  };
}

/**
 * Resolve an external provider's reasoning capability from raw config
 * (validation helper for config/router wiring, Task 3.2):
 *   - `undefined` means "no capability at all" — the Bedrock case; callers
 *     pass `undefined` explicitly for Bedrock targets.
 *   - an explicit `reasoning` block wins (legacy flags/zaiWire ignored).
 *   - absent a block: `zaiWire` implies `openai_reasoning_effort`; legacy
 *     `passthroughOutputConfig` (+ `mapThinkingDisabledToLow` /
 *     `defaultOutputConfigEffort`) maps to `output_config`; anything else is
 *     `wire: "none"` (explicit effort controls rejected with 400).
 *
 * Structural errors in an explicit block (bad wire/levels/policy, effortMap or
 * defaultEffort on wire `none`) throw `ConfigError` (fail fast).
 */
export function resolveProviderReasoning(raw: unknown): ProviderReasoningConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ConfigError("provider reasoning config must be an object");
  }
  if (raw.reasoning !== undefined) {
    return resolveExplicitReasoning(raw.reasoning);
  }
  if (raw.zaiWire !== undefined) {
    return {
      wire: "openai_reasoning_effort",
      effortMap: baseEffortMap("openai_reasoning_effort"),
      thinkingDisabled: "passthrough",
    };
  }
  if (raw.passthroughOutputConfig === true) {
    let defaultEffort: ReasoningEffort | undefined;
    if (raw.defaultOutputConfigEffort !== undefined) {
      defaultEffort = assertLadderValue(
        raw.defaultOutputConfigEffort,
        "provider defaultOutputConfigEffort",
      );
    }
    return {
      wire: "output_config",
      effortMap: baseEffortMap("output_config"),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      thinkingDisabled: raw.mapThinkingDisabledToLow === true ? "to-low" : "passthrough",
    };
  }
  return {
    wire: "none",
    effortMap: { ...IDENTITY_EFFORT_MAP },
    thinkingDisabled: "passthrough",
  };
}

/** Translation path context for `applyReasoningControls`. */
export type ReasoningPath = "passthrough" | "mantle" | "converse";

/**
 * Trailing options the path handlers accept so the dispatch chain can thread
 * the matched inbound key's default effort into `applyReasoningControls` and
 * observe the effective effort of the attempt that serves.
 */
export interface PathReasoningOptions {
  /** Matched inbound key entry (only `defaultEffort` is consulted). */
  readonly callerKey?: { readonly defaultEffort?: ReasoningEffort };
  /** Receives the effort actually emitted for this attempt (undefined when none). */
  readonly onEffectiveEffort?: (effort: ReasoningEffort | undefined) => void;
}

export interface ApplyReasoningControlsInput {
  readonly body: JsonObject;
  readonly capability: ProviderReasoningConfig | undefined;
  readonly keyDefaultEffort?: ReasoningEffort;
  readonly providerDefaultEffort?: ReasoningEffort;
  readonly path: ReasoningPath;
  /** Provider id for error messages (optional; callers should pass it). */
  readonly provider?: string;
}

export interface ApplyReasoningControlsResult {
  readonly body: JsonObject;
  /** The effort actually emitted after precedence + canonical→wire mapping. */
  readonly effectiveEffort?: ReasoningEffort;
  /**
   * True when the client supplied an explicit effort control
   * (`output_config.effort` or `ccpp_reasoning_effort`) — never set for
   * key/provider defaults or the thinking-disabled `to-low` rewrite.
   */
  readonly explicitClientEffort?: true;
  /**
   * Mapped OpenAI-wire effort for `openai_reasoning_effort` (mantle applies it
   * to its own OpenAI body as `reasoning_effort`).
   */
  readonly wireEffort?: ReasoningEffort;
  /**
   * Post-policy Anthropic `thinking` config for `openai_reasoning_effort`
   * (mantle's zaiWire handling consumes it). Absent when the body carries none
   * (or a `to-low` rewrite dropped it).
   */
  readonly thinking?: unknown;
  readonly rejected?: never;
}

const CCPP_EFFORT_FIELD = "ccpp_reasoning_effort";
const OUTPUT_CONFIG_FIELD = "output_config";
const REASONING_EFFORT_FIELD = "reasoning_effort";
/** Max chars of an invalid client effort value echoed in a 400 message. */
const INVALID_EFFORT_MAX = 64;

function invalidEffortError(field: string, value: unknown): BadRequestError {
  const shown =
    typeof value === "string"
      ? JSON.stringify(
          value.length > INVALID_EFFORT_MAX ? `${value.slice(0, INVALID_EFFORT_MAX)}…` : value,
        )
      : "non-string value";
  return new BadRequestError(
    `${field} must be one of ${REASONING_EFFORT_LADDER.join(", ")} (got ${shown})`,
  );
}

function unsupportedEffortError(provider: string | undefined): BadRequestError {
  const prefix = provider !== undefined ? `Provider "${provider}": ` : "";
  return new BadRequestError(`${prefix}reasoning effort is not supported`);
}

function thinkingRejectedError(provider: string | undefined): BadRequestError {
  const prefix = provider !== undefined ? `Provider "${provider}": ` : "";
  return new BadRequestError(
    `${prefix}disabling thinking (thinking.type "disabled") is not supported`,
  );
}

function omitKey(obj: JsonObject, key: string): JsonObject {
  const { [key]: _dropped, ...rest } = obj;
  return rest;
}

/**
 * Shared reasoning-control preprocessor for external providers on Path P and
 * Path M (design §1.4). Pure: never mutates `input.body`.
 *
 * Precedence: valid client `output_config.effort` > valid
 * `ccpp_reasoning_effort` > thinking-disabled `low` rewrite (when
 * `thinkingDisabled: "to-low"` and no explicit client effort) > inbound-key
 * `defaultEffort` > provider default (`providerDefaultEffort` input override,
 * else `capability.defaultEffort`) > none.
 *
 * Wires:
 *   - `anthropic_reasoning_effort`: emits top-level `reasoning_effort` (mapped),
 *     passes `thinking` through, always removes `output_config`.
 *   - `output_config`: keeps `output_config` (other fields preserved) and
 *     sets/keeps `.effort` (mapped); `thinkingDisabled: "to-low"` drops
 *     `thinking: {type:"disabled"}` and emits effort `low` unless an explicit
 *     client effort already exists.
 *   - `openai_reasoning_effort`: strips ccpp from `body`, returns the mapped
 *     effort as `wireEffort`/`effectiveEffort` and the post-policy `thinking`
 *     for mantle to apply to its OpenAI body.
 *   - `none`: rejects explicit client effort controls (`ccpp_reasoning_effort`
 *     or a valid-ladder `output_config.effort`) with 400 naming the provider;
 *     `thinkingDisabled: "reject"` is still honored, `to-low` is a no-op (there
 *     is no effort wire to emit `low` on).
 *   - `capability === undefined` (Bedrock): only `ccpp_reasoning_effort` is
 *     rejected (400); other fields keep native path behavior.
 *   - `path: "converse"`: rejects `ccpp_reasoning_effort` always; nothing else
 *     is inspected or rewritten.
 *
 * Invalid ladder values in either client effort field are always a 400.
 * `effectiveEffort` is the effort actually emitted after mapping (e.g. client
 * `xhigh` on the DeepSeek wire → `"max"`).
 */
export function applyReasoningControls(
  input: ApplyReasoningControlsInput,
): ApplyReasoningControlsResult {
  const { body, capability, path } = input;

  let ccppEffort: ReasoningEffort | undefined;
  const rawCcpp = body[CCPP_EFFORT_FIELD];
  if (rawCcpp !== undefined) {
    if (!isReasoningEffort(rawCcpp)) {
      throw invalidEffortError(CCPP_EFFORT_FIELD, rawCcpp);
    }
    ccppEffort = rawCcpp;
  }
  const hasCcpp = ccppEffort !== undefined;

  // Converse / Bedrock: the proxy-only extension is never honored natively.
  if (path === "converse") {
    if (hasCcpp) throw unsupportedEffortError(input.provider);
    return { body };
  }
  if (capability === undefined) {
    if (hasCcpp) throw unsupportedEffortError(input.provider);
    return { body };
  }

  // External provider: validate output_config.effort (when the field is an
  // object carrying an effort member).
  const rawOutputConfig = body[OUTPUT_CONFIG_FIELD];
  const outputConfig = isPlainObject(rawOutputConfig) ? rawOutputConfig : undefined;
  const rawOutputEffort = outputConfig?.effort;
  let outputEffort: ReasoningEffort | undefined;
  if (rawOutputEffort !== undefined) {
    if (!isReasoningEffort(rawOutputEffort)) {
      throw invalidEffortError(`${OUTPUT_CONFIG_FIELD}.effort`, rawOutputEffort);
    }
    outputEffort = rawOutputEffort;
  }

  const wire = capability.wire;
  if (wire === "none" && (hasCcpp || outputEffort !== undefined)) {
    throw unsupportedEffortError(input.provider);
  }

  const thinking = body.thinking;
  if (capability.thinkingDisabled === "reject" && isThinkingDisabled(thinking)) {
    throw thinkingRejectedError(input.provider);
  }

  if (wire === "none") return { body };

  let next: JsonObject = hasCcpp ? omitKey(body, CCPP_EFFORT_FIELD) : body;

  const toLow = capability.thinkingDisabled === "to-low" && isThinkingDisabled(thinking);
  if (toLow) next = omitKey(next, "thinking");

  const explicitClientEffort = outputEffort ?? ccppEffort;
  const chosen =
    explicitClientEffort ??
    (toLow ? "low" : undefined) ??
    input.keyDefaultEffort ??
    input.providerDefaultEffort ??
    capability.defaultEffort;
  const mapped = chosen !== undefined ? capability.effortMap[chosen] : undefined;

  const explicit =
    explicitClientEffort !== undefined ? { explicitClientEffort: true as const } : {};

  if (wire === "output_config") {
    if (mapped !== undefined) {
      const base = isPlainObject(next[OUTPUT_CONFIG_FIELD]) ? next[OUTPUT_CONFIG_FIELD] : {};
      next = { ...next, [OUTPUT_CONFIG_FIELD]: { ...base, effort: mapped } };
    }
    return {
      body: next,
      ...(mapped !== undefined ? { effectiveEffort: mapped } : {}),
      ...explicit,
    };
  }

  if (wire === "anthropic_reasoning_effort") {
    if (OUTPUT_CONFIG_FIELD in next) next = omitKey(next, OUTPUT_CONFIG_FIELD);
    if (REASONING_EFFORT_FIELD in next) next = omitKey(next, REASONING_EFFORT_FIELD);
    if (mapped !== undefined) {
      next = { ...next, [REASONING_EFFORT_FIELD]: mapped };
    }
    return {
      body: next,
      ...(mapped !== undefined ? { effectiveEffort: mapped } : {}),
      ...explicit,
    };
  }

  // wire === "openai_reasoning_effort": expose wireEffort + thinking for mantle.
  const thinkingForMantle = next.thinking;
  return {
    body: next,
    ...(mapped !== undefined ? { effectiveEffort: mapped, wireEffort: mapped } : {}),
    ...(thinkingForMantle !== undefined ? { thinking: thinkingForMantle } : {}),
    ...explicit,
  };
}
