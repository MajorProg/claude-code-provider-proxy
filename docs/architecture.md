# Architecture

This document describes the system architecture, the request lifecycle, the
three translation paths, and the core design patterns.

---

## System context

```mermaid
graph LR
    CC["Claude Code<br/>(Anthropic Messages client)"]
    subgraph PROXY["claude-code-provider-proxy"]
        direction TB
        RT["Route table<br/>(createFetchHandler)"]
        LOG["Structured logger"]
        RELAY["Relay / trust-boundary layer"]
        RT --> RELAY
        RT -.-> LOG
    end
    BR["bedrock-runtime<br/>(Converse + /anthropic)"]
    BM["bedrock-mantle<br/>(OpenAI + /anthropic)"]
    EXT["External providers<br/>(DeepSeek + effort clones, z.ai, Gemini,<br/>Alibaba, EUrouter, Mistral, Moonshot)<br/>Meta/Ember: blocked by policy"]

    CC -- "POST /v1/messages<br/>Authorization: Bearer &lt;proxy key&gt;" --> RT
    RELAY -- "real Bedrock API key" --> BR
    RELAY -- "real Bedrock API key" --> BM
    RELAY -- "provider API key" --> EXT
```

Claude Code is configured with `ANTHROPIC_BASE_URL` pointing at the proxy and
`ANTHROPIC_AUTH_TOKEN` set to an **inference key**. The proxy serves **two
listeners** (`startListeners` in `server.ts`): the inference listener
(8787, `server.tls` when configured without `tlsPort`) and the admin listener
(8788, only when an `admin` block is configured). In dual-listener mode
(`server.tls` + `server.tlsPort`, production 8789) a third socket serves the
SAME inference handler over HTTPS on `tlsPort` while 8787 stays plain HTTP
(explicit Owner choice for unchanged home settings; startup warning). Each listener has its own handler
(`createFetchHandler(getRuntime, reloadRuntime, surface)`) and declarative
route table (`INFERENCE_ROUTES` / `ADMIN_ROUTES`), which match the method +
path to a `Route`, apply that route's auth/CSRF gates, and dispatch to a
handler. Inference handlers authenticate the inbound request against the
inference key pool, resolve the canonical model id to an upstream
target, translate the payload if needed via the shared **relay/trust-boundary
layer** (`src/paths/relay.ts`), and stream an Anthropic-shaped response back.
The **structured logger** (`src/logging/logger.ts`) records a correlation id,
route name, status, and latency for each request — identifiers only, never
secrets.

---

