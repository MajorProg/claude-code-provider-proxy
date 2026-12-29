/**
 * Router: canonical model id -> outbound target (DESIGN §5).
 *
 * Deterministically maps a parsed canonical id to the upstream host, path,
 * resolved invocation id, and translation path, using the live catalog for
 * model resolution and the config for host/region derivation.
 */
import { bedrockDisabledReason, isCredentialSet } from "./auth/bedrock-mode.ts";
import {
  assertSafeExternalOrigin,
  awsRegionForPrefix,
  type CredentialPoolEntry,
  type ExternalProviderConfig,
  externalProviderOrigin,
  hostForRegion,
  type OutputConfigEffort,
  type ProxyConfig,
  type RegionKey,
  type ZaiWireConfig,
} from "./config.ts";
import type { ProviderReasoningConfig } from "./effort.ts";
import { ModelNotFoundError, ProviderDisabledError, UnsupportedProviderError } from "./errors.ts";
import { errorMessage } from "./logging/logger.ts";
import { isBlockedCanonicalId } from "./model/blocklist.ts";
import {
  type CanonicalId,
  formatCanonicalId,
  isAnthropic,
  parseCanonicalId,
} from "./model/canonical-id.ts";
import { type Catalog, resolveInvocationId } from "./model/catalog.ts";

/** Which translation path handles the request (DESIGN §6). */
export type TranslationPath =
  | "passthrough" // Path P — native Anthropic on {backend}/anthropic/v1/messages
  | "converse" // Path C — Anthropic <-> Converse
  | "mantle"; // Path M — Anthropic <-> OpenAI

/** A fully resolved outbound target for a single request. */
export interface RouteTarget {
  readonly provider: string;
  readonly backend: "converse" | "mantle" | "anthropic" | "openai";
  readonly translationPath: TranslationPath;
  readonly awsRegion: string;
  /** Upstream origin, e.g. "https://bedrock-runtime.us-east-1.amazonaws.com". */
  readonly origin: string;
  /** Non-streaming request path. */
  readonly path: string;
  /** Streaming request path (may equal `path` when the body carries the stream flag). */
  readonly streamPath: string;
  /** Path for token counting, when supported (Claude passthrough only). */
  readonly countTokensPath: string | undefined;
  /** The model id to send upstream (resolved profile id or native id). */
  readonly invocationId: string;
  /** True when this model is Claude / native-Anthropic. */
  readonly isAnthropic: boolean;
  /** OpenAI strict function-calling opt-in (TC3); only set for external openai providers. */
  readonly strictTools?: boolean;
  /**
   * Path P capability: forward the top-level `output_config` field instead of
   * stripping it (only set for external anthropic providers that accept it —
   * see ExternalProviderConfig.passthroughOutputConfig).
   */
  readonly passthroughOutputConfig?: boolean;
  /**
   * Path P capability: rewrite a client `thinking: {type: "disabled"}` to
   * `output_config.effort: "low"` for endpoints that reject disabled
   * reasoning (see ExternalProviderConfig.mapThinkingDisabledToLow).
   */
  readonly mapThinkingDisabledToLow?: boolean;
  /**
   * Path P capability: strip fields Meta-style endpoints reject from
   * server-side `web_search_*` tools and drop unsupported `web_fetch_*`
   * server tools (see ExternalProviderConfig.sanitizeUnsupportedServerTools).
   */
  readonly sanitizeUnsupportedServerTools?: boolean;
  /**
   * Path P capability: default `output_config.effort` injected when the client
   * set neither `output_config.effort` nor `ccpp_reasoning_effort`. Only set
   * for external anthropic providers with `passthroughOutputConfig: true`
   * (see ExternalProviderConfig.defaultOutputConfigEffort).
   */
  readonly defaultOutputConfigEffort?: OutputConfigEffort;
  /**
   * True for a *third-party* Anthropic-compatible provider (an external
   * `type: "anthropic"` entry such as DeepSeek or z.ai), false/absent for the
   * native Anthropic and Bedrock passthrough targets. Path P uses this to
   * normalize Claude Code extensions those providers implement only partially
   * (see `passthrough.ts` §inline tools) without touching native traffic.
   */
  readonly externalAnthropic?: boolean;
  /**
   * z.ai OpenAI-wire controls; only set for external openai providers whose
   * endpoint is api.z.ai (see ExternalProviderConfig.zaiWire). Drives the
   * mantle translator's z.ai-specific request fields.
   */
  readonly zaiWire?: ZaiWireConfig;
  /**
   * Resolved reasoning-effort capability (design §1.4, R4–R7): set for
   * external (non-Bedrock) targets; absent for Bedrock targets (which keep
   * their native field behavior — only `ccpp_reasoning_effort` is rejected).
   */
  readonly reasoning?: ProviderReasoningConfig;
  /**
   * Credential/account ownership scope for shared pool health (cooldown/quota
   * marks, `accountScoped` benching, serving-account alert): `cloneOf ??
   * provider` for external targets (clone resolution lands in Task 3.4; today
   * every external provider is its own scope) and `"bedrock"` for Bedrock.
   */
  readonly credentialScope: string;
  /**
   * Usable (non-empty, non-placeholder) credential pool for external targets,
   * in failover order (docs/VIRTUAL_MODELS.md). Absent for Bedrock targets (their
   * credential is minted per-region by the token provider instead).
   */
  readonly credentials?: readonly CredentialPoolEntry[];
  /**
   * Context-window guard (src/failover.ts): the smallest `tokens` among the
   * provider's `contextWindows` rules matching this model, when any rule
   * matches. The failover engine skips this candidate when the request's
   * estimated input tokens exceed it. Absent for Bedrock targets and for
   * external models no rule matches.
   */
  readonly contextWindowTokens?: number;
}

