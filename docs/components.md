# Components

Major components and their responsibilities. Grouped by subsystem. Each entry
notes the source file and its key exported symbols.

---

## Component overview

```mermaid
graph TB
    subgraph Entry
        SERVER["server.ts"]
    end
    subgraph Core
        CONFIG["config.ts"]
        ERRORS["errors.ts"]
        EFFORT["effort.ts"]
        ROUTER["router.ts"]
        FAILOVER["failover.ts"]
        AFFINITY["session-affinity.ts"]
    end
    subgraph Model
        CID["model/canonical-id.ts"]
        CAT["model/catalog.ts"]
    end
    subgraph Translation
        IR["ir/types.ts"]
        RELAY["paths/relay.ts"]
        PP["paths/passthrough.ts"]
        PC["paths/converse.ts"]
        PM["paths/mantle.ts"]
        NORM["paths/normalize.ts"]
        MCP["paths/mcp-blocks.ts"]
        OPT["paths/context-optimizer.ts"]
    end
    subgraph Streaming
        ASE["stream/anthropic-sse.ts"]
        CE["stream/converse-events.ts"]
        OSE["stream/openai-sse.ts"]
        KAT["stream/keepalive-tee.ts"]
    end
    subgraph Auth
        INB["auth/inbound.ts"]
        BT["auth/bedrock-token.ts"]
        TPV["auth/token-provider.ts"]
    end
    subgraph HTTP
        UP["http/upstream.ts"]
        UI["http/*-page.ts + shell.ts + zip.ts"]
    end
    subgraph Logging
        LOG["logging/logger.ts"]
        LS["logging/log-store.ts"]
        CAP["logging/capture.ts"]
        IDB["logging/index-db.ts"]
        WR["logging/writer.ts + writer-worker.ts"]
        MET["logging/metrics.ts"]
        PS["logging/prompt-surface.ts"]
        RC["logging/request-context.ts"]
        SA["logging/serving-alert.ts"]
    end

    SERVER --> CONFIG
    SERVER --> ROUTER
    SERVER --> INB
    SERVER --> TPV
    SERVER --> CAT
    SERVER --> FAILOVER
    SERVER --> AFFINITY
    SERVER --> PP & PC & PM
    SERVER --> RELAY
    SERVER --> UI
    SERVER --> CAP
    SERVER --> LOG
    SERVER --> MET
    ROUTER --> CID
    ROUTER --> CAT
    ROUTER --> FAILOVER
    CAT --> CID
    PP --> UP & RELAY & KAT & EFFORT
    PC --> UP & IR & CE & RELAY & NORM & EFFORT
    PM --> UP & IR & OSE & RELAY & NORM & EFFORT
    NORM --> MCP
    SERVER --> OPT
    RELAY --> IR & ERRORS
    CE --> ASE
    OSE --> ASE
    TPV --> BT
    UP --> LOG
    CAP --> LS & MET & PS
    LS --> IDB & WR
    LS --> LOG
    SERVER --> RC & SA
```

---

## Entrypoint

