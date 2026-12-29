import { credentialState } from "../auth/bedrock-mode.ts";
/**
 * Runtime model discovery + catalog + profile resolver (DESIGN §7).
 *
 * The proxy MUST NOT contain any hardcoded model list. All model/region
 * specifics are discovered at startup and refreshed periodically.
 *
 * Discovery sources (all authenticated with the same Bedrock bearer token,
 * verified: control-plane accepts the bearer):
 *   - Converse foundation models: GET {control}/foundation-models
 *   - Converse inference profiles: GET {control}/inference-profiles?type=SYSTEM_DEFINED
 *   - Mantle models:               GET {mantle}/v1/models
 */
import {
  assertSafeExternalOrigin,
  awsRegionForKey,
  type CredentialPoolEntry,
  type ExternalProviderConfig,
  hostForRegion,
  type ProfilePreference,
  type ProxyConfig,
  type RegionKey,
} from "../config.ts";
import { ConfigError, ModelNotFoundError } from "../errors.ts";
import { errorMessage, logger } from "../logging/logger.ts";
import { resolveSecret } from "../secrets.ts";
import { isBlockedCanonicalId } from "./blocklist.ts";
import { type Backend, formatCanonicalId, isAnthropic } from "./canonical-id.ts";

/** Timeout for a single discovery HTTP request (bounds startup/refresh hangs). */
const DISCOVERY_TIMEOUT_MS = 15_000;

/**
 * Hard cap on a discovery response body (bytes). Discovery payloads are
 * untrusted upstream data; reading them with an unbounded res.json()/text()
 * could buffer an arbitrarily large body into memory.
 */
export const MAX_DISCOVERY_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

/** Max length of a SourceStatus detail / error-log body excerpt (chars). */
const DISCOVERY_DETAIL_MAX_CHARS = 200;

/** Concatenate byte chunks collected from a bounded read. */
function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Read a response body as UTF-8 text, aborting once it exceeds `maxBytes`.
 * A minimal Response-shaped stub without a stream body falls back to text().
 */
async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  const body = res.body;
  if (body === undefined || body === null) {
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`Discovery response exceeds the ${maxBytes}-byte limit`);
    }
    return text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Discovery response exceeds the ${maxBytes}-byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(concatBytes(chunks, total));
}

/** Parse a bounded discovery response body as JSON (safe error message). */
async function parseJsonBody(res: Response, maxBytes: number): Promise<unknown> {
  const text = await readBodyCapped(res, maxBytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Discovery response was not valid JSON");
  }
}

/**
 * Strip URL credentials and query/fragment from a URL-ish string. Falls back to
 * a conservative regex strip when the value is not a parseable URL.
 */
function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const port = u.port !== "" ? `:${u.port}` : "";
    return `${u.protocol}//${u.hostname}${port}${u.pathname}`;
  } catch {
    return raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1").replace(/[?#].*$/, "");
  }
}

/**
 * Non-ok discovery response. `message` keeps the raw URL + body excerpt for
 * server-side logs; {@link safeDetail} is the redacted, status-scoped summary
 * allowed to surface via SourceStatus (/status.json renders it publicly): never
 * a raw upstream body or URL credentials.
 */
class DiscoveryHttpError extends Error {
  readonly url: string;
  readonly status: number;

  constructor(url: string, status: number, bodyPreview: string) {
    super(`Discovery GET ${url} failed: ${status} ${bodyPreview}`);
    this.name = "DiscoveryHttpError";
    this.url = url;
    this.status = status;
  }

  safeDetail(): string {
    return `Discovery GET ${redactUrl(this.url)} failed: ${this.status}`;
  }
}

/**
 * Redact an error message for a public SourceStatus.detail: URL credentials
 * and query strings are dropped, whitespace is collapsed, and the text is
 * capped. Raw discovery bodies are never included; full errors are logged
 * server-side.
 */
export function sanitizeSourceDetail(err: unknown): string {
  if (err instanceof DiscoveryHttpError) return err.safeDetail();
  let msg = errorMessage(err).replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (matched) =>
    redactUrl(matched),
  );
  msg = msg.replace(/\s+/g, " ").trim();
  return msg.length > DISCOVERY_DETAIL_MAX_CHARS
    ? `${msg.slice(0, DISCOVERY_DETAIL_MAX_CHARS - 3)}...`
    : msg;
}

