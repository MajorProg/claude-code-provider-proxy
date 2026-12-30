# Data Models

The core data structures: the canonical model id, the intermediate
representation (IR), the discovery/catalog models, the routing target, config,
and logging records.

---

## Canonical model id

Format: `<provider>.<backend>.<profilePrefix>.<nativeModelId>`

```ts
type Backend = "converse" | "mantle" | "anthropic" | "openai";

interface CanonicalId {
  provider: string;       // "bedrock" or an external provider key (e.g. "deepseek")
  backend: Backend;       // translation-path selector
  profilePrefix: string;  // "global" | "us" | "eu" — region + profile family
  nativeModelId: string;  // provider's real id; MAY contain dots/colons
}
```

Parsing splits on **only the first three dots**; everything after is the native
id. Examples:

```
bedrock.converse.global.anthropic.claude-sonnet-5
bedrock.mantle.us.qwen.qwen3-coder-30b-a3b-v1:0
deepseek.anthropic.global.deepseek-chat
```

---

## Intermediate representation (IR)

Defined in `src/ir/types.ts`. Provider-neutral, mirrors Anthropic's shape.
Used by Paths C and M; Path P bypasses it. **Pure types, no logic.**

The IR models only what the translators actually consume. Request-level knobs
(model, system, max_tokens, tools, tool_choice, temperature, top_p, stop
sequences, stream) are read directly from the parsed Anthropic body by each
translator, so there is **no** `IRRequest` wrapper type; likewise there is **no**
standalone `IRTool` type — tool definitions are passed through from the parsed
body. The IR types below are the exhaustive set exported by `src/ir/types.ts`.

```mermaid
classDiagram
    class IRResponse {
        +"assistant" role
        +IRContentBlock[] content
        +IRStopReason stopReason
        +IRUsage usage
    }
    class IRMessage {
        +IRRole role
        +IRContentBlock[] content
    }
    class IRUsage {
        +number inputTokens
        +number outputTokens
        +number cacheReadInputTokens?
        +number cacheWriteInputTokens?
    }
    IRResponse --> IRUsage
    IRResponse --> IRContentBlock
    IRMessage --> IRContentBlock
```

### Content blocks (`IRContentBlock` union)

| Block | Fields | Purpose |
|---|---|---|
| `IRTextBlock` | `type:"text"`, `text` | Plain text. |
| `IRToolUseBlock` | `type:"tool_use"`, `id`, `name`, `input` | Model's request to invoke a tool. |
| `IRToolResultBlock` | `type:"tool_result"`, `toolUseId`, `content` (string), `isError?` | Result fed back to the model. |
| `IRImageBlock` | `type:"image"`, `mediaType`, `data` (base64) | Input image. |

### Enumerations

```ts
type IRRole = "user" | "assistant";
type IRStopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence";
type IRToolChoice =
  | { type: "auto" }
  | { type: "any" }
  | { type: "tool"; name: string }
  | { type: "none" };
```

The `IRStopReason` vocabulary is the canonical (Anthropic) one; the Converse and
OpenAI translators map their provider vocabularies onto it
(`mapConverseStopReason`, `mapOpenAIFinishReason`).

---

## Discovery & catalog models

Defined in `src/model/catalog.ts`.

```ts
interface DiscoveredModel {
  provider: string;                     // "bedrock" or external key
  awsRegion: string;                    // "" for external
  regionKey: RegionKey | "global";      // "global" for single-endpoint externals
  backend: Backend;
  nativeModelId: string;
  isAnthropic: boolean;
  supportsOnDemand: boolean;            // Converse: bare invocation allowed
  profiles: readonly string[];          // Converse: matching inference-profile ids
  streaming: boolean;
}
```

- `Catalog` — immutable snapshot; keyed by `regionKey|backend|nativeModelId`.
- `CatalogManager` — holds the current `Catalog`, refreshes on a timer.

Raw discovery shapes consumed (subsets): `FoundationModelSummary`
(`modelId`, `inferenceTypesSupported`, `responseStreamingSupported`,
`modelLifecycle.status`), `InferenceProfileSummary`
(`inferenceProfileId`, `status`, `models[].modelArn`), `MantleModel`
(`id`, `status`). External `/models` responses are read as `{ data: [{ id }] }`,
with a leading `models/` prefix stripped.

---

## Routing target