## Request lifecycle

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant FH as createFetchHandler (route table)
    participant AU as auth/inbound.ts
    participant RL as paths/relay.ts
    participant RT as router.ts
    participant CAT as model/catalog.ts
    participant TP as auth/token-provider.ts
    participant PH as paths/* handler
    participant UP as upstream provider
    participant LG as logging/logger.ts

    CC->>FH: POST /v1/messages (Anthropic body)
    FH->>LG: newRequestId(); debug "request received"
    FH->>FH: match Route (method + path); apply requiresAuth / requiresCsrf
    FH->>AU: authenticateInbound(headers, keys)  %% inference self-authenticates
    AU-->>FH: ok (else 401)
    FH->>RL: parseJsonObject(await req.text())  %% parse body ONCE
    RL-->>FH: validated JSON object (else 400)
    FH->>RT: route(config, catalog, canonicalId)
    RT->>CAT: catalog.get(regionKey, backend, nativeId)
    RT->>CAT: resolveInvocationId(model, preference)
    RT-->>FH: RouteTarget (origin, path, invocationId, translationPath)
    FH->>TP: tokenProvider(awsRegion)  %% or external static key
    TP-->>FH: bearer credential (per-region cached for dev tokens)
    FH->>PH: handle{Passthrough|Converse|Mantle}Messages(parsed, ...)
    PH->>UP: POST (translated or verbatim body)
    UP-->>PH: JSON or SSE stream
    PH->>RL: assertUpstreamOk / parseUpstreamJson / irToAnthropicResponse
    RL-->>PH: Anthropic-shaped body or typed UpstreamError
    PH-->>FH: Anthropic-shaped Response
    FH-->>CC: relay (optionally tee'd to LogStore)
    FH->>LG: info "request completed" {route, status, latencyMs}
```

Notes on the current lifecycle:

- **Parse the body once.** Dispatchers read `req.text()` and hand the raw text
  to `parseJsonObject` (from `relay.ts`) a single time, then thread the parsed
  object through routing, inference, and capture — no re-parse per stage. A
  non-object body fails fast with `400` rather than a downstream cast.
- **Per-region Bedrock token cache.** In dev mode, `token-provider.ts` mints a
  short-lived, region-scoped SigV4 token and **caches it per region**, de-duping
  concurrent mints via the stored in-flight promise and re-minting a skew before
  expiry. A long-term production key is region-agnostic and returned directly.
- **Correlation + timing.** Each request gets a short `requestId`
  (`newRequestId()`); the handler logs completion with the matched route name,
  status, and `latencyMs` (at `info` for `/v1/*` and `/api/*`, `debug`
  otherwise).

---

## The route table

`createFetchHandler(getRuntime, reloadRuntime, surface)` builds one handler
per listener surface around the declarative `INFERENCE_ROUTES` /
`ADMIN_ROUTES: Route[]` tables instead of a monolithic `if/else`. Each `Route`
carries `{method, name, match, requiresAuth, requiresCsrf?, handler}`;
`requiresAuth` gates against the **surface's own key pool**.

```mermaid
flowchart TD
    REQ["Incoming Request"] --> MATCH{"first Route where<br/>method + match(pathname)"}
    MATCH -->|none| NF["404 not_found_error"]
    MATCH -->|matched| AUTH{"route.requiresAuth?"}
    AUTH -->|yes| MGMT["surface gate: authenticateInbound (inference)<br/>or authenticateManagement→authenticateAdmin (admin)"]
    AUTH -->|no| CSRF
    MGMT --> CSRF{"route.requiresCsrf?"}
    CSRF -->|yes| ASSERT["assertCsrf<br/>(x-ccpp-csrf + same-origin Origin)"]
    CSRF -->|no| RUN
    ASSERT --> RUN["handler(RouteContext)"]
    RUN --> LOG["logger: request completed<br/>{route, status, latencyMs}"]
```

- **Matchers.** `exact(...paths)` matches one of several equivalent literal
  paths; `prefix(base)` matches a base and captures the remaining `/`-split,
  non-empty, `decodeURIComponent`'d segments (used for the log system-hash /
  session routes). Order matters only for overlapping prefixes — the specific
  `exact` routes precede their `prefix` siblings.
- **Auth policy.** Two surfaces, two key pools, never interchangeable: the
  inference listener gates with `authenticateInbound` (`config.inboundAuth.keys`;
  `/v1/messages` and `count_tokens` self-authenticate in their dispatchers,
  `/v1/models` + `/v1/tiers` via the route table) and serves only those routes
  plus public `HEAD|GET /api/hello` — everything else 404s. The admin listener
  gates the management/observability API (`/status.json`, `/api/config*`,
  `/api/logs/*` incl. `/api/logs/metadata`, `/api/chat`,
  `/api/providers/status`, `/metrics`) with `authenticateAdmin`
  (`config.admin.keys` only, via `authenticateManagement`); the HTML
  **shells** (`/config`, `/providers`, `/logs`, `/chat`) are admin-listener-only
  static markup carrying no secret — the browser attaches the admin key from
  session storage on each fetch. `/status.json` and `/v1/models` are never
  public on any listener; without an `admin` block no admin listener starts
  and management routes 404 everywhere.
- **CSRF.** State-changing management POSTs (`POST /api/config`, `POST
  /api/chat`) additionally set `requiresCsrf: true`; `assertCsrf` requires the
  custom `x-ccpp-csrf` header (which a cross-origin simple request cannot set
  without a preflight the server never approves) and rejects a mismatched
  `Origin` when present.
- **Testability.** Because the handler is extracted from `main()`, a test can
  build a `Runtime` with a stub catalog and drive plain `Request`s through
  `createFetchHandler` — no `Bun.serve`, no live discovery.

---

## The three translation paths

The router (`route()` in `src/router.ts`) resolves each request to exactly one
`translationPath`. Selection is deterministic and driven by the canonical id
and, for external providers, the config `type` discriminator.

```mermaid
flowchart TD
    START["Canonical id parsed"] --> ISEXT{"provider != bedrock?"}
    ISEXT -->|yes| ETYPE{"config type"}
    ETYPE -->|anthropic| PP["Path P: passthrough<br/>/v1/messages"]
    ETYPE -->|openai| PM["Path M: mantle<br/>/chat/completions"]
    ISEXT -->|no bedrock| BE{"backend"}
    BE -->|converse| PC["Path C: converse<br/>/model/{id}/converse"]
    BE -->|mantle| ISCL{"isAnthropic(nativeId)?"}
    ISCL -->|yes Claude| PP2["Path P: passthrough<br/>/anthropic/v1/messages"]
    ISCL -->|no| PM2["Path M: mantle<br/>/v1/chat/completions"]
```

| Path | Name | When | Translation | Streaming bridge |
|---|---|---|---|---|
| **P** | `passthrough` | Claude on Bedrock Mantle's native Anthropic route; external `type: anthropic` providers | None — rewrites only the `model` field, relays body & SSE byte-for-byte | Upstream SSE relayed unchanged |
| **C** | `converse` | Any `bedrock.converse.*` model (Claude and non-Claude) | Anthropic ⇄ Bedrock Converse (via IR) | `converse-events.ts` decodes binary eventstream → Anthropic SSE |
| **M** | `mantle` | Non-Claude on Bedrock Mantle; external `type: openai` providers | Anthropic ⇄ OpenAI Chat Completions (via IR) | `openai-sse.ts` parses OpenAI SSE → Anthropic SSE |

Key routing rules (from `router.ts`):
- The **converse backend uses the Converse API** for every model, Claude and
  non-Claude alike. The single opt-in exception is `claudeFallbackToMantle`
  (default **off**): a **route-time** fallback, not a retry after a runtime
  rejection — when a Claude model cannot be resolved on Converse *at all*
  (absent from the converse catalog, or with neither an inference profile nor
  on-demand support), it is routed over Mantle's native Anthropic passthrough
  (Path P) instead of returning `404`. Otherwise native Anthropic passthrough
  serves the Mantle backend and external `anthropic` providers.
- **Claude is rejected on Mantle's OpenAI route**, so Claude on Mantle uses the
  native `/anthropic/v1/messages` route (Path P).
- The **Converse route requires `Authorization: Bearer`** and rejects
  `x-api-key` (403); Mantle accepts bearer.

---

## The relay / trust-boundary layer

Paths C and M (and the passthrough count-tokens/message handlers) share
`src/paths/relay.ts`, which consolidates patterns that were duplicated across
the handlers. Treating every inbound/upstream JSON payload as untrusted is a
deliberate trust boundary — never a bare `JSON.parse(...) as T`.

```mermaid
graph LR
    subgraph RELAY["paths/relay.ts"]
        PJ["parseJsonObject<br/>(inbound body → validated object, else 400)"]
        AU["assertUpstreamOk<br/>(!ok → read body → UpstreamError)"]
        PU["parseUpstreamJson<br/>(OK JSON → validated object, else 502)"]
        RH["relayHeadersFrom + PASSTHROUGH_RELAY_HEADERS<br/>(copy content-type / cache-control)"]
        IRA["irToAnthropicResponse<br/>(shared IR → Anthropic serializer)"]
    end
    SV["server.ts dispatchers"] --> PJ
    PC["converse.ts"] --> AU
    PC --> PU
    PC --> IRA
    PM["mantle.ts"] --> AU
    PM --> PU
    PM --> IRA
    PP["passthrough.ts"] --> AU
    PP --> RH
```

- **`irToAnthropicResponse` is shared by BOTH `converse.ts` and `mantle.ts`** —
  they emit the identical Anthropic envelope and content-block mapping.
  Prompt-cache usage counters (`cache_read_input_tokens` /
  `cache_creation_input_tokens`) are emitted only when the IR carries them, so
  the mantle path (which never sets them) stays flat `{ input_tokens,
  output_tokens }`.
- **`parseUpstreamJson` / `assertUpstreamOk`** turn provider anomalies into
  typed `UpstreamError`s carrying route/model context for logs (surfaced in
  logs only, never in the client body).

---

## Intermediate representation (IR)

Paths C and M translate through a shared, provider-neutral IR
(`src/ir/types.ts`). Path P bypasses the IR entirely (pure passthrough). The IR
mirrors Anthropic's shape because Anthropic is the inbound/outbound wire format.

```mermaid
graph LR
    AR["Anthropic request"] -->|anthropicToConverseRequest / anthropicToOpenAIRequest| UPREQ["Converse / OpenAI request"]
    UPRES["Converse / OpenAI response"] -->|converseResponseToIr / openAIResponseToIr| IRRES["IRResponse"]
    IRRES -->|irToAnthropicResponse| ARES["Anthropic response"]
```

The request side maps per content block into the provider schema directly (there
is no `IRRequest` wrapper type); the response side normalizes into a shared
`IRResponse` and then `irToAnthropicResponse` (in `paths/relay.ts`) serializes it
back to an Anthropic message for both Path C and Path M.

See [`data_models.md`](data_models.md) for the full IR type definitions.

---

## Runtime model discovery

No model list is hardcoded. `CatalogManager.start()` performs initial discovery
(never fatal), then refreshes on a timer.

```mermaid
graph TB
    CM["CatalogManager"] --> DC["discoverCatalog()"]
    DC --> FM["listFoundationModels (Converse)"]
    DC --> IP["listInferenceProfiles (Converse)"]
    DC --> MM["listMantleModels (Mantle /v1/models)"]
    DC --> EXT["discoverExternalCatalog() — each provider modelsUrl"]
    FM --> BRC["buildRegionCatalog()"]
    IP --> BRC
    MM --> BRC
    BRC --> CAT["Catalog (immutable snapshot)"]
    EXT --> CAT
    CM -. "setInterval (unref'd), refreshIntervalMinutes" .-> DC
```

- Discovery is authenticated with the same Bedrock bearer token used for
  inference (control-plane accepts it), obtained through the per-region-cached
  token provider. When Bedrock is disabled (`bedrock-mode.ts`: absent block,
  empty/placeholder credential, or `dev` without AWS creds) the discovery
  client is `null` — zero Bedrock network calls.
- **No discovery failure is fatal.** Every region (including the primary) and
  every external provider gets a `SourceStatus` (`ok|error|skipped|disabled`)
  on the immutable `Catalog`, surfaced via `/status.json`,
  `/api/config/status`, `/providers`, and `/api/providers/status`. Requests
  for a disabled provider get a 404 `ProviderDisabledError` (unless its pool
  is merely in 429 cooldown, which answers 429 `ProviderCooldownError` +
  `Retry-After`).
- A refresh failure retains the previous catalog. The refresh timer is
  `unref()`'d so it never keeps the process alive on its own.

---

## Design patterns

| Pattern | Where | Why |
|---|---|---|
| **Declarative route tables** | `INFERENCE_ROUTES` / `ADMIN_ROUTES: Route[]` + `createFetchHandler(..., surface)` / `startListeners` in `server.ts` | The per-surface tables (not a mid-chain conditional) are the single source of truth for method, path, and per-route auth/CSRF gates, each against its own key pool; each handler is a small, testable function. |
| **Dependency-injection seams (structural types)** | `DiscoveryClient`, `RegionTokenProvider`, `HeaderReader`, `getRuntime`/`reloadRuntime` | Enables real (non-mock) test doubles and decouples from concrete `Headers`/DOM types; lets tests drive the handler without `Bun.serve`. |
| **Immutable snapshot + atomic swap** | `Catalog` / `CatalogManager`; single `Runtime` reference in `server.ts` | Reads never see a half-built catalog; config hot-reload swaps a whole `Runtime` atomically. |
| **Serialized critical section (mutex)** | `createSerializer()` gating `reloadRuntime` | Concurrent `POST /api/config` calls apply in order — no interleave, no lost reload, no leaked `CatalogManager` timer; a rejection does not poison the chain. |
| **Trust boundary / anti-corruption** | `relay.ts` (`parseJsonObject`, `parseUpstreamJson`, `assertUpstreamOk`) + IR translators | Every untrusted JSON payload is validated as an object before use; malformed inbound → 400, malformed upstream → 502. |
| **Strategy** | The three `paths/*` handlers behind `translationPath` | One dispatch point, three interchangeable translation strategies sharing `relay.ts`. |
| **Passthrough / relay** | `paths/passthrough.ts` + `relayHeadersFrom` | Preserves upstream bodies and SSE byte-for-byte (Claude Code retry logic matches upstream wording). |
| **Transparent tee** | `logging/capture.ts` + `stream/keepalive-tee.ts` | Observability without altering or blocking the client response; SSE pings only at event boundaries. |
| **Pre-stream failover / cooldown** | `failover.ts` + `session-affinity.ts` | Sticky-session candidate affinity, keyed-HMAC experiment arms, cross-request 429 cooldown/quota state, bounded attempt plan over tier candidates × credential pools. |
| **Leveled structured logging** | `logging/logger.ts` + `logging/request-context.ts` | One JSON object per line (`ts`, `level`, `msg`, typed fields) to stdout/stderr by level; request-scoped `requestId` + caller `keyLabel` enrichment; identifiers only, never secrets or bodies. |
| **Fail fast on structural config, degrade gracefully on missing info/runtime** | strict `validateConfig`/`loadConfig` vs non-fatal discovery | Structural config errors (wrong types, bad enums, non-https URLs) fail loudly; missing env refs degrade with a `loadWarning` (provider/region skipped), and any discovery failure degrades to that source's absence with a surfaced `SourceStatus` instead of crashing the proxy. |

---

## Hot-reload & configuration lifecycle

`POST /api/config` (admin key + CSRF gated) calls `reloadRuntime`, which runs inside
the `createSerializer()` mutex. It does not rebind listeners:
`listenerTopologyKey` detects listener changes on reload, saves + logs
`restart required for listener changes`, and the running listeners keep serving. Ordering matters: it validates the incoming
config, **builds a fresh `Runtime` first** (so a build failure never persists a
broken config), then persists it (restoring `${ENV}` references for secrets so
resolved secrets are never baked to disk), swaps the single runtime reference
atomically, and finally stops exactly the `CatalogManager` and `LogStore` it
replaced — all without a process restart.

---

## Security boundaries

- **Split auth** is independent of any provider credential. Validation is
  constant-time. Inference routes validate an inference key
  (`authenticateInbound`); management routes validate an admin key only
  (`authenticateManagement` → `authenticateAdmin`, `config.admin.keys`) via
  the route table's `requiresAuth` flag — an inference key never authorizes
  management and an admin key never authorizes inference.
- **CSRF on state-changing POSTs.** `POST /api/config` and `POST /api/chat`
  require the `x-ccpp-csrf` header and a same-origin `Origin` (`assertCsrf`), so
  an authenticated key sitting in a browser session cannot be driven
  cross-origin.
- **HTML hardening.** All served HTML pages carry a Content-Security-Policy plus
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The CSP
  locks `connect-src` to `'self'` (all API calls are same-origin) and
  `object-src`/`base-uri`/`frame-ancestors` to `'none'`; `form-action 'self'`.
  `'unsafe-inline'`/`'unsafe-eval'` remain for the inline page scripts and the
  Tailwind Play CDN (accepted residual; untrusted values pass through audited
  escaping). The Tailwind/Alpine CDN script tags are version-pinned with
  SHA-384 SRI + `crossorigin="anonymous"`.
- **Outbound credentials** are injected server-side. For the built-in chat page,
  the browser calls a server-side `/api/chat` endpoint — no credential is ever
  placed in the HTML.
- **LAN-only network exposure**: the container listens on `0.0.0.0` internally
  (all listeners), but Docker publishes the three ports (8787 plain inference,
  8789 HTTPS inference, 8788 admin) only on `${BIND_IP}` (LAN
  IPv4) and `127.0.0.1` — never `0.0.0.0` host-side — keeping the service off
  VPN/public interfaces at the network layer. Native TLS (`server.tls` /
  `admin.tls`, admin inherits `server.tls` when unset) terminates on the
  listeners themselves; a non-loopback admin bind requires TLS (without it the
  admin bind is downgraded to loopback with a warning — see `startListeners`).
  Hard rule R25 has one explicit Owner-accepted exception: dual mode's plain
  HTTP inference listener on 8787 (home settings unchanged; swarm must use
  HTTPS on 8789).