/**
 * PC9: ± jitter applied to each refresh period so multiple proxy instances (and
 * successive refreshes) don't stampede every discovery source in a synchronized
 * burst. A period of `base` becomes a uniform random in `[base·(1-r), base·(1+r)]`.
 */
const REFRESH_JITTER_RATIO = 0.15;

/**
 * PC9: per-source failure cooldown. A source that errors during discovery is
 * skipped for a growing cooldown (base·2^consecutiveFailures, capped) before it
 * is re-attempted, so a flapping/broken source is not re-hit at full cost every
 * refresh cycle. Cleared on the first success.
 */
const SOURCE_COOLDOWN_BASE_MS = 60_000; // 1 min after the first failure
const SOURCE_COOLDOWN_CAP_MS = 30 * 60_000; // capped at 30 min

/** Compute a jittered interval in ms (PC9). Exported for deterministic testing. */
export function jitteredInterval(baseMs: number, rand: () => number = Math.random): number {
  const spread = baseMs * REFRESH_JITTER_RATIO;
  return baseMs - spread + rand() * (2 * spread);
}

/**
 * Tracks consecutive discovery failures per source and derives a cooldown
 * window (PC9). `shouldSkip(source, now)` returns true while a failed source is
 * still cooling down; `recordSuccess`/`recordFailure` update the state.
 */
export class SourceBackoff {
  private readonly failures = new Map<string, { count: number; nextAttemptMs: number }>();

  shouldSkip(source: string, nowMs: number = Date.now()): boolean {
    const s = this.failures.get(source);
    return s !== undefined && nowMs < s.nextAttemptMs;
  }

  recordSuccess(source: string): void {
    this.failures.delete(source);
  }

  recordFailure(source: string, nowMs: number = Date.now()): void {
    const prev = this.failures.get(source);
    const count = (prev?.count ?? 0) + 1;
    const cooldown = Math.min(SOURCE_COOLDOWN_BASE_MS * 2 ** (count - 1), SOURCE_COOLDOWN_CAP_MS);
    this.failures.set(source, { count, nextAttemptMs: nowMs + cooldown });
  }

  /** The cooldown window (ms) a source with `count` consecutive failures gets. */
  static cooldownMs(count: number): number {
    if (count <= 0) return 0;
    return Math.min(SOURCE_COOLDOWN_BASE_MS * 2 ** (count - 1), SOURCE_COOLDOWN_CAP_MS);
  }
}

/**
 * Outcome of one discovery source — either a Bedrock region
 * (`bedrock:<regionKey>`, or `bedrock` when disabled) or an external provider
 * key. Carried on the immutable Catalog snapshot so status endpoints render
 * the same view the discovery loop produced, replaced atomically on refresh.
 */
export interface SourceStatus {
  readonly source: string;
  readonly state: "ok" | "error" | "skipped" | "disabled";
  /** Human-readable detail (error message / skip reason). Absent when ok. */
  readonly detail?: string;
}

/** A model discovered in a specific region + backend. */
export interface DiscoveredModel {
  /** Provider id: "bedrock" or an external provider key (e.g. "deepseek"). */
  readonly provider: string;
  readonly awsRegion: string;
  /**
   * Region/profile family. For Bedrock: "us" | "eu" | "global".
   * For external providers: "global" (single-endpoint) or region code
   * (multi-regional providers like Alibaba: "ap-southeast-1", "eu-central-1").
   */
  readonly regionKey: string;
  readonly backend: Backend;
  readonly nativeModelId: string;
  readonly isAnthropic: boolean;
  /** Converse only: whether bare on-demand invocation is supported. */
  readonly supportsOnDemand: boolean;
  /** Converse only: resolved inference-profile ids that map to this model. */
  readonly profiles: readonly string[];
  readonly streaming: boolean;
}

/** Raw shapes returned by the discovery sources (subset consumed). */
interface FoundationModelSummary {
  modelId?: string;
  inferenceTypesSupported?: string[];
  responseStreamingSupported?: boolean;
  modelLifecycle?: { status?: string };
}
interface InferenceProfileSummary {
  inferenceProfileId?: string;
  status?: string;
  models?: { modelArn?: string }[];
}
interface MantleModel {
  id?: string;
  status?: string;
}

/**
 * Fetches discovery data for a region. Injectable for testing.
 */