### `server.ts`
The HTTP entrypoint built on `Bun.serve`. Holds a mutable `Runtime` (config,
token provider, `CatalogManager`, `LogStore`) that is swapped atomically on
hot-reload. Routing is **declarative per-surface route tables** (`INFERENCE_ROUTES` /
`ADMIN_ROUTES`, each a `Route[]`); a generic handler per listener matches the
request against its surface's table, applies the route's auth/CSRF gates
(against that surface's key pool), then invokes the handler with a
per-request `RouteContext`. `startListeners` binds the inference listener
(always), an additional HTTPS inference listener on `server.tlsPort` in
dual-listener mode (`server.tls` + `tlsPort`; `server.port` then serves plain
HTTP for the same handler with a startup warning), and the admin listener
(only with an `admin` block), loading native
TLS (`server.tls` / `admin.tls`) and downgrading a non-loopback admin bind
to loopback when no effective TLS is configured.

- `main()` — load config, build runtime, start server, own `reloadRuntime`.
- `buildRuntime(config)` — assemble token provider + discovery client + catalog + log store.
- `createFetchHandler(getRuntime, reloadRuntime, surface)` — build the
  per-surface (`"inference" | "admin"`) fetch handler independently of the
  server, so routing + auth gates are unit-testable against plain `Request`s
  with a stubbed runtime. `getRuntime` reads the live (hot-reload-swapped)
  runtime; `reloadRuntime` validates + persists + rebuilds. Listener changes
  on reload are detected by `listenerTopologyKey` (save + `restart required
  for listener changes` log; existing listeners keep serving).
- `startListeners(opts)` — bind inference (+ HTTPS inference on `tlsPort` in
  dual mode, + admin when configured) listeners via an injectable `serve`
  seam; returns `{ inference, inferenceTls?, admin? }`.
- `withServedModel(response, servedModel)` — stamps `x-ccpp-served-model:
  <served canonical id>` on successful `/v1/messages` and `/api/chat`
  responses (post-failover candidate, streaming-safe, never on errors).
- `reloadRuntime(rawConfig)` (in `main`) — serialized validate → build → persist
  → atomic single-reference swap → stop the replaced `CatalogManager` **and**
  `LogStore`.
- `authenticateManagement(req, config)` — admin-surface `requiresAuth` gate;
  delegates to `authenticateAdmin` (`config.admin.keys` ONLY — inference keys
  never authorize management). Inference routes gate on `authenticateInbound`
  (`config.inboundAuth.keys`); the two pools never cross.
- `assertCsrf(req, url)` — CSRF defense for state-changing POSTs: requires the
  `x-ccpp-csrf` header and rejects a cross-origin `Origin`.
- `resolvePort()` — parse `PORT` env with a NaN/range guard (fail fast).
- `runInference(...)` — parse model → route → select credential → dispatch to path handler.
- `dispatchMessages` / `dispatchCountTokens` / `dispatchChat` — endpoint handlers.
- `describeAuth` — reports effective outbound credential per provider (mints dev token if needed).
- `errorResponse` — renders any error as an Anthropic-style error body, logging
  4xx at `warn` and 5xx/unexpected at `error` (via `logging/logger.ts`).

The route table, its `Route`/`RouteContext` types, and the `exact()`/`prefix()`
matchers are documented in [`interfaces.md`](interfaces.md#http-api-inbound).

---

## Core

### `config.ts`
Full configuration lifecycle: load JSONC (comments stripped), interpolate
`${ENV}` references (a bare `${VAR}` that is unset/empty resolves EMPTY and
records a load warning — the provider/region degrades to inactive, never a
boot crash; `${ENV:-default}` supplies a bash-like default — empty allowed,
meaning "configured but inactive until the env var is set"), validate shape
(structural errors fail fast), and serialize back to disk with secrets restored
to `${ENV}` form. Also computes region/host derivations, normalizes credential
pools, validates `virtualModels`/`experiments`/`contextWindows`, and surfaces
load warnings. `providers.bedrock` is optional (absent/empty credential =
Bedrock disabled).

Key exports: `loadConfig`, `saveConfig`, `serializeConfig`, `validateConfig`,
`interpolateEnv`, `hostForRegion`, `awsRegionForPrefix`, `awsRegionForKey`,
`externalProviderOrigin`, `DEFAULT_BEDROCK_HOSTS`. Types: `ProxyConfig`, `ZaiWireConfig`,
`BedrockProviderConfig`, `ExternalProviderConfig`, `RegionKey`,
`ProfilePreference`, `LoggingConfig`.

### `errors.ts`
Error taxonomy. `ProxyError` base carries `status` + `type`, accepts an
`options.cause` (threaded into `Error.cause` so a rethrow preserves the
root-cause chain), and renders an Anthropic-style error body via
`toAnthropicBody()`. Subclasses map to HTTP statuses (see
[`interfaces.md`](interfaces.md#error-taxonomy)): `UnauthorizedError`,
`BadModelIdError`, `BadRequestError`, `PayloadTooLargeError`,
`ModelNotFoundError`, `UnsupportedProviderError` (unknown provider, distinct
from `ModelNotFoundError`), `ProviderDisabledError`, `ProviderCooldownError`
(429 + `Retry-After`), `UpstreamError` (upstream status relayed unchanged, or
502), `UpstreamTimeoutError` (504), `UpstreamUnreachableError` (502),
`UpstreamRedirectError` (502, never followed), `ConfigError`.
`PayloadTooLargeError` (413) covers inbound caps, per-key
`contextWindowTokens`, candidate windows, the exact near-limit count, and a
final context-too-long error. `UpstreamError` carries
`upstreamBody` (raw
upstream body, preserved unmodified for relay) and `context` (route/model
identifiers for logs only, never rendered to the client). `assertNever(value,
context?)` is an exhaustiveness guard for discriminated-union switches — a
compile error if a case is unhandled, a throw at runtime for an unexpected
on-the-wire value.

### `effort.ts`
The reasoning-effort vocabulary and single preprocessor for external providers
(`applyReasoningControls`; design §1.4, R4–R8). Exports the shared ladder
`minimal|low|medium|high|xhigh|max`, the provider capability shape
`ProviderReasoningConfig` (`wire`: `none` | `output_config` |
`anthropic_reasoning_effort` | `openai_reasoning_effort`, complete canonical→
wire `effortMap`, optional `defaultEffort`, `thinkingDisabled` policy),
`resolveProviderReasoning` (explicit `reasoning` block wins; legacy
`passthroughOutputConfig`/`mapThinkingDisabledToLow`/
`defaultOutputConfigEffort`/`zaiWire` map onto it; absent = `wire: "none"`),
and `applyReasoningControls`. The preprocessor runs ONCE at the top of each
path handler (P/C/M) before translation: validates the ladder (400 on invalid
values, unsupported explicit controls, or rejected `thinking: {type:
"disabled"}`), applies precedence client `output_config.effort` >
`ccpp_reasoning_effort` > thinking-disabled `to-low` rewrite > inbound-key
`defaultEffort` > provider default, and rewrites the body per wire
(`output_config.effort`, top-level `reasoning_effort`, or the
`wireEffort`/`thinking` handoff for Path M's OpenAI `reasoning_effort`).
Bedrock (`capability === undefined`) keeps native field behavior and rejects
only `ccpp_reasoning_effort`; `count_tokens` rejects it too.

### `router.ts`
Maps a parsed `CanonicalId` to a fully resolved `RouteTarget` (provider,
backend, `translationPath`, origin, request/stream/count paths, resolved
`invocationId`, external credential pool, context-window guard, capability
flags incl. `reasoning` and `credentialScope`). Uses the live catalog and config
host/region derivation. Expands virtual tiers
(`routeCandidates`/`virtualTierStatuses`) for the failover engine.

### `failover.ts`
Pre-stream failover engine (`executeWithFailover`, `buildAttempts`) plus the
cross-request `CredentialCooldownStore`: 429 cooldowns with jitter/quota-reset
stamps (clamped to 1h), quota marks, `accountScoped` pool benching,
`ProviderCooldownError` (429 + `Retry-After` when all keys are cooled),
`isContextTooLong` / z.ai conversion-bug classification, experiment-arm and
sticky-affinity ordering, and best-effort persistence of cooldowns to
`<logging.dir>/cooldown-state.json`.

### `session-affinity.ts`
`SessionAffinityStore` — bounded in-memory LRU+TTL map of
`(sessionId, tier) → servedModel` used to keep a session's prompt-cache prefix
warm. Also exports `experimentArmBucket` / `selectExperimentArm`: keyed
HMAC-SHA256 (salt from `CCPP_EXPERIMENT_ARM_SALT`, else a per-process random
salt) bucket selection over per-tier candidate weights — plus
`selectOptimizerArm`, the token-optimizer A/B arm reusing the same bucket
under the `token-optimizer` scope.

---

## Model

### `model/canonical-id.ts`
`parseCanonicalId` (splits on first three dots only), `formatCanonicalId`, and
`isAnthropic` (case-insensitive match on `claude`/`anthropic` in the native id).

### `model/catalog.ts`
Runtime discovery and the in-memory catalog.
- `DiscoveryClient` — DI seam; `createHttpDiscoveryClient` is the live impl
  (foundation-models, inference-profiles, Mantle `/v1/models`).
- `discoverExternalCatalog` — fetches each external provider's `modelsUrl`.
- `buildRegionCatalog` — maps raw discovery data to `DiscoveredModel[]`,
  associating inference profiles with base model ids.
- `Catalog` — immutable snapshot with keyed lookup.
- `CatalogManager` — holds the current catalog, schedules periodic refresh.
- `resolveInvocationId` — picks a `global.*`/regional profile id or the bare id
  per `profilePreference`.

---

## Translation paths

### `paths/relay.ts` (shared upstream/relay helpers)
Consolidates the upstream-handling patterns that were previously duplicated
across the three path handlers (P/C/M). Exports:
- `parseJsonObject(raw, label?)` — parse a JSON string at a trust boundary,
  rejecting non-objects with a `BadRequestError` (400) instead of a downstream
  corruption.
- `parseUpstreamJson<T>(upstream, route)` — read an OK upstream response's JSON
  as a validated object, throwing `UpstreamError` (502) on a non-JSON /
  non-object payload. Call only after `assertUpstreamOk`.
- `assertUpstreamOk(upstream, route, { requireBody? })` — assert the upstream is
  OK (and, for streaming, has a body); on failure reads the body best-effort and
  throws `UpstreamError` carrying route/model context.
- `relayHeadersFrom(upstream, names)` — build a relay header map copying only
  the named headers present on the upstream response.
- `PASSTHROUGH_RELAY_HEADERS` — the header names relayed verbatim from a
  passthrough upstream (`content-type`, `cache-control`).
- `irToAnthropicResponse(ir, model)` — serialize a provider-neutral IR response
  into an Anthropic Messages JSON body. **Both `converse.ts` and `mantle.ts`
  now import this from here** (the previously-duplicated local copies were
  removed); prompt-cache usage counters are emitted only when the IR carries
  them.
- `readBodyWithLimit(req)` — bounded inbound body reader (inbound caps), and
  bounded upstream error-body reads.

### `paths/passthrough.ts` (Path P)
`handlePassthroughMessages` / `handlePassthroughCountTokens`. Rewrites only the
`model` field, forwards Anthropic protocol headers, relays JSON/SSE and upstream
errors byte-for-byte (via `assertUpstreamOk` + `relayHeadersFrom` /
`PASSTHROUGH_RELAY_HEADERS`). No IR. Effort controls are preprocessed ONCE by
`applyReasoningControls` (`effort.ts`) from the route's resolved `reasoning`
capability (no per-path capability flags); the path then applies only
`externalAnthropic` MCP-block normalization and `sanitizeUnsupportedServerTools`
(streaming passthrough uses `keepAliveTee` for event-boundary-safe ping
injection). Message-path `postJson` sets
`retryTransientStatus: false`/`retryRateLimit: false` (no body replay; failover
engine owns advancement).

### `paths/normalize.ts`, `paths/mcp-blocks.ts`, `paths/context-optimizer.ts`
- `normalize.ts` — IR-path request normalizer (Paths C/M): system-message
  hoisting only before the first user turn (later `role: "system"` demoted to
  user), tool_use/tool_result pairing validation and orphan pruning, tool-schema
  keyword normalization for strict providers.
- `mcp-blocks.ts` — rewrites Anthropic MCP-connector blocks (`mcp_tool_use` /
  `mcp_tool_result`) into plain tool_use/tool_result for downstream targets,
  preserving `cache_control` and pairing ids.
- `context-optimizer.ts` — opt-in `tokenOptimization` threshold pruning
  (strip old assistant thinking, clip oversized old tool results with a
  deterministic placeholder; idempotent; message path only).

### `paths/converse.ts` (Path C)
`handleConverseMessages`. Translates Anthropic ⇄ Bedrock Converse via the IR:
`anthropicToConverseRequest`, `converseResponseToIr`, plus block/tool-choice
mappers and `mapConverseStopReason` (also used by the streaming bridge). Uses
`assertUpstreamOk` / `parseUpstreamJson` and the shared `irToAnthropicResponse`
(imported from `relay.ts`). Streams via `converseStreamToAnthropicSse`.

### `paths/mantle.ts` (Path M)
`handleMantleMessages`. Translates Anthropic ⇄ OpenAI Chat Completions via the
IR: `anthropicToOpenAIRequest`, `openAIResponseToIr`, plus `mapOpenAIFinishReason`
(also used by the streaming bridge). Uses `assertUpstreamOk` / `parseUpstreamJson`
and the shared `irToAnthropicResponse` (imported from `relay.ts`, with the
OpenAI-inclusive input-token form normalized to Anthropic semantics). Ignores
Mantle's `obfuscation` padding field. Providers with a `zaiWire` config block
(z.ai over the OpenAI wire) additionally get: assistant thinking replay as
`reasoning_content` + Preserved Thinking activation, the `wireEffort` from
`applyReasoningControls` mapped to z.ai `reasoning_effort` (model-gated;
deduped warn when an explicit client effort is dropped), sanitized
`request_id` forwarding (echoed as `x-ccpp-upstream-request-id`), a required
`max_tokens`, and typed classification of z.ai error finish_reasons (stream +
JSON).

---

## Streaming

### `stream/anthropic-sse.ts`
`AnthropicSseEmitter` — builds a `ReadableStream<Uint8Array>` emitting the
Anthropic Messages streaming grammar (`message_start`, `content_block_*`,
`message_delta`, `message_stop`, `ping`). Injects **synthetic ping** events
during silent gaps (default 5 s) so Claude Code does not abort long "thinking"
pauses. `formatSseEvent` handles framing.

### `stream/converse-events.ts`
`EventStreamDecoder` incrementally decodes Bedrock's binary
`vnd.amazon.eventstream` frames; `converseStreamToAnthropicSse` maps Converse
events to Anthropic SSE (feeding the emitter).

### `stream/openai-sse.ts`
`SseLineParser` buffers partial `data:` lines; `openAiStreamToAnthropicSse`
synthesizes Anthropic block boundaries (OpenAI has none) and re-emits streamed
tool-call argument fragments as ordered `input_json_delta` events; buffered
tool-call ids/names are paired and reasoning deltas become thinking blocks.

### `stream/keepalive-tee.ts`
`keepAliveTee` wraps a passthrough SSE body: relays bytes unchanged and injects
an `event: ping` only at a complete SSE event boundary during an idle gap
(never mid-event), with pull-driven backpressure.

---

## Auth

### `auth/inbound.ts`
`authenticateInbound` validates the presented credential (Bearer or `x-api-key`)
against configured keys using **constant-time** comparison. `HeaderReader` is a
structural type decoupling from concrete `Headers` implementations.

### `auth/bedrock-token.ts`
`generateShortLivedBedrockToken` replicates AWS's official token-generator
algorithm: SigV4-presign a `CallWithBearerToken` request via `aws4fetch`,
base64-encode, prefix `bedrock-api-key-`. `resolveBedrockCredential` passes
through a configured long-term key.

### `auth/token-provider.ts`
`createBedrockTokenProvider` returns a `RegionTokenProvider`: a region-agnostic
constant for a long-term key, or a per-region minting function in dev mode
(when the credential is the `dev`/empty sentinel and AWS env creds are present).
Dev mode keeps a **per-region token cache with in-flight de-duplication**: minted
tokens are region-scoped and short-lived, so the provider caches by region,
reuses an in-flight mint for concurrent callers of the same region, and re-mints
a skew before expiry. A failed mint is never cached (the entry is dropped so the
next call retries).

---

## HTTP & UI

### `http/upstream.ts`
Outbound helpers: `buildAnthropicHeaders` / `buildConverseHeaders` /
`buildOpenAIHeaders` and `postJson`. Retry is opt-in via `retryTransientStatus`
(default `true`), `retryConnectionErrors` (defaults to `retryTransientStatus`),
and `retryRateLimit` (default `true`); backoff/`Retry-After` sleeps honor the
inbound `AbortSignal`, redirects are refused (never followed), and
time-to-headers is bounded separately from streaming-body idle. Message-path
callers disable status/rate-limit retries (and thus connection-error replay);
`count_tokens` keeps transient retries but disables in-place 429 retries.
Logs each retry via `logging/logger.ts`; non-transient responses are returned
for verbatim relay.

### UI pages
`registry-page.ts` (live registry HTML + snapshot JSON), `config-page.ts`
(config editor), `providers-page.ts` (provider discovery + per-key cooldown /
quota-reset view), `log-viewer-page.ts` (log browser + analytics tab),
`chat-page.ts` (built-in test chat), `shell.ts` (shared HTML shell/nav with
CSP and SRI-pinned Tailwind/Alpine CDN assets), `zip.ts` (dependency-free ZIP
builder for log exports).

---

## Logging

### `logging/logger.ts`
A small leveled, structured JSON logger. Reads the active level once from
the `LOG_LEVEL` env (`debug`|`info`|`warn`|`error`, default `info`) via
`parseLevel`, gates emission against that level in `emit`, and writes one JSON
object per line — `{"ts":"<ISO>","level","msg", ...fields}` — to stdout for
debug/info and stderr for warn/error, keeping field value types (undefined
fields are dropped). Inside `requestContext.run()` it merges the request's
`requestId` and caller key label (as `keyLabel`, from `requestContextLogFields`)
under any explicitly passed fields (explicit fields win). Exports the `logger`
object (`debug`/`info`/`warn`/`error`), `errorMessage(err)` (safe message
extraction that never throws on non-`Error` values), and `newRequestId()` (an
8-hex-char correlation id). Used by `server.ts` for request logging +
`errorResponse`, `http/upstream.ts` for retry logs, and
`logging/capture.ts`/`logging/log-store.ts` for best-effort diagnostics. Never
logs secrets — callers pass identifiers only (requestId, provider, model,
status, latencyMs) and enrichment contributes labels only.

### `logging/log-store.ts`
`LogStore` is the request-path seam for the turn log. Capture is MODULAR,
gated by `logging.enabled` plus three independent switches in `logging.capture`:
`systemPrompts` records the deduped instruction surface (system prompt + tool
schemas + injected envelopes) in the prompt library, `chatTurns` records
per-turn index rows and body files, and `upstreamErrors` (default OFF) persists
raw upstream error bodies under `<logging.dir>/upstream-errors/` for fixture
capture (see `logging/upstream-errors.ts`). All three capture modules are OFF
by default (R21 — explicit opt-in); the always-on `request_metadata` row is
recorded whenever `logging.enabled` is true regardless of these switches. A
turn body carries the whole conversation, so a session of N turns stores O(N^2)
bytes. The logging root and its subdirectories are created 0700 and every file
under the logging dir (turn bodies, `index.db` + sidecars, spool, upstream
errors, cooldown state) is created 0600; writer startup and the retention sweep
best-effort tighten existing entries (skipping symlinks).
`recordTurn`/`recordPromptSurface` are enqueue-only: a writer (`WorkerWriter`
on a worker thread, or `InlineWriter` fallback) owns every blocking step (JSON
serialization + encoding of the record, body compression, atomic file write,
batched `index.db` commit), so storage never sits on the inference path — the
request thread only hands over a structured clone of the record and accounts
the in-flight byte budget with a structural estimate. Bodies are zstd-compressed
at write when `logging.compression.enabled` (the default) and stored as plain
`.json` when it is off; readers branch on the stored extension, so both forms
coexist and flipping the switch never strands previously written bodies, and
`getTurnBody`/`exportSessionTurns` inflate with Bun's ASYNC zstd API under a
bounded concurrency cap (`BodyInflator`) so a large body never blocks the event
loop. All reads are served from the SQLite index; every method is a no-op when
logging is disabled, and writes are best-effort. Retention
(`logging.retentionDays`) prunes TURN BODIES only: the prompt library
(`prompt_versions`, `prompt_version_content`, `prompt_parts`) is never deleted
or aged out.
`stop()`/`close()` (idempotent) stops the store/writer so `isEnabled()` returns
false and `record*` calls become no-ops — called on hot-reload before the
replacement runtime swaps in, mirroring `CatalogManager.stop()`; in-flight
writes settle.

### `logging/capture.ts`
`captureTurn` builds a `TurnRecord` from a proxy `Response`. For streaming, it
tees the SSE stream — one branch relays to the client unchanged, the other
accumulates events to reconstruct content, stop reason, and usage. A detached
log-branch pump is bounded by client disconnect (abort) + an idle/wall-clock
timeout (`captureTimeoutMs`) so a dead client never lets capture run away.
Turn capture also records prompt surfaces and feeds metrics
(`logging/metrics.ts`).

### `logging/index-db.ts`, `logging/writer.ts`, `logging/writer-worker.ts`, `logging/log-types.ts`
- `log-types.ts` — shared record/job/config types (`TurnRecord`,
  `SystemPromptMeta`, `WriterConfig`, `WriterJob`, telemetry).
- `index-db.ts` — SQLite turn index (schema, `turn_telemetry`,
  `turn_optimizer`, `prompt_versions`, deferred spool replay, analytics
  aggregation + optimizer A/B readout, retention).
- `writer.ts` / `writer-worker.ts` — inline and worker-thread writers:
  atomic body writes, zstd compression, batched index commits, byte/queue
  budgets with shed, crash respawn backoff, retention timer.

### `logging/prompt-surface.ts`, `logging/metrics.ts`, `logging/request-context.ts`, `logging/serving-alert.ts`
- `prompt-surface.ts` — canonicalizes + hashes the deduped instruction surface
  (system prompt, tool schemas, injected envelopes).
- `metrics.ts` — in-memory Prometheus counters exposed at admin `GET
  /metrics`: `ccpp_requests_total{provider,model,status,key_label,tier}`,
  token families (incl. `ccpp_tokens_thinking_total`; `(key_label, tier)`
  admission capped at 100 pairs per family, overflow `other`), global
  `ccpp_ttfb_ms_sum`/`ccpp_ttfb_ms_count`, latency sum/count, failover
  attempts, `ccpp_cooldown_keys` gauge. Observed exactly once per request by
  the always-on response observer.
- `request-metadata.ts` — the always-on response observer (single tee):
  records the ONE `request_metadata` row per authenticated inference request
  (labels, requested/served ids, tier, status, requested/effective effort,
  token usage, estimated/exact input tokens, TTFB/latency, failover attempts,
  streamed — no prompt/body/header content) whenever `logging.enabled`,
  independent of `logging.capture.*`; also the single metrics owner. Read via
  admin `GET /api/logs/metadata` (`LogStore.listRequestMetadata` /
  `summarizeRequestMetadata`).
- `permissions.ts` — best-effort tightening of the log tree (dirs 0700,
  files 0600, symlinks skipped) at writer startup and retention sweep.
- `request-context.ts` — `AsyncLocalStorage` request context (`requestId`,
  requested/served model, key label) used for log correlation.
- `serving-alert.ts` — `servingChangePing` BEL + `SERVING ACCOUNT CHANGED`
  warn line when the serving `(provider, key-label)` changes.

---

## Control CLI (`src/cli/`)

A separate entrypoint (not part of the request path) that operates the proxy
cross-platform. Invoked as `bun run cli <cmd>` or via the `bootstrap.sh` /
`bootstrap.ps1` shims (which install Bun first). Runs in `--local` (bare Bun
process) or `--docker` (docker compose) mode; Docker is the default when present.

### `cli/index.ts`
Command dispatch and run-mode resolution. Commands: `setup`, `up`/`start`,
`down`/`stop`, `restart`, `status`, `logs`, `config-claude`, `ping [sound]`,
`doctor`, `help`. Flags: `--local` | `--docker` | `--rotate` |
`--base-url <url>` (setup/config-claude; `flag > CLAUDE_BASE_URL in .env >
http://127.0.0.1:<PORT>`). In local mode it manages a detached Bun process via
a pid file under `logs/`; in Docker mode it drives `docker compose`. The `ping`
watcher polls `/status.json` and plays a host-side sound when `servingAccount`
changes. Reads client model ids from `.env` (never hardcoded in `src/`);
rejects placeholder inbound keys and unsafe `BIND_IP` values.

### `cli/bootstrap.ts`
Idempotent config bootstrap: copies `.env` / `config.local.jsonc` from their
committed examples when missing, and ensures strong key files exist
(`PROXY_INBOUND_KEY_FILE` → `secrets/proxy_inbound_key`, `ADMIN_KEY_FILE` →
`secrets/admin_key`, 0600; never overwrites a real key unless `--rotate`;
legacy inline `PROXY_INBOUND_KEY` still works with a warning).

### `cli/claude.ts`
`buildClaudeEnv` (pure env-block builder, the testable seam) and
`writeClaudeSettings(input, settingsFile?)` merge the complete `ANTHROPIC_*`
family into `~/.claude/settings.json` (injectable settings path for tests;
backs up any existing file with collision-free timestamped names, atomic
owner-only write; validates a non-object settings file). Sets
`ANTHROPIC_API_KEY=""` so Claude Code does not bypass the proxy and removes
managed optional keys when cleared from `.env`.

### `cli/deps.ts`
OS-aware dependency detection/installation: `checkBun`, `checkDocker`,
`ensureClaudeCode` (official install script, else npm).

### `cli/bind-ip.ts`
`deriveBindIp` / `verifyBindIp` — derive a safe LAN IPv4 (RFC-1918, physical
interface, excluding VPN/virtual NICs) for LAN-only publishing.

### `cli/env.ts`
`.env` read/write helpers (`getEnvValue`, `setEnvValue`) with dotenv-compatible
parsing (quotes, `export`, inline comments), atomic owner-only writes,
auth-token generation, and the placeholder-detection used by bootstrap.

### `cli/util.ts`
Shared process/logging helpers (`runInherit`, `runCapture`, `spawnDetached`,
`commandExists`, colored `info`/`ok`/`warn`/`die`).

---

## Scripts (`scripts/`)

- `capture-fixtures.ts` — manual, credentialed capture of real upstream
  responses into `tests/fixtures/` (Bedrock P/C/M + reasoning, Meta passthrough
  via `CAPTURE_META_ONLY=1` — retained fixtures only; production Meta is
  blocked by `blockedModels` — z.ai error bodies via `CAPTURE_ZAI_ERRORS_ONLY=1`);
  deterministic model selection (sorted catalog + fixture-model preference).
- `coverage-gate.ts` — runs the hermetic suite with lcov and enforces 100%
  line/function coverage for every `src/` file, with exact line-scoped
  allowlist exceptions and a stale-mask self-check.