`RouteTarget` (`src/router.ts`) — the fully resolved destination for one
request. See [`interfaces.md`](interfaces.md#routetarget-routerts) for fields.

---

## Configuration model

Defined in `src/config.ts`. `${ENV}` references are interpolated at load and
restored on save.

```mermaid
classDiagram
    class ProxyConfig {
        +server
        +inboundAuth.keys
        +RegionKey primaryRegion
        +ProfilePreference profilePreference
        +number refreshIntervalMinutes
        +boolean claudeFallbackToMantle
        +RegionConfig[] regions
        +providers
        +LoggingConfig logging
        +ChatPageConfig chatPage
        +LimitsConfig limits
        +TokenOptimizationConfig tokenOptimization?
        +Record~tier,string[]~ virtualModels?
        +Record~tier,Record~candidate,number~~ experiments?
        +boolean stickySessions
        +number maxFailoverAttempts
        +boolean servingChangePing
        +AdminConfig? admin
        +string[]? blockedModels
        +string[] loadWarnings
    }
    class BedrockProviderConfig {
        +"bedrock" type
        +string credential
        +hosts~converse,mantle,control~
    }
    class ExternalProviderConfig {
        +"anthropic"|"openai" type
        +string credential?
        +CredentialPoolEntry[] credentials?
        +"x-api-key"|"bearer" auth
        +string baseUrl?
        +string hostTemplate?
        +string basePath?
        +string workspaceId?
        +string region?
        +boolean countTokens
        +string modelsUrl
        +string? accountScoped? / legacy passthroughOutputConfig? / mapThinkingDisabledToLow? / defaultOutputConfigEffort? (mapped onto `reasoning`)
        +ProviderReasoningConfig? reasoning?
        +string? cloneOf?
        +string? name?
        +ContextWindowRule[]? contextWindows?
        +ZaiWireConfig? zaiWire?
    }
    ProxyConfig --> BedrockProviderConfig
    ProxyConfig --> ExternalProviderConfig : external[key]
```

- `RegionKey = "us" | "eu"`; `ProfilePreference = "global" | "regional" | "auto"`.
- `providers.bedrock` is **optional**: absent / empty-or-placeholder credential /
  `dev` without AWS env creds disables Bedrock (external providers only).
  Providers with an empty env-ref credential are skipped with an
  `inactiveReason`; a bare unset `${VAR}` records a `loadWarning`.
  `providers.external` is a keyed map of `ExternalProviderConfig`; a flat
  `credential` normalizes to a one-entry `credentials` pool.
- `claudeFallbackToMantle` (default `false`) is an opt-in **route-time** fallback
  for a Claude model with no resolvable Converse route (absent from the converse
  catalog, or no inference profile and no on-demand support): when on, it is
  routed over Mantle's native Anthropic passthrough (Path P) instead of a `404`.
  It is not a retry after a runtime rejection.
- `virtualModels` maps tier names to ordered canonical-id candidates;
  `experiments` maps tier → candidate → positive integer weight (keyed-HMAC arm
  selection); `stickySessions` (default true) pins a session to its last served
  candidate; `maxFailoverAttempts` (default 8, 1..16) caps attempt plans.
- `admin` (optional) defines the admin listener: `{port, host?, tls?,
  keys}` with its own key pool (`{label, key|keyFile}`; no ephemeral admin
  key). `server.tls` / `admin.tls` are `{certFile, keyFile}` (key file
  owner-only 0400/0600, read at boot; admin inherits `server.tls`).
  `blockedModels` is a top-level canonical-id glob list (`*`/`?`): blocked
  models never route and are filtered from discovery, `/v1/models` and
  `/v1/tiers`.
- Legacy provider flags `passthroughOutputConfig` / `mapThinkingDisabledToLow`
  / `defaultOutputConfigEffort` / `zaiWire` are still accepted and mapped onto
  the resolved `reasoning` capability by `resolveProviderReasoning`; new
  configs should use the explicit `reasoning` block (`{wire, effortMap?,
  defaultEffort?, thinkingDisabled?}` — `wire: "none"` rejects explicit effort
  controls with 400). They are config/input fields, never `RouteTarget`
  fields: `RouteTarget` carries the resolved `reasoning` config only.
- `logging` is off by default in code and in the shipped example; when enabled,
  the always-on `request_metadata` row is recorded regardless of `capture`, and
  `logging.capture` independently gates `systemPrompts` (default off),
  `chatTurns` (default off) and `upstreamErrors` (default off — persists raw
  upstream error bodies under `<logging.dir>/upstream-errors/` for fixture
  capture), plus compression/retention/byte budgets/timeout. Log directories
  are 0700 and files 0600.
- `tokenOptimization` (optional, default off) controls threshold-triggered
  context pruning; `limits` caps inbound message/content/tool counts.
- `externalProviderOrigin(p)` computes the effective origin from `hostTemplate`
  (with `{workspaceId}`/`{region}` substitution) when present, else `baseUrl`.

---

## Logging records

Defined in `src/logging/log-types.ts` (re-exported via `log-store.ts`). Only
written when logging is enabled.

```ts
interface TurnRecord {
  sessionId: string;
  canonicalModel: string;
  invocationModel: string;
  modelServed?: string;        // real served canonical id (per-provider reporting)
  backend: string;
  translationPath: string;
  streamed: boolean;
  systemHash: string | null;   // sha256 of system prompt, deduplicated
  messages: unknown;           // client-sent Anthropic messages
  responseContent: unknown;    // assistant content blocks
  stopReason: string | null;
  usage: TurnUsage;            // { inputTokens, outputTokens }
  requestedAt: string;
  respondedAt: string;
  servingKeyLabel?: string;    // key LABEL only, never the value
  // body state / bodyFile / toolCalls / telemetry / ... (see log-types.ts)
}

interface SystemPromptMeta {
  hash: string; preview: string; firstSeen: string; lastSeen: string; count: number;
}
```

**Request metadata (always-on).** The `request_metadata` SQLite table (new
table via `CREATE TABLE IF NOT EXISTS` — no column migration; old `index.db`
files gain it on open, legacy turns simply have no row) holds one row per
authenticated inference request whenever `logging.enabled`, regardless of
`logging.capture.*`: caller/serving key **labels**, requested/served canonical
ids, provider/backend/translation path, tier, status/error class,
requested/effective effort, token usage (incl. cache-creation + thinking),
`estimated_input_tokens` (post-optimizer guard estimate) and near-limit
`exact_input_tokens`, `ttfb_ms`/latency, failover attempts, `streamed`. No
prompt, body, or header content. Read via admin `GET /api/logs/metadata`
(`LogStore.listRequestMetadata` / `summarizeRequestMetadata`; `{days, limit,
offset, rows, total, byKey}`).

System prompts are stored once per unique content hash under `<dir>/<systemDir>/`;
turn bodies are stored per session under `<dir>/<sessionDir>/<session-id>/` and
indexed in `<dir>/index.db` (SQLite; `turn_telemetry` stores extended token /
effort / thinking metrics; `turn_optimizer` stores the per-turn token-optimizer
arm/triggered/byte/block summary; prompt-version tables hold the deduped prompt
library). `TurnUsage` is the two-field token accounting
(`inputTokens`/`outputTokens`) embedded in each `TurnRecord`; `SystemPromptMeta`
is the metadata returned by the log-viewer list API, while the on-disk
system-prompt file additionally carries the full `system` content.

---

## Captured-fixture data model

`tests/fixtures/*` are **real upstream responses** captured once from live
provider endpoints (by `scripts/capture-fixtures.ts`, or by minimal live probes
for error bodies), not hand-authored or fabricated payloads. They are the
pre-translation bodies exactly as the upstream returned them, replayed through a
`globalThis.fetch` mock so the real translation/streaming/relay code runs
against authentic provider data with no network and no cost. Three on-disk
encodings model the three upstream wire forms:

| Extension | Wire form | Example fixtures |
|---|---|---|
| `.json` | Non-streaming JSON body / error body | `converse-text.json`, `converse-tool.json`, `openai-text.json`, `openai-tool.json`, `openai-reasoning-text.json`, `anthropic-text.json`, `anthropic-count.json`, `meta-messages.json`, `meta-error-effort-400.json`, `meta-error-thinking-disabled-400.json` (retained captures; production Meta is blocked by `blockedModels`), `zai-error-401.json`, `zai-error-400-unknown-model.json`, `zai-error-400-bad-body.json` |
| `.sse` | Text SSE stream (`data:` lines) | `openai-stream.sse`, `openai-reasoning-stream.sse`, `anthropic-stream.sse` |
| `.b64` | Base64-encoded binary `vnd.amazon.eventstream` | `converse-stream.b64` |

Fixtures are model output / provider error bodies only (no secrets) and are safe
to commit. `openai-*` fixtures come from the deterministic Bedrock Mantle
reasoning model (`moonshotai.kimi-k2-thinking`, overridable via
`CAPTURE_MANTLE_MODEL`/`CAPTURE_REASONING_MODEL`); Meta fixtures are captured
with `CAPTURE_META_ONLY=1`; z.ai error bodies with `CAPTURE_ZAI_ERRORS_ONLY=1`.
z.ai quota/Fair-Usage/conversion-bug/context-length codes (1310/1313/1210/1261)
cannot be triggered on demand without exhausting quota or a >context request, so
failover classifier tests use their documented wording (marked inline) rather
than invented payloads. Re-capture fixtures when a provider's upstream contract
changes. See [`workflows.md`](workflows.md#12-testing-lanes) for the two test
lanes and the capture step.