export interface DiscoveryClient {
  listFoundationModels(awsRegion: string): Promise<FoundationModelSummary[]>;
  listInferenceProfiles(awsRegion: string): Promise<InferenceProfileSummary[]>;
  listMantleModels(awsRegion: string): Promise<MantleModel[]>;
}

/** Extract the base foundation-model id from an inference-profile model ARN. */
function baseModelIdFromArn(modelArn: string): string | null {
  // arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-5-...
  const idx = modelArn.indexOf("foundation-model/");
  if (idx === -1) return null;
  return modelArn.slice(idx + "foundation-model/".length);
}

/**
 * Live HTTP discovery client using the Bedrock bearer token (DESIGN §7.1, §8.2).
 */
/**
 * Provides a Bedrock bearer token for a given AWS region.
 *
 * - Production (long-term key): returns the same region-agnostic key for all regions.
 * - Development (short-lived key): mints a region-scoped token per region, since
 *   short-lived Bedrock keys are region-bound (verified: a us-east-1 token is
 *   rejected 403 by the eu-west-1 control-plane).
 */
export type RegionTokenProvider = (awsRegion: string) => Promise<string> | string;

/**
 * Live HTTP discovery client using per-region Bedrock bearer tokens
 * (DESIGN §7.1, §8.2).
 */
export function createHttpDiscoveryClient(
  config: ProxyConfig,
  tokenProvider: RegionTokenProvider,
): DiscoveryClient {
  const hosts = config.providers.bedrock?.hosts;
  if (!hosts) {
    // Only reachable when Bedrock is enabled (buildRuntime checks first);
    // kept as a hard guard so a future caller can't dereference undefined.
    throw new ConfigError("Bedrock discovery requires a configured providers.bedrock block");
  }

  async function getJson<T>(url: string, awsRegion: string): Promise<T> {
    const token = await tokenProvider(awsRegion);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      // A3: a CREDENTIALED discovery fetch never follows a provider-issued
      // redirect. The control-plane host is operator-configured, but a 3xx
      // Location is not — following it could aim the authoritative Bearer token
      // at a link-local/RFC-1918/metadata host. "manual" surfaces the 3xx; the
      // !res.ok branch below turns it into a per-source discovery error (never
      // fatal to boot). Mirrors src/http/upstream.ts.
      redirect: "manual",
    });
    if (!res.ok) {
      let preview = "";
      try {
        preview = (await readBodyCapped(res, MAX_DISCOVERY_BODY_BYTES)).slice(
          0,
          DISCOVERY_DETAIL_MAX_CHARS,
        );
      } catch {
        preview = ""; // diagnostic body read failed — keep the status error
      }
      throw new DiscoveryHttpError(url, res.status, preview);
    }
    return (await parseJsonBody(res, MAX_DISCOVERY_BODY_BYTES)) as T;
  }

  return {
    async listFoundationModels(awsRegion) {
      const host = hostForRegion(hosts.control, awsRegion);
      const data = await getJson<{ modelSummaries?: FoundationModelSummary[] }>(
        `https://${host}/foundation-models`,
        awsRegion,
      );
      return data.modelSummaries ?? [];
    },
    async listInferenceProfiles(awsRegion) {
      const host = hostForRegion(hosts.control, awsRegion);
      const data = await getJson<{ inferenceProfileSummaries?: InferenceProfileSummary[] }>(
        `https://${host}/inference-profiles?type=SYSTEM_DEFINED`,
        awsRegion,
      );
      return data.inferenceProfileSummaries ?? [];
    },
    async listMantleModels(awsRegion) {
      const host = hostForRegion(hosts.mantle, awsRegion);
      const data = await getJson<{ data?: MantleModel[] }>(`https://${host}/v1/models`, awsRegion);
      return data.data ?? [];
    },
  };
}

