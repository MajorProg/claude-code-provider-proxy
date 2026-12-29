/**
 * Reasoning-effort capability + translation tests (design §1.4, R4–R8).
 *
 * Covers the shared preprocessor `src/effort.ts`:
 *   - the documented per-wire effort maps (incl. minimal → low / minimal → low..max),
 *   - `resolveProviderReasoning` explicit block + legacy flags + zaiWire + none default,
 *   - `applyReasoningControls` precedence, wire emission/stripping, thinking policy,
 *     invalid-ladder 400s, unsupported-surface 400s, converse/bedrock ccpp rejection,
 *   - the captured DeepSeek effort fixtures (shape + fetch-mock replay through the
 *     real passthrough serializer).
 */
import { describe, expect, test } from "bun:test";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import {
  applyReasoningControls,
  defaultEffortMap,
  isReasoningEffort,
  type ProviderReasoningConfig,
  REASONING_EFFORT_LADDER,
  type ReasoningEffort,
  type ReasoningWire,
  resolveProviderReasoning,
} from "../src/effort.ts";
import { BadRequestError, ConfigError } from "../src/errors.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog } from "../src/model/catalog.ts";
import { handlePassthroughMessages } from "../src/paths/passthrough.ts";
import { route } from "../src/router.ts";
import { installFetchMock, readFixtureText } from "./helpers/fetch-mock.ts";

const DEEPSEEK_CAP: ProviderReasoningConfig = resolveProviderReasoning({
  type: "anthropic",
  reasoning: { wire: "anthropic_reasoning_effort" },
}) as ProviderReasoningConfig;

const OUTPUT_CONFIG_CAP: ProviderReasoningConfig = resolveProviderReasoning({
  type: "anthropic",
  reasoning: { wire: "output_config" },
}) as ProviderReasoningConfig;

const OPENAI_CAP: ProviderReasoningConfig = resolveProviderReasoning({
  type: "openai",
  reasoning: { wire: "openai_reasoning_effort" },
}) as ProviderReasoningConfig;

const NONE_CAP: ProviderReasoningConfig = resolveProviderReasoning({
  type: "openai",
}) as ProviderReasoningConfig;

function expectedMap(wire: ReasoningWire): Record<ReasoningEffort, ReasoningEffort> {
  const map = defaultEffortMap(wire);
  if (map === undefined) throw new Error(`no default map for wire ${wire}`);
  return map;
}

function baseBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "x",
    max_tokens: 64,
    messages: [{ role: "user", content: "hi" }],
    ...extra,
  };
}

function run(
  body: Record<string, unknown>,
  capability: ProviderReasoningConfig | undefined,
  opts: {
    path?: "passthrough" | "mantle" | "converse";
    keyDefaultEffort?: ReasoningEffort;
    providerDefaultEffort?: ReasoningEffort;
    provider?: string;
  } = {},
) {
  return applyReasoningControls({
    body,
    capability,
    path: opts.path ?? "passthrough",
    ...(opts.keyDefaultEffort !== undefined ? { keyDefaultEffort: opts.keyDefaultEffort } : {}),
    ...(opts.providerDefaultEffort !== undefined
      ? { providerDefaultEffort: opts.providerDefaultEffort }
      : {}),
    ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
  });
}

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected function to throw");
}