/**
 * Upper bound on the model-id length the context-window regex rules are
 * evaluated against. Real discovered model ids are far shorter; bounding the
 * input keeps an adversarial/oversized client-supplied id from driving
 * backtracking in an operator-supplied pattern. An over-long id simply matches
 * no rule (no context-window veto).
 */
export const MAX_CONTEXT_WINDOW_MATCH_LENGTH = 512;

interface CompiledContextWindowRule {
  readonly re: RegExp;
  readonly tokens: number;
}

/** Per-rule-array compiled RegExp cache (config is immutable; WeakMap avoids leaks). */
const compiledContextWindowRules = new WeakMap<
  NonNullable<ExternalProviderConfig["contextWindows"]>,
  readonly CompiledContextWindowRule[]
>();

function compileContextWindowRules(
  rules: NonNullable<ExternalProviderConfig["contextWindows"]>,
): readonly CompiledContextWindowRule[] {
  const cached = compiledContextWindowRules.get(rules);
  if (cached !== undefined) return cached;
  const compiled = rules.map((rule) => ({ re: new RegExp(rule.pattern), tokens: rule.tokens }));
  compiledContextWindowRules.set(rules, compiled);
  return compiled;
}

/**
 * Resolve a provider's context-window guard for a model id: the SMALLEST
 * `tokens` among rules whose RegExp pattern matches (most conservative —
 * any matching rule can veto the candidate). Undefined when no rule matches
 * (or the id exceeds {@link MAX_CONTEXT_WINDOW_MATCH_LENGTH}).
 */
function contextWindowTokensFor(
  rules: ExternalProviderConfig["contextWindows"],
  nativeModelId: string,
): number | undefined {
  if (rules === undefined) return undefined;
  if (nativeModelId.length > MAX_CONTEXT_WINDOW_MATCH_LENGTH) return undefined;
  let smallest: number | undefined;
  for (const { re, tokens } of compileContextWindowRules(rules)) {
    if (re.test(nativeModelId)) {
      smallest = smallest === undefined ? tokens : Math.min(smallest, tokens);
    }
  }
  return smallest;
}

/**
 * Map a region-family profilePrefix to a catalog RegionKey.
 *
 * The sole caller (routeConverse) resolves the AWS region with
 * `awsRegionForPrefix` FIRST, whose accepted set is exactly {global, us, eu}
 * and which throws for anything else. So by the time this runs the prefix is
 * already known-good and the non-"global" case is always "us"/"eu" — the former
 * unknown-prefix `throw new ModelNotFoundError(...)` here was unreachable dead
 * code (no input could reach it) and has been removed.
 */
function regionKeyForPrefix(config: ProxyConfig, profilePrefix: string): RegionKey {
  return profilePrefix === "global" ? config.primaryRegion : (profilePrefix as RegionKey);
}

/**
 * Build a RouteTarget, defaulting the fields that vary only by translation
 * path. `awsRegion` defaults to "" (the external-provider sentinel — external
 * providers are region-agnostic); `streamPath` defaults to `path` (Bedrock
 * converse/mantle override it), and `countTokensPath` defaults to undefined.
 */