/** Build the DiscoveredModel list for a single region from raw discovery data. */
export function buildRegionCatalog(
  regionKey: RegionKey,
  awsRegion: string,
  foundationModels: FoundationModelSummary[],
  inferenceProfiles: InferenceProfileSummary[],
  mantleModels: MantleModel[],
): DiscoveredModel[] {
  // Map baseModelId -> set of profile ids that route to it.
  const profilesByBase = new Map<string, string[]>();
  for (const p of inferenceProfiles) {
    if (!p.inferenceProfileId || p.status !== "ACTIVE") continue;
    for (const m of p.models ?? []) {
      if (!m.modelArn) continue;
      const base = baseModelIdFromArn(m.modelArn);
      if (!base) continue;
      const list = profilesByBase.get(base) ?? [];
      if (!list.includes(p.inferenceProfileId)) list.push(p.inferenceProfileId);
      profilesByBase.set(base, list);
    }
  }

  const out: DiscoveredModel[] = [];

  // Converse models (foundation models).
  for (const fm of foundationModels) {
    if (!fm.modelId) continue;
    if (fm.modelLifecycle?.status && fm.modelLifecycle.status !== "ACTIVE") continue;
    const inf = fm.inferenceTypesSupported ?? [];
    out.push({
      provider: "bedrock",
      awsRegion,
      regionKey,
      backend: "converse",
      nativeModelId: fm.modelId,
      isAnthropic: isAnthropic(fm.modelId),
      supportsOnDemand: inf.includes("ON_DEMAND"),
      profiles: profilesByBase.get(fm.modelId) ?? [],
      streaming: fm.responseStreamingSupported ?? false,
    });
  }

  // Mantle models.
  for (const mm of mantleModels) {
    if (!mm.id) continue;
    if (mm.status && mm.status !== "available") continue;
    out.push({
      provider: "bedrock",
      awsRegion,
      regionKey,
      backend: "mantle",
      nativeModelId: mm.id,
      isAnthropic: isAnthropic(mm.id),
      supportsOnDemand: true, // Mantle invokes by id directly
      profiles: [],
      streaming: true,
    });
  }

  return out;
}

/** Pool entries usable for discovery: non-empty and non-placeholder. */
function usablePool(pool: readonly CredentialPoolEntry[]): CredentialPoolEntry[] {
  return pool.filter((e) => {
    const state = credentialState(e.credential);
    return state !== "empty" && state !== "placeholder";
  });
}

type PoolDiscoveryResult =
  | { ok: true; data: { id: string }[]; keyLabel?: string }
  | { ok: false; status: number; attempted: number };

/**
 * Validate an external `/models` payload: it must be an object whose `data`
 * field is an array; entries without a non-empty string `id` (and a bare
 * `models/` namespace with nothing after it) are skipped as malformed rather
 * than trusted.
 */
function parseExternalModels(body: unknown): { id: string }[] {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Malformed discovery response: expected a JSON object");
  }
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    throw new Error("Malformed discovery response: data must be an array");
  }
  const models: { id: string }[] = [];
  for (const item of data) {
    if (item === null || typeof item !== "object") continue;
    const id = (item as { id?: unknown }).id;
    if (typeof id !== "string") continue;
    if (id.trim() === "" || id === "models/") continue;
    models.push({ id });
  }
  return models;
}

/**
 * Fetch a /models discovery endpoint walking a credential pool in order: the
 * first key the endpoint accepts wins. Only 401/403 (key rejected) advance to
 * the next key — any other non-ok status is key-independent (bad path, 404,
 * 5xx) and stops the walk. Network errors PROPAGATE to the caller's catch (a
 * dead host is key-independent too). Bearer-only by /models convention.
 */
async function fetchModelsWithPool(
  url: string,
  pool: readonly CredentialPoolEntry[],
  sourceId: string,
): Promise<PoolDiscoveryResult> {
  let lastStatus = 0;
  let attempted = 0;
  for (const entry of pool) {
    attempted++;
    const res = await fetch(url, {
      // Resolve the credential at call time (file/env refs are read fresh).
      headers: { authorization: `Bearer ${resolveSecret(entry.credential)}` },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      // A3: a credentialed /models fetch never follows a redirect (same policy
      // as {@link createHttpDiscoveryClient}). A 3xx is neither 401 nor 403, so
      // it stops the credential-pool walk and surfaces as a source error rather
      // than being followed with the key attached.
      redirect: "manual",
    });
    if (res.ok) {
      const body = await parseJsonBody(res, MAX_DISCOVERY_BODY_BYTES);
      return {
        ok: true,
        data: parseExternalModels(body),
        ...(entry.label ? { keyLabel: entry.label } : {}),
      };
    }
    lastStatus = res.status;
    if (res.status !== 401 && res.status !== 403) {
      return { ok: false, status: res.status, attempted };
    }
    logger.warn("discovery key rejected, advancing credential pool", {
      source: sourceId,
      status: res.status,
      keyLabel: entry.label,
    });
  }
  return { ok: false, status: lastStatus, attempted };
}