describe("defaultEffortMap", () => {
  test("output_config: identity low..max, minimal→low", () => {
    expect(defaultEffortMap("output_config")).toEqual({
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
  });

  test("anthropic_reasoning_effort: minimal→low, low→low, medium→high, high→high, xhigh→max, max→max", () => {
    expect(defaultEffortMap("anthropic_reasoning_effort")).toEqual({
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
      max: "max",
    });
  });

  test("openai_reasoning_effort: same map as DeepSeek wire", () => {
    expect(defaultEffortMap("openai_reasoning_effort")).toEqual({
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
      max: "max",
    });
  });

  test("none: no map (rejects every effort)", () => {
    expect(defaultEffortMap("none")).toBeUndefined();
  });
});

describe("isReasoningEffort", () => {
  test("accepts every ladder level and rejects anything else", () => {
    for (const level of REASONING_EFFORT_LADDER) expect(isReasoningEffort(level)).toBe(true);
    expect(isReasoningEffort("bogus")).toBe(false);
    expect(isReasoningEffort("")).toBe(false);
    expect(isReasoningEffort(42)).toBe(false);
    expect(isReasoningEffort(undefined)).toBe(false);
  });
});

describe("resolveProviderReasoning", () => {
  test("undefined (no provider / Bedrock) → undefined (no capability)", () => {
    expect(resolveProviderReasoning(undefined)).toBeUndefined();
  });

  test("explicit reasoning block: defaults filled, thinkingDisabled defaults passthrough", () => {
    const r = resolveProviderReasoning({
      type: "anthropic",
      reasoning: { wire: "anthropic_reasoning_effort" },
    });
    expect(r).toEqual({
      wire: "anthropic_reasoning_effort",
      effortMap: expectedMap("anthropic_reasoning_effort"),
      thinkingDisabled: "passthrough",
    });
  });

  test("partial effortMap overrides only named levels; unknown level fails with ConfigError", () => {
    expect(() =>
      resolveProviderReasoning({
        type: "anthropic",
        reasoning: {
          wire: "anthropic_reasoning_effort",
          effortMap: { medium: "medium", maximal: "max" },
        },
      }),
    ).toThrow(ConfigError);
  });

  test("partial effortMap overrides only named levels", () => {
    const r = resolveProviderReasoning({
      reasoning: {
        wire: "anthropic_reasoning_effort",
        effortMap: { medium: "high", minimal: "minimal" },
        defaultEffort: "high",
        thinkingDisabled: "to-low",
      },
    });
    expect(r).toEqual({
      wire: "anthropic_reasoning_effort",
      effortMap: {
        minimal: "minimal",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      },
      defaultEffort: "high",
      thinkingDisabled: "to-low",
    });
  });

  test("explicit wire none resolves to wire none capability", () => {
    const r = resolveProviderReasoning({ type: "openai", reasoning: { wire: "none" } });
    expect(r?.wire).toBe("none");
    expect(r?.thinkingDisabled).toBe("passthrough");
    expect(r?.defaultEffort).toBeUndefined();
    expect(r?.effortMap).toBeDefined();
  });

  test("explicit wire none allows thinkingDisabled policy", () => {
    const r = resolveProviderReasoning({
      reasoning: { wire: "none", thinkingDisabled: "reject" },
    });
    expect(r?.wire).toBe("none");
    expect(r?.thinkingDisabled).toBe("reject");
  });

  test("zaiWire implies openai_reasoning_effort when reasoning block absent", () => {
    const r = resolveProviderReasoning({
      type: "openai",
      zaiWire: { forcedThinkingModels: [], reasoningEffortModels: [] },
    });
    expect(r).toEqual({
      wire: "openai_reasoning_effort",
      effortMap: expectedMap("openai_reasoning_effort"),
      thinkingDisabled: "passthrough",
    });
  });

  test("explicit reasoning.wire overrides zaiWire", () => {
    const r = resolveProviderReasoning({
      type: "openai",
      zaiWire: { forcedThinkingModels: [], reasoningEffortModels: [] },
      reasoning: { wire: "output_config" },
    });
    expect(r?.wire).toBe("output_config");
  });

  test("legacy passthroughOutputConfig maps to output_config (no map flag → passthrough)", () => {
    const r = resolveProviderReasoning({
      type: "anthropic",
      passthroughOutputConfig: true,
    });
    expect(r).toEqual({
      wire: "output_config",
      effortMap: expectedMap("output_config"),
      thinkingDisabled: "passthrough",
    });
  });

  test("legacy Meta flags map to output_config + to-low + defaultEffort", () => {
    const r = resolveProviderReasoning({
      type: "anthropic",
      passthroughOutputConfig: true,
      mapThinkingDisabledToLow: true,
      defaultOutputConfigEffort: "high",
    });
    expect(r).toEqual({
      wire: "output_config",
      effortMap: expectedMap("output_config"),
      defaultEffort: "high",
      thinkingDisabled: "to-low",
    });
  });

  test("legacy flags are ignored when an explicit reasoning block is present", () => {
    const r = resolveProviderReasoning({
      type: "anthropic",
      passthroughOutputConfig: true,
      mapThinkingDisabledToLow: true,
      defaultOutputConfigEffort: "high",
      reasoning: { wire: "anthropic_reasoning_effort" },
    });
    expect(r?.wire).toBe("anthropic_reasoning_effort");
    expect(r?.thinkingDisabled).toBe("passthrough");
    expect(r?.defaultEffort).toBeUndefined();
  });

  test("external provider with no reasoning block/flags/zaiWire → wire none", () => {
    const r = resolveProviderReasoning({ type: "openai", strictTools: true });
    expect(r?.wire).toBe("none");
    expect(r?.thinkingDisabled).toBe("passthrough");
  });

  test("non-object raw fails fast with ConfigError", () => {
    expect(catchError(() => resolveProviderReasoning("nope"))).toBeInstanceOf(ConfigError);
    expect(catchError(() => resolveProviderReasoning(null))).toBeInstanceOf(ConfigError);
    expect(catchError(() => resolveProviderReasoning([]))).toBeInstanceOf(ConfigError);
  });

  test("invalid reasoning block shapes / enums fail fast with ConfigError", () => {
    const cases: unknown[] = [
      { reasoning: "bad" },
      { reasoning: {} },
      { reasoning: { wire: "bogus" } },
      { reasoning: { wire: 42 } },
      { reasoning: { wire: "output_config", effortMap: "bad" } },
      { reasoning: { wire: "output_config", effortMap: { bogus: "low" } } },
      { reasoning: { wire: "output_config", effortMap: { low: "bogus" } } },
      { reasoning: { wire: "output_config", effortMap: { low: 7 } } },
      { reasoning: { wire: "none", effortMap: { low: "low" } } },
      { reasoning: { wire: "output_config", defaultEffort: "bogus" } },
      { reasoning: { wire: "none", defaultEffort: "low" } },
      { reasoning: { wire: "output_config", thinkingDisabled: "bogus" } },
      { passthroughOutputConfig: true, defaultOutputConfigEffort: "bogus" },
    ];
    for (const raw of cases) {
      expect(() => resolveProviderReasoning(raw)).toThrow(ConfigError);
    }
  });
});

describe("applyReasoningControls — anthropic_reasoning_effort (DeepSeek wire)", () => {
  test("emits mapped top-level reasoning_effort for every ladder level; effectiveEffort = wire value", () => {
    const cases: Array<[ReasoningEffort, ReasoningEffort]> = [
      ["minimal", "low"],
      ["low", "low"],
      ["medium", "high"],
      ["high", "high"],
      ["xhigh", "max"],
      ["max", "max"],
    ];
    for (const [client, wire] of cases) {
      const res = run(baseBody({ ccpp_reasoning_effort: client }), DEEPSEEK_CAP, {
        provider: "deepseek",
      });
      expect(res.body.reasoning_effort).toBe(wire);
      expect(res.effectiveEffort).toBe(wire);
      expect("ccpp_reasoning_effort" in res.body).toBe(false);
    }
  });

  test("precedence: output_config.effort > ccpp_reasoning_effort > key default > provider default", () => {
    // output_config wins over ccpp, key default, capability default.
    const a = run(
      baseBody({ output_config: { effort: "high" }, ccpp_reasoning_effort: "low" }),
      { ...DEEPSEEK_CAP, defaultEffort: "low" },
      { keyDefaultEffort: "medium", provider: "deepseek" },
    );
    expect(a.body.reasoning_effort).toBe("high");
    expect(a.effectiveEffort).toBe("high");

    // ccpp wins over key/provider defaults.
    const b = run(
      baseBody({ ccpp_reasoning_effort: "xhigh" }),
      { ...DEEPSEEK_CAP, defaultEffort: "low" },
      {
        keyDefaultEffort: "medium",
        provider: "deepseek",
      },
    );
    expect(b.body.reasoning_effort).toBe("max");
    expect(b.effectiveEffort).toBe("max");

    // key default wins over provider default.
    const c = run(
      baseBody(),
      { ...DEEPSEEK_CAP, defaultEffort: "max" },
      {
        keyDefaultEffort: "medium",
        provider: "deepseek",
      },
    );
    expect(c.body.reasoning_effort).toBe("high");
    expect(c.effectiveEffort).toBe("high");

    // providerDefaultEffort input overrides capability.defaultEffort.
    const d = run(
      baseBody(),
      { ...DEEPSEEK_CAP, defaultEffort: "low" },
      {
        providerDefaultEffort: "max",
        provider: "deepseek",
      },
    );
    expect(d.body.reasoning_effort).toBe("max");
    expect(d.effectiveEffort).toBe("max");

    // capability.defaultEffort applies when no input override.
    const e = run(
      baseBody(),
      { ...DEEPSEEK_CAP, defaultEffort: "xhigh" },
      { provider: "deepseek" },
    );
    expect(e.body.reasoning_effort).toBe("max");
    expect(e.effectiveEffort).toBe("max");
  });

  test("no controls/defaults → no reasoning_effort emitted, effectiveEffort undefined", () => {
    const res = run(baseBody(), DEEPSEEK_CAP, { provider: "deepseek" });
    expect("reasoning_effort" in res.body).toBe(false);
    expect(res.effectiveEffort).toBeUndefined();
  });

  test("output_config is always removed (incl. non-effort fields); thinking passes through", () => {
    const res = run(
      baseBody({
        output_config: { format: { type: "json_schema" }, effort: "minimal" },
        thinking: { type: "enabled", budget_tokens: 1024 },
      }),
      DEEPSEEK_CAP,
      { provider: "deepseek" },
    );
    expect("output_config" in res.body).toBe(false);
    expect(res.body.reasoning_effort).toBe("low");
    expect(res.effectiveEffort).toBe("low");
    expect(res.body.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
  });

  test("thinking disabled passes through verbatim on the DeepSeek wire", () => {
    const res = run(baseBody({ thinking: { type: "disabled" } }), DEEPSEEK_CAP, {
      provider: "deepseek",
    });
    expect(res.body.thinking).toEqual({ type: "disabled" });
  });

  test("pre-existing top-level reasoning_effort is re-emitted only from the mapped control", () => {
    const res = run(baseBody({ reasoning_effort: "max" }), DEEPSEEK_CAP, {
      provider: "deepseek",
    });
    expect("reasoning_effort" in res.body).toBe(false);
  });

  test("does not mutate the caller body", () => {
    const input = baseBody({
      output_config: { effort: "low", format: { type: "json_schema" } },
      ccpp_reasoning_effort: "high",
    });
    const snapshot = JSON.stringify(input);
    run(input, DEEPSEEK_CAP, { provider: "deepseek" });
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  test("invalid ladder values in either client field are 400 (never silently ignored)", () => {
    for (const bad of ["bogus", "", "LOW", 42, null, { x: 1 }] as unknown[]) {
      const e1 = catchError(() => run(baseBody({ ccpp_reasoning_effort: bad }), DEEPSEEK_CAP));
      expect(e1).toBeInstanceOf(BadRequestError);
      expect((e1 as BadRequestError).status).toBe(400);
      expect((e1 as BadRequestError).type).toBe("invalid_request_error");
      expect((e1 as BadRequestError).message).toContain("ccpp_reasoning_effort");

      const e2 = catchError(() => run(baseBody({ output_config: { effort: bad } }), DEEPSEEK_CAP));
      expect(e2).toBeInstanceOf(BadRequestError);
      expect((e2 as BadRequestError).status).toBe(400);
      expect((e2 as BadRequestError).message).toContain("output_config.effort");
    }
  });

  test("long invalid effort strings are bounded in the error message", () => {
    const err = catchError(() =>
      run(baseBody({ ccpp_reasoning_effort: "x".repeat(500) }), DEEPSEEK_CAP),
    ) as BadRequestError;
    expect(err.message.length).toBeLessThan(200);
    expect(err.message).toContain("…");
  });

  test("thinkingDisabled reject refuses thinking.type disabled; enabled is allowed", () => {
    const cap: ProviderReasoningConfig = { ...DEEPSEEK_CAP, thinkingDisabled: "reject" };
    const err = catchError(() =>
      run(baseBody({ thinking: { type: "disabled" } }), cap, { provider: "deepseek" }),
    );
    expect(err).toBeInstanceOf(BadRequestError);
    expect((err as BadRequestError).message).toContain("deepseek");
    expect((err as BadRequestError).message).toContain("thinking");
    const ok = run(baseBody({ thinking: { type: "enabled" } }), cap, { provider: "deepseek" });
    expect(ok.body.thinking).toEqual({ type: "enabled" });
  });

  test("thinkingDisabled to-low maps disabled thinking to low when no explicit effort; explicit wins", () => {
    const cap: ProviderReasoningConfig = { ...DEEPSEEK_CAP, thinkingDisabled: "to-low" };
    const a = run(baseBody({ thinking: { type: "disabled" } }), cap, { provider: "deepseek" });
    expect("thinking" in a.body).toBe(false);
    expect(a.body.reasoning_effort).toBe("low");
    expect(a.effectiveEffort).toBe("low");
    const b = run(
      baseBody({ thinking: { type: "disabled" }, ccpp_reasoning_effort: "xhigh" }),
      cap,
      { provider: "deepseek" },
    );
    expect("thinking" in b.body).toBe(false);
    expect(b.body.reasoning_effort).toBe("max");
    expect(b.effectiveEffort).toBe("max");
  });
});

describe("applyReasoningControls — output_config wire (Meta legacy)", () => {
  test("keeps output_config fields and sets mapped effort; minimal→low", () => {
    const res = run(
      baseBody({ output_config: { format: { type: "json_schema" }, effort: "minimal" } }),
      OUTPUT_CONFIG_CAP,
      { provider: "meta" },
    );
    expect(res.body.output_config).toEqual({
      format: { type: "json_schema" },
      effort: "low",
    });
    expect(res.effectiveEffort).toBe("low");
    expect("reasoning_effort" in res.body).toBe(false);
  });

  test("ccpp maps onto output_config.effort and is stripped; output_config.effort wins", () => {
    const a = run(baseBody({ ccpp_reasoning_effort: "high" }), OUTPUT_CONFIG_CAP, {
      provider: "meta",
    });
    expect(a.body.output_config).toEqual({ effort: "high" });
    expect(a.effectiveEffort).toBe("high");
    expect("ccpp_reasoning_effort" in a.body).toBe(false);

    const b = run(
      baseBody({ ccpp_reasoning_effort: "low", output_config: { effort: "max" } }),
      OUTPUT_CONFIG_CAP,
      { provider: "meta" },
    );
    expect(b.body.output_config).toEqual({ effort: "max" });
    expect(b.effectiveEffort).toBe("max");
  });

  test("defaults apply when client set no effort (key > provider > capability)", () => {
    const keyRes = run(
      baseBody(),
      { ...OUTPUT_CONFIG_CAP, defaultEffort: "low" },
      {
        keyDefaultEffort: "medium",
        provider: "meta",
      },
    );
    expect(keyRes.body.output_config).toEqual({ effort: "medium" });
    expect(keyRes.effectiveEffort).toBe("medium");

    const provRes = run(
      baseBody(),
      { ...OUTPUT_CONFIG_CAP, defaultEffort: "xhigh" },
      {
        provider: "meta",
      },
    );
    expect(provRes.body.output_config).toEqual({ effort: "xhigh" });
    expect(provRes.effectiveEffort).toBe("xhigh");
    expect(provRes.explicitClientEffort).toBeUndefined();
  });

  test("no effort anywhere keeps output_config untouched and effectiveEffort undefined", () => {
    const res = run(
      baseBody({ output_config: { format: { type: "json_schema" } } }),
      OUTPUT_CONFIG_CAP,
      {
        provider: "meta",
      },
    );
    expect(res.body.output_config).toEqual({ format: { type: "json_schema" } });
    expect(res.effectiveEffort).toBeUndefined();
  });

  test("thinkingDisabled to-low rewrites disabled thinking to effort low when no explicit effort", () => {
    const cap: ProviderReasoningConfig = { ...OUTPUT_CONFIG_CAP, thinkingDisabled: "to-low" };
    const a = run(baseBody({ thinking: { type: "disabled" } }), cap, { provider: "meta" });
    expect("thinking" in a.body).toBe(false);
    expect(a.body.output_config).toEqual({ effort: "low" });
    expect(a.effectiveEffort).toBe("low");

    // to-low outranks configured defaults (client explicitly disabled thinking)
    const b = run(baseBody({ thinking: { type: "disabled" } }), cap, {
      keyDefaultEffort: "high",
      provider: "meta",
    });
    expect(b.body.output_config).toEqual({ effort: "low" });

    // explicit client effort wins for the effort value; thinking still dropped
    const c = run(
      baseBody({ thinking: { type: "disabled" }, output_config: { effort: "high" } }),
      cap,
      { provider: "meta" },
    );
    expect("thinking" in c.body).toBe(false);
    expect(c.body.output_config).toEqual({ effort: "high" });
    expect(c.effectiveEffort).toBe("high");
  });

  test("thinkingDisabled passthrough leaves thinking disabled intact", () => {
    const res = run(baseBody({ thinking: { type: "disabled" } }), OUTPUT_CONFIG_CAP, {
      provider: "meta",
    });
    expect(res.body.thinking).toEqual({ type: "disabled" });
    expect(res.effectiveEffort).toBeUndefined();
  });

  test("thinkingDisabled reject refuses disabled thinking", () => {
    const cap: ProviderReasoningConfig = { ...OUTPUT_CONFIG_CAP, thinkingDisabled: "reject" };
    const err = catchError(() =>
      run(baseBody({ thinking: { type: "disabled" } }), cap, { provider: "meta" }),
    );
    expect(err).toBeInstanceOf(BadRequestError);
    expect((err as BadRequestError).message).toContain("meta");
    expect((err as BadRequestError).message).toContain("thinking");
  });
});

describe("applyReasoningControls — openai_reasoning_effort wire (zaiWire / mantle handoff)", () => {
  test("exposes mapped wireEffort + effectiveEffort and strips ccpp from body", () => {
    const res = run(baseBody({ ccpp_reasoning_effort: "xhigh" }), OPENAI_CAP, {
      path: "mantle",
      provider: "zai",
    });
    expect(res.wireEffort).toBe("max");
    expect(res.effectiveEffort).toBe("max");
    expect(res.explicitClientEffort).toBe(true);
    expect("ccpp_reasoning_effort" in res.body).toBe(false);
    expect(res.body.reasoning_effort).toBeUndefined();
  });

  test("exposes thinking for mantle; passthrough keeps disabled/enabled verbatim", () => {
    const disabled = run(
      baseBody({ thinking: { type: "disabled" }, ccpp_reasoning_effort: "low" }),
      OPENAI_CAP,
      { path: "mantle", provider: "zai" },
    );
    expect(disabled.thinking).toEqual({ type: "disabled" });
    expect(disabled.body.thinking).toEqual({ type: "disabled" });
    expect(disabled.wireEffort).toBe("low");
    expect(disabled.effectiveEffort).toBe("low");

    const plain = run(baseBody(), OPENAI_CAP, { path: "mantle", provider: "zai" });
    expect(plain.thinking).toBeUndefined();
    expect(plain.wireEffort).toBeUndefined();
    expect(plain.effectiveEffort).toBeUndefined();
    expect(plain.explicitClientEffort).toBeUndefined();
  });

  test("precedence output_config.effort > ccpp > key > provider default", () => {
    const a = run(
      baseBody({ output_config: { effort: "minimal" }, ccpp_reasoning_effort: "max" }),
      OPENAI_CAP,
      { path: "mantle", provider: "zai" },
    );
    expect(a.wireEffort).toBe("low");

    const b = run(
      baseBody(),
      { ...OPENAI_CAP, defaultEffort: "medium" },
      {
        path: "mantle",
        keyDefaultEffort: "low",
        provider: "zai",
      },
    );
    expect(b.wireEffort).toBe("low");
    const c = run(
      baseBody(),
      { ...OPENAI_CAP, defaultEffort: "medium" },
      {
        path: "mantle",
        provider: "zai",
      },
    );
    expect(c.wireEffort).toBe("high");
  });

  test("thinkingDisabled to-low drops disabled thinking and emits wireEffort low unless explicit", () => {
    const cap: ProviderReasoningConfig = { ...OPENAI_CAP, thinkingDisabled: "to-low" };
    const a = run(baseBody({ thinking: { type: "disabled" } }), cap, {
      path: "mantle",
      provider: "zai",
    });
    expect("thinking" in a.body).toBe(false);
    expect(a.thinking).toBeUndefined();
    expect(a.wireEffort).toBe("low");
    expect(a.effectiveEffort).toBe("low");

    const b = run(
      baseBody({ thinking: { type: "disabled" }, ccpp_reasoning_effort: "high" }),
      cap,
      { path: "mantle", provider: "zai" },
    );
    expect("thinking" in b.body).toBe(false);
    expect(b.wireEffort).toBe("high");
  });

  test("thinkingDisabled reject refuses disabled thinking", () => {
    const cap: ProviderReasoningConfig = { ...OPENAI_CAP, thinkingDisabled: "reject" };
    expect(() =>
      run(baseBody({ thinking: { type: "disabled" } }), cap, {
        path: "mantle",
        provider: "zai",
      }),
    ).toThrow(BadRequestError);
  });

  test("invalid ladder values are 400 on this wire too", () => {
    expect(() =>
      run(baseBody({ ccpp_reasoning_effort: "bogus" }), OPENAI_CAP, { path: "mantle" }),
    ).toThrow(BadRequestError);
    expect(() =>
      run(baseBody({ output_config: { effort: "bogus" } }), OPENAI_CAP, { path: "mantle" }),
    ).toThrow(BadRequestError);
  });
});

describe("applyReasoningControls — wire none (unsupported external provider)", () => {
  test("rejects valid client effort controls with 400 naming the provider", () => {
    const a = catchError(() =>
      run(baseBody({ ccpp_reasoning_effort: "low" }), NONE_CAP, { provider: "eurouter" }),
    ) as BadRequestError;
    expect(a).toBeInstanceOf(BadRequestError);
    expect(a.status).toBe(400);
    expect(a.type).toBe("invalid_request_error");
    expect(a.message).toContain("eurouter");
    expect(a.message).toContain("reasoning effort is not supported");

    const b = catchError(() =>
      run(baseBody({ output_config: { effort: "high" } }), NONE_CAP, { provider: "gemini" }),
    ) as BadRequestError;
    expect(b).toBeInstanceOf(BadRequestError);
    expect(b.message).toContain("gemini");
    expect(b.message).toContain("reasoning effort is not supported");
  });

  test("names no provider gracefully when provider is absent", () => {
    const err = catchError(() =>
      run(baseBody({ ccpp_reasoning_effort: "low" }), NONE_CAP),
    ) as BadRequestError;
    expect(err.message).toContain("reasoning effort is not supported");
  });

  test("requests without effort controls keep working; output_config non-effort fields preserved", () => {
    const body = baseBody({ output_config: { format: { type: "json_schema" } } });
    const res = run(body, NONE_CAP, { provider: "mistral" });
    expect(res.body).toEqual(body);
    expect(res.body.output_config).toEqual({ format: { type: "json_schema" } });
    expect(res.effectiveEffort).toBeUndefined();
  });

  test("invalid ladder values are 400 (not treated as unsupported)", () => {
    const err = catchError(() =>
      run(baseBody({ output_config: { effort: "bogus" } }), NONE_CAP, { provider: "mistral" }),
    ) as BadRequestError;
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toContain("output_config.effort");
  });

  test("thinkingDisabled reject is honored on wire none; to-low is a no-op (no effort wire)", () => {
    const rejectCap: ProviderReasoningConfig = { ...NONE_CAP, thinkingDisabled: "reject" };
    const err = catchError(() =>
      run(baseBody({ thinking: { type: "disabled" } }), rejectCap, { provider: "eurouter" }),
    );
    expect(err).toBeInstanceOf(BadRequestError);
    expect((err as BadRequestError).message).toContain("eurouter");
    expect((err as BadRequestError).message).toContain("thinking");

    const toLowCap: ProviderReasoningConfig = { ...NONE_CAP, thinkingDisabled: "to-low" };
    const body = baseBody({ thinking: { type: "disabled" } });
    const res = run(body, toLowCap, { provider: "eurouter" });
    expect(res.body).toEqual(body);
    expect(res.effectiveEffort).toBeUndefined();
  });

  test("configured defaults on wire none emit nothing and are not rejected", () => {
    const res = run(baseBody(), NONE_CAP, {
      keyDefaultEffort: "high",
      providerDefaultEffort: "low",
      provider: "mistral",
    });
    expect(res.effectiveEffort).toBeUndefined();
    expect(res.body).toEqual(baseBody());
  });
});

describe("applyReasoningControls — Bedrock/converse handling", () => {
  test("undefined capability on passthrough/mantle rejects ccpp_reasoning_effort with 400", () => {
    for (const path of ["passthrough", "mantle"] as const) {
      const err = catchError(() =>
        run(baseBody({ ccpp_reasoning_effort: "low" }), undefined, { path, provider: "bedrock" }),
      ) as BadRequestError;
      expect(err).toBeInstanceOf(BadRequestError);
      expect(err.status).toBe(400);
      expect(err.message).toContain("bedrock");
      expect(err.message).toContain("reasoning effort is not supported");
    }
  });

  test("undefined capability leaves output_config/thinking native (no new rejection)", () => {
    const body = baseBody({
      output_config: { effort: "high" },
      thinking: { type: "disabled" },
    });
    const res = run(body, undefined, { path: "passthrough", provider: "bedrock" });
    expect(res.body).toEqual(body);
    expect(res.effectiveEffort).toBeUndefined();
  });

  test("converse rejects ccpp_reasoning_effort always (valid or invalid value)", () => {
    const valid = catchError(() =>
      run(baseBody({ ccpp_reasoning_effort: "low" }), undefined, {
        path: "converse",
        provider: "bedrock",
      }),
    );
    expect(valid).toBeInstanceOf(BadRequestError);
    expect((valid as BadRequestError).message).toContain("bedrock");
    const invalid = catchError(() =>
      run(baseBody({ ccpp_reasoning_effort: "bogus" }), undefined, { path: "converse" }),
    );
    expect(invalid).toBeInstanceOf(BadRequestError);
    expect((invalid as BadRequestError).message).toContain("ccpp_reasoning_effort");
  });

  test("converse keeps other fields native (output_config.effort not rejected/rewritten)", () => {
    const body = baseBody({ output_config: { effort: "high" }, thinking: { type: "disabled" } });
    const res = run(body, undefined, { path: "converse", provider: "bedrock" });
    expect(res.body).toEqual(body);
    expect(res.effectiveEffort).toBeUndefined();
  });

  test("converse rejects ccpp even if a capability was passed", () => {
    expect(() =>
      run(baseBody({ ccpp_reasoning_effort: "low" }), DEEPSEEK_CAP, {
        path: "converse",
        provider: "bedrock",
      }),
    ).toThrow(BadRequestError);
    const body = baseBody({ output_config: { effort: "high" } });
    const res = run(body, DEEPSEEK_CAP, { path: "converse", provider: "bedrock" });
    expect(res.body).toEqual(body);
  });

  test("undefined capability on passthrough/mantle with invalid ccpp is still 400", () => {
    expect(() =>
      run(baseBody({ ccpp_reasoning_effort: "bogus" }), undefined, { path: "passthrough" }),
    ).toThrow(BadRequestError);
    expect(() =>
      run(baseBody({ ccpp_reasoning_effort: 7 }), undefined, { path: "mantle" }),
    ).toThrow(BadRequestError);
  });
});

describe("applyReasoningControls — JSON validity", () => {
  test("returned bodies serialize/deserialize cleanly for every wire", () => {
    const cases: Array<[Record<string, unknown>, ProviderReasoningConfig | undefined]> = [
      [baseBody({ ccpp_reasoning_effort: "high", thinking: { type: "enabled" } }), DEEPSEEK_CAP],
      [baseBody({ ccpp_reasoning_effort: "minimal" }), OUTPUT_CONFIG_CAP],
      [baseBody({ ccpp_reasoning_effort: "medium" }), OPENAI_CAP],
      [baseBody({ output_config: { format: { type: "json_schema" } } }), NONE_CAP],
      [baseBody({ output_config: { effort: "high" } }), undefined],
    ];
    for (const [body, cap] of cases) {
      const res = run(body, cap);
      const roundTripped = JSON.parse(JSON.stringify(res.body));
      expect(roundTripped).toEqual(res.body);
    }
  });
});

/* ------------------------------------------------------------------ *
 * Captured DeepSeek effort fixtures (real responses; DeepSeek flash only)
 * ------------------------------------------------------------------ */

const DEEPSEEK_FIXTURES = [
  "deepseek-effort-default.json",
  "deepseek-effort-low.json",
  "deepseek-effort-high.json",
  "deepseek-effort-max.json",
  "deepseek-effort-thinking-disabled.json",
  "deepseek-effort-thinking-enabled.json",
] as const;

function deepseekConfig(): ProxyConfig {
  return validateConfig({
    server: { host: "127.0.0.1", port: 8787 },
    inboundAuth: { keys: ["test"] },
    primaryRegion: "us",
    profilePreference: "global",
    refreshIntervalMinutes: 60,
    claudeFallbackToMantle: false,
    regions: [{ key: "us", awsRegion: "us-east-1" }],
    providers: {
      bedrock: {
        credential: "unused",
        hosts: {
          converse: "bedrock-runtime.{region}.amazonaws.com",
          mantle: "bedrock-mantle.{region}.api.aws",
          control: "bedrock.{region}.amazonaws.com",
        },
      },
      deepseek: {
        type: "anthropic",
        credential: "test-deepseek-key",
        auth: "x-api-key",
        baseUrl: "https://api.deepseek.com/anthropic",
        countTokens: true,
        reasoning: { wire: "anthropic_reasoning_effort" },
        modelsUrl: "https://api.deepseek.com/v1/models",
      },
    },
  });
}

describe("DeepSeek effort captured fixtures", () => {
  test("all six captured fixtures are well-formed Anthropic messages", () => {
    for (const name of DEEPSEEK_FIXTURES) {
      const parsed = JSON.parse(readFixtureText(name)) as {
        type?: unknown;
        role?: unknown;
        model?: unknown;
        content?: unknown;
        usage?: { input_tokens?: unknown; output_tokens?: unknown };
      };
      expect(parsed.type).toBe("message");
      expect(parsed.role).toBe("assistant");
      expect(typeof parsed.model).toBe("string");
      expect(Array.isArray(parsed.content)).toBe(true);
      expect(typeof parsed.usage?.input_tokens).toBe("number");
      expect(typeof parsed.usage?.output_tokens).toBe("number");
    }
  });

  test("handler applies reasoning controls and replays the captured fixtures", async () => {
    const target = route(
      deepseekConfig(),
      new Catalog([]),
      parseCanonicalId("deepseek.anthropic.global.deepseek-flash"),
    );
    const variants: Array<{
      fixture: string;
      input: Record<string, unknown>;
      expectedEffort?: ReasoningEffort;
      expectedThinking?: string;
    }> = [
      { fixture: "deepseek-effort-default.json", input: {} },
      {
        fixture: "deepseek-effort-low.json",
        input: { ccpp_reasoning_effort: "low" },
        expectedEffort: "low",
      },
      {
        fixture: "deepseek-effort-high.json",
        input: { output_config: { effort: "high" } },
        expectedEffort: "high",
      },
      {
        fixture: "deepseek-effort-max.json",
        input: { ccpp_reasoning_effort: "xhigh" },
        expectedEffort: "max",
      },
      {
        fixture: "deepseek-effort-thinking-disabled.json",
        input: { thinking: { type: "disabled" } },
        expectedThinking: "disabled",
      },
      {
        fixture: "deepseek-effort-thinking-enabled.json",
        input: { thinking: { type: "enabled" } },
        expectedThinking: "enabled",
      },
    ];
    for (const v of variants) {
      const fixtureText = readFixtureText(v.fixture);
      const mock = installFetchMock({
        text: fixtureText,
        headers: { "content-type": "application/json" },
      });
      let effective: ReasoningEffort | undefined;
      try {
        const res = await handlePassthroughMessages(
          target,
          { get: () => null },
          "test-deepseek-key",
          baseBody(v.input),
          "x-api-key",
          undefined,
          {
            onEffectiveEffort: (effort) => {
              effective = effort;
            },
          },
        );
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(fixtureText);
        expect(mock.requests.length).toBe(1);
        const sent = JSON.parse(mock.requests[0]?.body ?? "{}") as Record<string, unknown>;
        expect(sent.model).toBe("deepseek-flash");
        expect("ccpp_reasoning_effort" in sent).toBe(false);
        expect("output_config" in sent).toBe(false);
        if (v.expectedEffort !== undefined) {
          expect(sent.reasoning_effort).toBe(v.expectedEffort);
          expect(effective).toBe(v.expectedEffort);
        } else {
          expect("reasoning_effort" in sent).toBe(false);
          expect(effective).toBeUndefined();
        }
        if (v.expectedThinking !== undefined) {
          expect(sent.thinking).toEqual({ type: v.expectedThinking });
        }
      } finally {
        mock.restore();
      }
    }
  });
});