function makeRoute(
  fields: Omit<RouteTarget, "awsRegion" | "streamPath" | "countTokensPath" | "credentials"> &
    Partial<Pick<RouteTarget, "awsRegion" | "streamPath" | "countTokensPath" | "credentials">>,
): RouteTarget {
  return {
    awsRegion: fields.awsRegion ?? "",
    streamPath: fields.streamPath ?? fields.path,
    countTokensPath: fields.countTokensPath,
    ...fields,
  };
}

/** Resolve an external (non-Bedrock) provider target (Path P or Path M). */
function routeExternal(config: ProxyConfig, id: CanonicalId): RouteTarget {
  const provider = config.providers.external[id.provider];
  if (!provider) throw new UnsupportedProviderError(id.provider);

  // Missing-info provider (unset env ref left its host/URL empty) — clean 404
  // with the validation-time reason, BEFORE any origin construction (the
  // degenerate host would otherwise throw an opaque ConfigError).
  if (provider.inactiveReason) {
    throw new ProviderDisabledError(id.provider, provider.inactiveReason);
  }

  // Multi-region provider: select region from profilePrefix
  let origin: string;
  let pool: readonly CredentialPoolEntry[];

  if (provider.regions) {
    // profilePrefix = region code (e.g., "ap-southeast-1")
    const region = provider.regions[id.profilePrefix];
    if (!region) {
      throw new ModelNotFoundError(
        `Region "${id.profilePrefix}" not configured for provider "${id.provider}"`,
      );
    }
    // Missing-info region (unset env ref) — same actionable 404 as a disabled
    // provider, naming the region.
    if (region.inactiveReason) {
      throw new ProviderDisabledError(
        id.provider,
        `region ${id.profilePrefix}: ${region.inactiveReason}`,
      );
    }

    // Build region-specific origin (SSRF-guarded like the provider-level path:
    // an operator-set template or fallback baseUrl must not aim a credentialed
    // fetch at internal hosts; a ConfigError here would otherwise surface as an
    // opaque 500).
    if (region.hostTemplate) {
      const host = region.hostTemplate
        .replaceAll("{workspaceId}", region.workspaceId ?? "")
        .replaceAll("{region}", region.region ?? "");
      origin = `https://${host}${region.basePath ?? ""}`.replace(/\/+$/, "");
    } else {
      // Fallback to provider-level baseUrl if region has no hostTemplate. A
      // regions-only provider (no provider-level baseUrl) or an unset env ref
      // leaves it empty — a clean 404, never an origin-"" fetch.
      origin = provider.baseUrl;
      if (origin === "") {
        throw new ProviderDisabledError(
          id.provider,
          `region ${id.profilePrefix}: no hostTemplate and provider baseUrl is empty — provider inactive`,
        );
      }
    }
    try {
      assertSafeExternalOrigin(origin);
    } catch (err) {
      throw new ProviderDisabledError(
        id.provider,
        `region ${id.profilePrefix}: ${errorMessage(err)}`,
      );
    }
    // Region-owned pool when configured; otherwise inherit the provider's.
    pool = region.credentials ?? provider.credentials;
  } else {
    // Single-endpoint provider (existing logic)
    origin = externalProviderOrigin(provider);
    pool = provider.credentials;
  }

  // Usable pool = non-empty, non-placeholder entries (placeholder entries
  // survive validation so the distinct placeholder error below stays reachable).
  const usable = pool.filter((e) => isCredentialSet(e.credential));

  // Configured but inactive (empty/placeholder pool, e.g. "${VAR:-}" before the
  // env var is set) — a distinct, actionable error.
  if (usable.length === 0) {
    throw new ProviderDisabledError(
      id.provider,
      "credential is unset or a placeholder; set the provider API key and reload",
    );
  }

  const contextWindowTokens = contextWindowTokensFor(provider.contextWindows, id.nativeModelId);
  if (provider.type === "anthropic") {
    // Native Anthropic — passthrough (Path P). Single global endpoint.
    return makeRoute({
      provider: id.provider,
      backend: "anthropic",
      translationPath: "passthrough",
      origin,
      path: `${origin}/v1/messages`,
      countTokensPath: provider.countTokens ? `${origin}/v1/messages/count_tokens` : undefined,
      invocationId: id.nativeModelId,
      isAnthropic: true,
      externalAnthropic: true,
      ...(provider.reasoning !== undefined ? { reasoning: provider.reasoning } : {}),
      // cloneOf ?? provider lands with clone providers (Task 3.4).
      credentialScope: id.provider,
      ...(provider.passthroughOutputConfig ? { passthroughOutputConfig: true } : {}),
      ...(provider.mapThinkingDisabledToLow ? { mapThinkingDisabledToLow: true } : {}),
      ...(provider.sanitizeUnsupportedServerTools ? { sanitizeUnsupportedServerTools: true } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      ...(provider.passthroughOutputConfig && provider.defaultOutputConfigEffort
        ? { defaultOutputConfigEffort: provider.defaultOutputConfigEffort }
        : {}),
      credentials: usable,
    });
  }
  // type === "openai" — Anthropic <-> OpenAI translation (Path M). The baseUrl
  // already includes any provider-specific prefix (e.g. Gemini's /v1beta/openai).
  return makeRoute({
    provider: id.provider,
    backend: "openai",
    translationPath: "mantle",
    origin,
    path: `${origin}/chat/completions`,
    invocationId: id.nativeModelId,
    isAnthropic: false,
    credentials: usable,
    ...(provider.reasoning !== undefined ? { reasoning: provider.reasoning } : {}),
    // cloneOf ?? provider lands with clone providers (Task 3.4).
    credentialScope: id.provider,
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(provider.strictTools ? { strictTools: true } : {}),
    ...(provider.zaiWire ? { zaiWire: provider.zaiWire } : {}),
  });
}

/** Resolve a `bedrock.converse.*` target (Path C — Converse translation). */
function routeConverse(config: ProxyConfig, catalog: Catalog, id: CanonicalId): RouteTarget {
  const bedrock = config.providers.bedrock;
  if (!bedrock) throw new ProviderDisabledError("bedrock", "no providers.bedrock block configured");
  const awsRegion = awsRegionForPrefix(config, id.profilePrefix);
  const regionKey = regionKeyForPrefix(config, id.profilePrefix);
  const origin = `https://${hostForRegion(bedrock.hosts.converse, awsRegion)}`;

  // The converse backend normally ALWAYS uses the Converse API (Path C), for
  // Claude and non-Claude alike: Converse serves the full Claude catalog and the
  // backend is chosen explicitly by the canonical id. The single exception is
  // `claudeFallbackToMantle` (below): a ROUTE-TIME fallback, NOT a retry after a
  // runtime rejection — it fires only when the forward Converse route cannot be
  // resolved at all (the model is absent from the converse catalog, or has
  // neither an inference profile nor on-demand support). It is GATED on
  // isAnthropic: the field is Claude-specific, and Mantle serves a Claude native
  // id over its native Anthropic passthrough route (Path P), so only a Claude id
  // has a same-model destination to fall back to. Falling a non-Claude model
  // onto Path M would be a different translation, not a fallback.
  const model = catalog.get(regionKey, "converse", id.nativeModelId);
  if (!model) {
    if (config.claudeFallbackToMantle && isAnthropic(id.nativeModelId)) {
      return routeMantle(config, id);
    }
    throw new ModelNotFoundError(
      `Model "${id.nativeModelId}" not found for converse in region "${awsRegion}"`,
    );
  }
  let invocationId: string;
  try {
    invocationId = resolveInvocationId(model, config.profilePreference);
  } catch (err) {
    // No inference profile and no on-demand support: the model exists on
    // Converse but cannot be invoked there. For a Claude id with the fallback
    // enabled, Mantle's passthrough route serves the same model.
    if (
      config.claudeFallbackToMantle &&
      isAnthropic(id.nativeModelId) &&
      err instanceof ModelNotFoundError
    ) {
      return routeMantle(config, id);
    }
    throw err;
  }
  const encoded = encodeURIComponent(invocationId);
  return makeRoute({
    provider: "bedrock",
    backend: "converse",
    translationPath: "converse",
    awsRegion,
    origin,
    path: `${origin}/model/${encoded}/converse`,
    streamPath: `${origin}/model/${encoded}/converse-stream`,
    invocationId,
    isAnthropic: isAnthropic(id.nativeModelId),
    credentialScope: "bedrock",
  });
}

/** Resolve a `bedrock.mantle.*` target (Path P for Claude, Path M otherwise). */
function routeMantle(config: ProxyConfig, id: CanonicalId): RouteTarget {
  const bedrock = config.providers.bedrock;
  if (!bedrock) throw new ProviderDisabledError("bedrock", "no providers.bedrock block configured");
  const awsRegion = awsRegionForPrefix(config, id.profilePrefix);
  const origin = `https://${hostForRegion(bedrock.hosts.mantle, awsRegion)}`;

  if (isAnthropic(id.nativeModelId)) {
    // Path P — native Anthropic passthrough on Mantle. Bare native id works.
    return makeRoute({
      provider: "bedrock",
      backend: "mantle",
      translationPath: "passthrough",
      awsRegion,
      origin,
      path: `${origin}/anthropic/v1/messages`,
      countTokensPath: `${origin}/anthropic/v1/messages/count_tokens`,
      invocationId: id.nativeModelId,
      isAnthropic: true,
      credentialScope: "bedrock",
    });
  }
  // Path M — Anthropic <-> OpenAI on Mantle. Bare native id.
  return makeRoute({
    provider: "bedrock",
    backend: "mantle",
    translationPath: "mantle",
    awsRegion,
    origin,
    path: `${origin}/v1/chat/completions`,
    invocationId: id.nativeModelId,
    isAnthropic: false,
    credentialScope: "bedrock",
  });
}

/**
 * Reserved provider token for virtual model tiers (docs/VIRTUAL_MODELS.md):
 * `virtual.anthropic.global.<tier>` expands to the tier's candidate list.
 * A provider token like "bedrock", never a model id — nothing hardcoded.
 */
export const VIRTUAL_PROVIDER = "virtual";

/** One tier's routing-time view (for /v1/models, status, registry). */
export interface VirtualTierStatus {
  readonly name: string;
  /** Full candidate list in config order (verbatim). */
  readonly candidates: readonly string[];
  /** Candidates that currently route (availability-filtered, config order). */
  readonly available: readonly string[];
  /** First available candidate's canonical id, or null when none route. */
  readonly resolution: string | null;
  /** Per-candidate skip reason for the unavailable ones (parallel to candidates). */
  readonly reasons: readonly (string | undefined)[];
}

/**
 * Resolve one virtual-tier candidate. Bedrock Mantle candidates are
 * catalog-gated here (direct `route()` calls to Mantle stay unchanged): a
 * mantle id absent from the discovered catalog would otherwise show up as
 * "available" in virtualTierStatuses and burn a failover attempt only to fail
 * at the upstream, because routeMantle does not consult the catalog.
 */
function routeCandidate(config: ProxyConfig, catalog: Catalog, parsed: CanonicalId): RouteTarget {
  const target = route(config, catalog, parsed);
  if (target.provider === "bedrock" && target.backend === "mantle") {
    const regionKey = regionKeyForPrefix(config, parsed.profilePrefix);
    if (catalog.get(regionKey, "mantle", target.invocationId) === undefined) {
      throw new ModelNotFoundError(
        `Model "${target.invocationId}" not found for mantle in region "${target.awsRegion}"`,
      );
    }
  }
  return target;
}

/**
 * Expand an ordered candidate list into RouteTargets, recording (not throwing)
 * why each unavailable candidate was skipped. Used directly by the failover
 * engine, which applies session-sticky / experiment-arm ordering on top of
 * this config order (see src/failover.ts + src/session-affinity.ts).
 *
 * Availability is exactly as strict as routing itself — plus the mantle
 * catalog gate in {@link routeCandidate} for virtual-tier candidates.
 */
export function routeCandidates(
  config: ProxyConfig,
  catalog: Catalog,
  entries: readonly string[],
): {
  targets: RouteTarget[];
  /** Entry-aligned ids of the routed candidates (same order/length as targets). */
  sources: readonly string[];
  reasons: readonly (string | undefined)[];
} {
  const targets: RouteTarget[] = [];
  const sources: string[] = [];
  const reasons: (string | undefined)[] = [];
  for (const entry of entries) {
    // Blocked candidates are skipped before any routing/catalog work and
    // recorded with the stable "blocked by policy" reason.
    if (isBlockedCanonicalId(entry, config.blockedModels)) {
      reasons.push("blocked by policy");
      continue;
    }
    try {
      const parsed = parseCanonicalId(entry);
      targets.push(routeCandidate(config, catalog, parsed));
      sources.push(entry);
      reasons.push(undefined);
    } catch (err) {
      // Unavailable candidate: record why, keep walking.
      reasons.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { targets, sources, reasons };
}

/**
 * Resolve a `virtual.anthropic.global.<tier>` id to its first AVAILABLE
 * candidate's target (docs/VIRTUAL_MODELS.md resolution step 1). The failover
 * engine uses {@link routeCandidates} for the full ordered list.
 *
 * @throws ModelNotFoundError naming the tier and every candidate's skip reason.
 */
function routeVirtual(config: ProxyConfig, catalog: Catalog, id: CanonicalId): RouteTarget {
  const entries = config.virtualModels?.[id.nativeModelId];
  if (entries === undefined) {
    throw new ModelNotFoundError(
      `Unknown virtual model tier "${id.nativeModelId}" (configured: ${
        Object.keys(config.virtualModels ?? {}).join(", ") || "none"
      })`,
    );
  }
  const { targets, reasons } = routeCandidates(config, catalog, entries);
  const first = targets[0];
  if (first !== undefined) return first;
  const why = entries.map((entry, i) => `${entry}: ${reasons[i] ?? "unavailable"}`).join("; ");
  throw new ModelNotFoundError(
    `Virtual tier "${id.nativeModelId}" has no available candidate (${why})`,
  );
}

/** Routing-time status of every configured virtual tier. */
export function virtualTierStatuses(config: ProxyConfig, catalog: Catalog): VirtualTierStatus[] {
  const out: VirtualTierStatus[] = [];
  for (const [name, entries] of Object.entries(config.virtualModels ?? {})) {
    const { reasons } = routeCandidates(config, catalog, entries);
    const available = entries.filter((_, i) => reasons[i] === undefined);
    out.push({
      name,
      candidates: entries,
      available,
      resolution: available[0] ?? null,
      reasons,
    });
  }
  return out;
}

/**
 * Public (API) view of the tier statuses for GET /v1/models and GET /v1/tiers
 * (design §5): blocked candidates are excluded from `candidates`, `available`,
 * and their parallel `reasons` (never advertised, R2), while the remaining
 * candidates keep config order. `virtualTierStatuses` keeps the raw list; the
 * API surfaces only ever expose this filtered view.
 */
export function publicTierStatuses(config: ProxyConfig, catalog: Catalog): VirtualTierStatus[] {
  return virtualTierStatuses(config, catalog).map((tier) => {
    const candidates: string[] = [];
    const reasons: (string | undefined)[] = [];
    tier.candidates.forEach((candidate, i) => {
      if (isBlockedCanonicalId(candidate, config.blockedModels)) return;
      candidates.push(candidate);
      reasons.push(tier.reasons[i]);
    });
    return {
      name: tier.name,
      candidates,
      available: tier.available,
      resolution: tier.resolution,
      reasons,
    };
  });
}

/**
 * Resolve a canonical id to a concrete outbound target. Thin dispatcher over
 * the per-backend resolvers.
 *
 * @throws UnsupportedProviderError when the provider is not configured.
 * @throws ProviderDisabledError when the provider is configured but inactive
 *   (no usable credential — e.g. Bedrock without a key, or an external
 *   provider whose `${VAR:-}` credential is still unset).
 * @throws ModelNotFoundError when the model is not in the catalog for the
 *   target region/backend, or cannot be invoked there.
 */
export function route(config: ProxyConfig, catalog: Catalog, id: CanonicalId): RouteTarget {
  // Blocklist enforcement (R2) comes first: a blocked canonical id is a clean
  // 404 regardless of provider/backend/catalog state.
  const canonicalId = formatCanonicalId(id);
  if (isBlockedCanonicalId(canonicalId, config.blockedModels)) {
    throw new ModelNotFoundError(`Model "${canonicalId}" is blocked by configuration`);
  }
  // Virtual tiers expand to their first available candidate.
  if (id.provider === VIRTUAL_PROVIDER) return routeVirtual(config, catalog, id);
  // External providers are driven by config provider `type`, not the model string.
  if (id.provider !== "bedrock") return routeExternal(config, id);
  // Bedrock guard BEFORE the per-backend resolvers: routeMantle does not
  // consult the catalog, so a disabled Bedrock would otherwise only fail
  // later (at auth resolution) with a confusing error.
  const disabledReason = bedrockDisabledReason(config.providers.bedrock?.credential);
  if (disabledReason !== undefined) throw new ProviderDisabledError("bedrock", disabledReason);
  if (id.backend === "converse") return routeConverse(config, catalog, id);
  return routeMantle(config, id); // backend === "mantle"
}