/** SourceStatus detail for a failed pool discovery (keeps the classic wording). */
function discoveryErrorDetail(result: { status: number; attempted: number }): string {
  return `discovery returned HTTP ${result.status}${
    result.attempted > 1 ? ` after ${result.attempted} pool key(s)` : ""
  }`;
}

/**
 * Append discovered external models for a base provider id AND every clone
 * provider id that inherits from it (design §1.7): discovery fetches the base
 * endpoint once, and the same model list is addressable under each clone's
 * canonical provider id. The `models/` namespace prefix is stripped (some
 * OpenAI-compatible endpoints namespace ids, e.g. Gemini returns
 * "models/gemini-3.6-flash" but chat/completions wants the bare id).
 */
function pushExternalModels(
  out: DiscoveredModel[],
  providerIds: readonly string[],
  provider: ExternalProviderConfig,
  regionKey: string,
  data: { id: string }[],
): void {
  const backend: Backend = provider.type === "anthropic" ? "anthropic" : "openai";
  for (const m of data) {
    if (!m.id) continue;
    const nativeModelId = m.id.startsWith("models/") ? m.id.slice("models/".length) : m.id;
    for (const providerId of providerIds) {
      out.push({
        provider: providerId,
        awsRegion: "",
        regionKey,
        backend,
        nativeModelId,
        isAnthropic: provider.type === "anthropic",
        supportsOnDemand: true,
        profiles: [],
        streaming: true,
      });
    }
  }
}

/**
 * Discover external (non-Bedrock) provider models at runtime by fetching each
 * provider's configured `modelsUrl` (an OpenAI-style `/models` endpoint). NO
 * model ids are hardcoded anywhere — they come from the live endpoint, exactly
 * like Bedrock discovery. Each model becomes a single `global`-prefix entry
 * addressable as `<provider>.<backend>.global.<nativeModelId>`.
 *
 * Clone providers (`cloneOf`) share their base provider's endpoint and
 * credentials: discovery runs ONCE per base provider (source status per base)
 * and maps the discovered models under both the base and every clone provider
 * id, so `/v1/models` lists clone canonical ids too (design §1.7).
 *
 * A provider whose credential pool is empty/placeholder-only is skipped WITHOUT
 * a network call (`skipped` status) — that is the "configured but inactive"
 * state of `"${VAR:-}"` defaults. A provider whose discovery fails gets an
 * `error` status; neither ever fails the caller (best-effort).
 */
export async function discoverExternalCatalog(
  config: ProxyConfig,
  backoff?: SourceBackoff,
): Promise<{
  models: DiscoveredModel[];
  statuses: SourceStatus[];
}> {
  const out: DiscoveredModel[] = [];
  const statuses: SourceStatus[] = [];
  const entries = Object.entries(config.providers.external);
  // Map each base provider id to its clone provider ids (validation rules out
  // chains, so every clone hangs off a base).
  const clonesByBase = new Map<string, string[]>();
  for (const [key, provider] of entries) {
    if (provider.cloneOf === undefined) continue;
    const list = clonesByBase.get(provider.cloneOf) ?? [];
    list.push(key);
    clonesByBase.set(provider.cloneOf, list);
  }
  const providerIdsFor = (key: string): string[] => [key, ...(clonesByBase.get(key) ?? [])];
  await Promise.all(
    entries.map(async ([providerKey, provider]) => {
      if (provider.cloneOf !== undefined) return; // discovered via its base only

      // Multi-region provider: discover from each configured region
      if (provider.regions) {
        await Promise.all(
          Object.entries(provider.regions).map(async ([regionCode, region]) => {
            const sourceId = `${providerKey}:${regionCode}`;

            // Missing-info region (unset env ref) — skipped with its reason,
            // never blocking sibling regions or the boot.
            if (region.inactiveReason) {
              logger.warn("region inactive, skipping discovery", {
                provider: providerKey,
                region: regionCode,
                reason: region.inactiveReason,
              });
              statuses.push({
                source: sourceId,
                state: "skipped",
                detail: region.inactiveReason,
              });
              return;
            }

            const pool = usablePool(region.credentials ?? provider.credentials);
            if (pool.length === 0) {
              logger.warn("region credential unset, skipping discovery", {
                provider: providerKey,
                region: regionCode,
              });
              statuses.push({
                source: sourceId,
                state: "skipped",
                detail: "credential unset or placeholder for region",
              });
              return;
            }

            if (backoff?.shouldSkip(sourceId)) {
              statuses.push({
                source: sourceId,
                state: "skipped",
                detail: "cooling down after discovery failure (PC9 backoff)",
              });
              return;
            }

            try {
              assertSafeExternalOrigin(region.modelsUrl);
              const result = await fetchModelsWithPool(region.modelsUrl, pool, sourceId);

              if (!result.ok) {
                // Workspace hosts may 404 on /api/v1/models (Singapore does)
                // Log but don't fail - other regions may work
                logger.warn("region discovery returned non-ok", {
                  provider: providerKey,
                  region: regionCode,
                  status: result.status,
                });
                backoff?.recordFailure(sourceId);
                statuses.push({
                  source: sourceId,
                  state: "error",
                  detail: discoveryErrorDetail(result),
                });
                return;
              }

              pushExternalModels(
                out,
                providerIdsFor(providerKey),
                provider,
                regionCode, // ← Region code instead of "global"
                result.data,
              );

              backoff?.recordSuccess(sourceId);
              statuses.push({ source: sourceId, state: "ok" });
            } catch (err) {
              logger.error("region discovery failed", {
                provider: providerKey,
                region: regionCode,
                message: errorMessage(err),
              });
              backoff?.recordFailure(sourceId);
              statuses.push({
                source: sourceId,
                state: "error",
                detail: sanitizeSourceDetail(err),
              });
            }
          }),
        );
        return; // Exit early - multi-region handling complete
      }

      // Single-endpoint provider (existing logic). Missing-info provider
      // (unset env ref left baseUrl/modelsUrl/workspaceId empty) — skipped
      // with its reason, zero network calls, boot unaffected.
      if (provider.inactiveReason) {
        logger.warn("external provider inactive, skipping discovery", {
          provider: providerKey,
          reason: provider.inactiveReason,
        });
        statuses.push({
          source: providerKey,
          state: "skipped",
          detail: provider.inactiveReason,
        });
        return;
      }
      const pool = usablePool(provider.credentials);
      if (pool.length === 0) {
        logger.warn("external provider credential unset, skipping discovery", {
          provider: providerKey,
        });
        statuses.push({
          source: providerKey,
          state: "skipped",
          detail: "credential unset or placeholder — set the provider API key to activate",
        });
        return;
      }
      // PC9: a source that keeps failing is put on a growing cooldown so we
      // don't re-hit a broken/flapping endpoint at full cost every refresh.
      if (backoff?.shouldSkip(providerKey)) {
        statuses.push({
          source: providerKey,
          state: "skipped",
          detail: "cooling down after a recent discovery failure (PC9 backoff)",
        });
        return;
      }
      try {
        // SEC-9: block a credentialed discovery fetch to an internal/metadata
        // host (the modelsUrl is operator-configured and may differ from the
        // message-path origin, so it is guarded independently).
        assertSafeExternalOrigin(provider.modelsUrl);
        // The modelsUrl is an OpenAI-style /models endpoint, which by convention
        // authenticates with a bearer token — even for providers whose message
        // path uses x-api-key (e.g. Alibaba's compatible-mode /models rejects
        // x-api-key with 401 but accepts bearer; DeepSeek accepts both). Bearer
        // is the safe universal choice for discovery, independent of message
        // auth. The pool is walked in order: an auth-rejected key advances to
        // the next (VIRTUAL_MODELS.md) so a dead primary key can't blank the
        // catalog; non-auth failures are key-independent and stop the walk.
        const result = await fetchModelsWithPool(provider.modelsUrl, pool, providerKey);
        if (!result.ok) {
          logger.error("provider discovery returned non-ok, skipping", {
            provider: providerKey,
            status: result.status,
          });
          backoff?.recordFailure(providerKey);
          statuses.push({
            source: providerKey,
            state: "error",
            detail: discoveryErrorDetail(result),
          });
          return;
        }
        pushExternalModels(out, providerIdsFor(providerKey), provider, "global", result.data);
        backoff?.recordSuccess(providerKey);
        statuses.push({ source: providerKey, state: "ok" });
      } catch (err) {
        // A provider dropping out of discovery is a capability-loss event
        // (its models silently vanish from the catalog) — log at error.
        logger.error("provider discovery failed, skipping", {
          provider: providerKey,
          message: errorMessage(err),
        });
        backoff?.recordFailure(providerKey);
        statuses.push({
          source: providerKey,
          state: "error",
          detail: sanitizeSourceDetail(err),
        });
      }
    }),
  );
  return { models: filterBlockedModels(out, config.blockedModels), statuses };
}

/**
 * Filter models matched by `config.blockedModels` out of a discovery result
 * (R2): blocked models never enter the Catalog, so listings (/v1/models,
 * /status.json) and counts omit them. The canonical id is constructed exactly
 * as the router's `formatCanonicalId` does.
 */
function filterBlockedModels(
  models: readonly DiscoveredModel[],
  blockedModels: readonly string[] | undefined,
): DiscoveredModel[] {
  if (blockedModels === undefined || blockedModels.length === 0) return [...models];
  return models.filter(
    (m) =>
      !isBlockedCanonicalId(
        formatCanonicalId({
          provider: m.provider,
          backend: m.backend,
          profilePrefix: m.regionKey,
          nativeModelId: m.nativeModelId,
        }),
        blockedModels,
      ),
  );
}

/** Key used to look up a discovered model. */
function catalogKey(regionKey: string, backend: Backend, nativeModelId: string): string {
  return `${regionKey}|${backend}|${nativeModelId}`;
}

/**
 * The in-memory catalog across all configured regions. Immutable snapshot;
 * a refresh produces a new Catalog instance.
 */
export class Catalog {
  private readonly byKey: Map<string, DiscoveredModel>;
  readonly models: readonly DiscoveredModel[];
  /** Per-source discovery outcomes (Bedrock regions + external providers). */
  readonly sources: readonly SourceStatus[];

  constructor(models: DiscoveredModel[], sources: readonly SourceStatus[] = []) {
    this.models = models;
    this.sources = sources;
    this.byKey = new Map();
    for (const m of models) {
      this.byKey.set(catalogKey(m.regionKey, m.backend, m.nativeModelId), m);
    }
  }

  get(regionKey: string, backend: Backend, nativeModelId: string): DiscoveredModel | undefined {
    return this.byKey.get(catalogKey(regionKey, backend, nativeModelId));
  }
}

/**
 * Resolve the Converse invocation id for a discovered model (DESIGN §7.3).
 *
 *   1. profilePreference === "global" and a global.* profile exists -> use it
 *   2. a <regionFamily>.* profile exists                            -> use it
 *   3. supportsOnDemand                                             -> bare id
 *   4. otherwise                                                    -> throw
 *
 * "auto" behaves as: prefer global, else region family, else bare.
 * "regional" prefers the region-family profile before global.
 */
export function resolveInvocationId(model: DiscoveredModel, preference: ProfilePreference): string {
  const globalProfile = model.profiles.find((p) => p.startsWith("global."));
  const familyProfile = model.profiles.find((p) => p.startsWith(`${model.regionKey}.`));

  const ordered: (string | undefined)[] =
    preference === "regional" ? [familyProfile, globalProfile] : [globalProfile, familyProfile];

  for (const candidate of ordered) {
    if (candidate) return candidate;
  }
  if (model.supportsOnDemand) return model.nativeModelId;

  throw new ModelNotFoundError(
    `Model "${model.nativeModelId}" is not usable in region "${model.awsRegion}": no inference profile and no on-demand support`,
  );
}

/**
 * Discover all configured sources and build a Catalog.
 *
 * NEVER throws for discovery failures — Bedrock is optional and any region
 * (including the primary) failing degrades to that region's models being
 * absent, with an `error` SourceStatus surfaced to /status.json and
 * /api/config/status. A crash here would put the container in a restart loop
 * and take the (still-working) external providers and the config UI down
 * with it. `client === null` means Bedrock is disabled: no region discovery
 * happens at all (zero network calls).
 */
export async function discoverCatalog(
  config: ProxyConfig,
  client: DiscoveryClient | null,
  backoff?: SourceBackoff,
): Promise<Catalog> {
  const sources: SourceStatus[] = [];
  const all: DiscoveredModel[] = [];

  if (client === null) {
    sources.push({ source: "bedrock", state: "disabled" });
  } else {
    // Discover all regions concurrently: total latency becomes max(region)
    // rather than sum(region). Failures (any region, incl. primary) are
    // logged and skipped (best-effort).
    const perRegion = await Promise.all(
      config.regions.map(async (region): Promise<DiscoveredModel[]> => {
        const awsRegion = awsRegionForKey(config, region.key);
        try {
          const [fm, ip, mm] = await Promise.all([
            client.listFoundationModels(awsRegion),
            client.listInferenceProfiles(awsRegion),
            client.listMantleModels(awsRegion),
          ]);
          return buildRegionCatalog(region.key, awsRegion, fm, ip, mm);
        } catch (err) {
          // A region dropping out means its models vanish from the catalog —
          // capability loss, log at error (but don't fail startup).
          logger.error("region discovery failed, skipping", {
            region: awsRegion,
            message: errorMessage(err),
          });
          sources.push({
            source: `bedrock:${region.key}`,
            state: "error",
            detail: sanitizeSourceDetail(err),
          });
          return [];
        }
      }),
    );
    all.push(...perRegion.flat());
    for (const region of config.regions) {
      if (!sources.some((s) => s.source === `bedrock:${region.key}`)) {
        sources.push({ source: `bedrock:${region.key}`, state: "ok" });
      }
    }
  }

  // Discover external (non-Bedrock) provider models at runtime from each
  // provider's configured discovery endpoint (DESIGN §7 — no hardcoded ids).
  const external = await discoverExternalCatalog(config, backoff);
  all.push(...external.models);
  sources.push(...external.statuses);
  return new Catalog(filterBlockedModels(all, config.blockedModels), sources);
}

/**
 * Holds the current catalog and refreshes it periodically. On refresh failure
 * the previous catalog is retained (DESIGN §7.4).
 */
export class CatalogManager {
  private catalog: Catalog;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** In-flight refresh, if any (single-flight guard). */
  private refreshing: Promise<void> | undefined;
  /** Set by stop(); a late-resolving refresh must not write into a dead manager. */
  private stopped = false;
  /** PC9: per-source discovery cooldown state, persistent across refreshes. */
  private readonly backoff = new SourceBackoff();

  private constructor(
    initial: Catalog,
    private readonly config: ProxyConfig,
    private readonly client: DiscoveryClient | null,
  ) {
    this.catalog = initial;
  }

  /**
   * Perform initial discovery and return a started manager. Discovery
   * failures never throw (see discoverCatalog); `client === null` means
   * Bedrock is disabled and only external providers are discovered.
   */
  static async start(config: ProxyConfig, client: DiscoveryClient | null): Promise<CatalogManager> {
    const initial = await discoverCatalog(config, client);
    const mgr = new CatalogManager(initial, config, client);
    mgr.scheduleRefresh();
    return mgr;
  }

  current(): Catalog {
    return this.catalog;
  }

  private scheduleRefresh(): void {
    // PC9: jittered self-rescheduling timer (not a fixed setInterval) so
    // multiple proxy instances — and successive refreshes — do not fire in a
    // synchronized burst against every discovery source at once. Each period is
    // the configured interval ± REFRESH_JITTER_RATIO.
    const baseMs = this.config.refreshIntervalMinutes * 60_000;
    const next = jitteredInterval(baseMs);
    this.timer = setTimeout(() => {
      void this.refresh().finally(() => {
        if (!this.stopped) this.scheduleRefresh();
      });
    }, next);
    // Do not keep the process alive solely for refresh.
    if (typeof this.timer === "object" && this.timer && "unref" in this.timer) {
      (this.timer as { unref: () => void }).unref();
    }
  }

  /**
   * Rediscover the catalog. Single-flight: overlapping calls (a slow refresh
   * outlasting the interval, or a manual trigger racing a tick) share the one
   * in-flight promise, so a slower discovery can never resolve last and
   * overwrite a newer catalog with stale data. A refresh that resolves after
   * stop() is discarded (the stopped flag guards the assignment).
   */
  async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const next = await discoverCatalog(this.config, this.client, this.backoff);
        if (!this.stopped) this.catalog = next;
      } catch (err) {
        // Refresh failure is a staleness/capability risk (catalog stops
        // tracking new models) — log at error, but keep serving the last good
        // catalog rather than going dark.
        logger.error("catalog refresh failed, keeping previous catalog", {
          message: errorMessage(err),
        });
      }
    })().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
