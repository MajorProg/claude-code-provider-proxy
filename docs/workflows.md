# Workflows

Key runtime processes, end to end.

---

## 1. Startup & runtime construction

```mermaid
sequenceDiagram
    participant M as main()
    participant CFG as loadConfig
    participant BM as resolveBedrockMode
    participant DC as createHttpDiscoveryClient
    participant CM as CatalogManager.start

    M->>CFG: load JSONC + interpolate ${ENV}/${ENV:-default} + validate
    CFG-->>M: ProxyConfig
    M->>BR: buildRuntime(config)
    BR->>BM: usable credential? (empty/placeholder/dev-without-AWS => disabled)
    BR->>DC: discovery client (null when Bedrock disabled)
    BR->>CM: initial discovery (never fatal; per-source SourceStatus)
    CM-->>BR: CatalogManager (refresh scheduled, unref'd timer)
    BR-->>M: Runtime {config, tokenProvider|null, catalogManager, logStore}
    M->>M: startListeners(...) — inference HOST:PORT (+ HTTPS inference on tlsPort in dual mode, + admin when configured; TLS via server.tls/admin.tls)
```

`startListeners` binds the inference listener always, an extra HTTPS inference
listener on `server.tlsPort` in dual-listener mode (`server.tls` + `tlsPort`;
`server.port` then serves plain HTTP for the same inference handler with a
startup warning — explicit Owner exception to R25 for home clients at 8787),
and the admin listener only when an `admin` block with usable keys is
configured (no `admin` block → management routes 404 everywhere; non-loopback
admin without effective TLS → downgraded to loopback with a warning). Listener
changes on config reload are not rebound live (`listenerTopologyKey` → save +
`restart required for listener changes`).

No discovery failure aborts startup — a failing Bedrock region (including the
primary) or external provider is logged, marked `error`/`skipped` in the
Catalog's `sources`, and its models are absent. Bedrock disabled means
`tokenProvider` is `null` and no Bedrock endpoint is called; `bedrock.*`
requests get a 404 `ProviderDisabledError`.

---

## 2. Inference request (`POST /v1/messages`)

The inbound body is parsed **once** (`parseJsonObject(await req.text())`) at the
trust boundary; the resulting object is threaded through `runInference` (which
reads `model`, routes, and dispatches) and reused for capture — no handler
re-parses the body.

```mermaid
flowchart TD
    A["Receive request"] --> B["authenticateInbound (401 on fail)"]
    B --> C["parseJsonObject(await req.text()) — parse body ONCE"]
    C --> R["runInference(config, catalog, tokenProvider, parsed, headers, signal)"]
    R --> D["modelFromBody(parsed) → parseCanonicalId"]
    D --> E["route(config, catalog, id) → RouteTarget"]
    E --> F{"provider bedrock?"}
    F -->|yes| G["tokenProvider(awsRegion) → bearer, x-api-key style"]
    F -->|no external| H["static provider credential + configured auth style"]
    G --> I{"translationPath"}
    H --> I
    I -->|passthrough| P["handlePassthroughMessages — rewrite model, relay (parsed)"]
    I -->|converse| C2["handleConverseMessages — Anthropic⇄Converse via IR (parsed)"]
    I -->|mantle| M2["handleMantleMessages — Anthropic⇄OpenAI via IR (parsed)"]
    P --> Z["Anthropic Response"]
    C2 --> Z
    M2 --> Z
    Z --> L{"logging enabled?"}
    L -->|yes| T["maybeCaptureTurn (tee, reuses parsed) → LogStore"]
    L -->|no| RR["relay to client"]
    T --> RR
```

Order inside dispatch: body parse → request-shape `limits` / `max_tokens` /
canonical `model` validation (400) → per-key `contextWindowTokens` limit on
the raw inbound estimate (`ceil(bytes/2) × 1.1`, 413 `request_too_large`
naming the key label + limit) → routing/failover (candidate windows skip,
exact near-limit count may 413-abort) → reasoning controls (400 on an
explicit effort the target's `reasoning` wire cannot carry, incl.
`wire: "none"`) → path handler. Successful responses carry
`x-ccpp-served-model`; a final context-too-long 400 becomes 413, final
transport failures become typed 504 (timeout) / 502 (unreachable), and every
non-2xx upstream status otherwise reaches the client unchanged
(`Upstream <status>`).

The internal chat endpoint (`POST /api/chat`, admin listener + admin key) reuses the same `runInference` +
`maybeCaptureTurn` machinery: it parses its own `{model, system?, messages,
stream?}` body with `parseJsonObject`, builds a standard Anthropic request
object, and dispatches with the server-side credential.

---

## 3. Translation — Path C (Converse), non-streaming

```mermaid
sequenceDiagram
    participant H as handleConverseMessages
    participant IR as IR translators
    participant UP as postJson
    participant BR as bedrock-runtime

    H->>IR: anthropicToConverseRequest(body)
    H->>UP: POST /model/{id}/converse (Bearer)
    UP->>BR: Converse request
    BR-->>UP: Converse response (JSON)
    UP-->>H: response
    H->>IR: converseResponseToIr → irToAnthropicResponse
    H-->>H: Anthropic JSON response
```

Path M (Mantle) is analogous via `anthropicToOpenAIRequest` /
`openAIResponseToIr`, calling `/v1/chat/completions`.

---

## 4. Streaming translation → Anthropic SSE

```mermaid
sequenceDiagram
    participant UP as upstream stream
    participant DEC as decoder/parser
    participant EM as AnthropicSseEmitter
    participant CC as Claude Code

    Note over EM: emits message_start, content_block_*,<br/>message_delta, message_stop, ping
    UP-->>DEC: bytes (binary eventstream OR OpenAI data: lines)
    DEC->>EM: startTextBlock / appendText / startToolUseBlock / appendToolInputJson / finish
    EM-->>CC: event: <type>\ndata: <json>\n\n
    Note over EM,CC: synthetic ping during silent gaps (~5s)<br/>so Claude Code does not abort long pauses
```

- **Converse** streams binary `vnd.amazon.eventstream` frames decoded by
  `EventStreamDecoder`.
- **Mantle/OpenAI** streams `data: {json}` lines (terminated by `data: [DONE]`)
  parsed by `SseLineParser`; block boundaries are synthesized (OpenAI has none)
  and tool-call argument fragments re-emitted as `input_json_delta`.
- **Passthrough** relays the upstream Anthropic SSE unchanged.

---

## 5. Runtime discovery & refresh

```mermaid
flowchart LR
    START["CatalogManager.start"] --> DISC["discoverCatalog (all regions + external)"]
    DISC --> SNAP["new immutable Catalog"]
    SNAP --> TIMER["scheduleRefresh (setInterval, unref'd)"]
    TIMER -->|every refreshIntervalMinutes| DISC2["discoverCatalog"]
    DISC2 -->|success| SWAP["swap catalog"]
    DISC2 -->|failure| KEEP["keep previous catalog + warn"]
```

---

## 6. Config hot-reload (`POST /api/config`)

`reloadRuntime` is serialized by a single-flight `createSerializer()` mutex
(a promise chain), so concurrent `POST /api/config` calls apply strictly in
order — no interleave, no lost reload, no leaked `CatalogManager` timer. The
new runtime is **validated and fully built (including discovery) BEFORE the
config is persisted**, so a build/validation failure never writes a broken
config that would brick the next boot. On success the single runtime reference
is swapped atomically, then exactly the replaced `CatalogManager` and `LogStore`
are stopped (symmetric lifecycle). If `saveConfig` fails after the build, the
just-built runtime's `CatalogManager` and `LogStore` are stopped and the
running runtime is left untouched.

```mermaid
sequenceDiagram
    participant UI as Config UI
    participant SR as serializeReload (single-flight mutex)
    participant V as validateConfig
    participant BR as buildRuntime (token + discovery + catalog + store)
    participant S as saveConfig
    participant RT as runtime reference

    UI->>SR: POST /api/config (raw config)
    SR->>V: validateConfig(raw)  %% throws → running runtime untouched
    SR->>BR: buildRuntime(next)  %% build + discover BEFORE persist; throws → untouched
    SR->>S: saveConfig (restore ${ENV} for secrets)
    Note over SR,S: save fails → stop just-built catalog + log store, keep running runtime
    SR->>RT: atomic single-reference swap (runtime = newRuntime)
    SR->>RT: previous.catalogManager.stop(); previous.logStore.stop()
    SR-->>UI: { ok: true }
```

`saveConfig` restores `${VAR}` references for secret fields so a resolved secret
is never persisted to `config.local.jsonc`.

---

## 7. Log capture (best-effort tee)

```mermaid
flowchart TD
    R["Anthropic Response from path handler"] --> S{"streaming?"}
    S -->|no| J["parse JSON clone → TurnRecord (detached)"]
    S -->|yes| T["tee SSE: client branch relays, log branch accumulates"]
    T --> A["AnthropicStreamAccumulator → content, stop_reason, usage"]
    J --> W["LogStore.recordTurn / recordSystemPrompt"]
    A --> W
    W --> N["never blocks/alters client response"]
```

Independent of content capture, the always-on response observer
(`logging/request-metadata.ts`, a single pull-driven tee) records exactly one
`request_metadata` row per authenticated inference request whenever
`logging.enabled` — with capture modules all off this is the only per-request
record (no prompt/body/header content), and it is also the single metrics
owner (request/token/TTFB/latency/failover observed once; TTFB measured at
the first non-ping data event). Rows are read back via admin
`GET /api/logs/metadata`.

The detached streaming log-branch pump is bounded so it can never outlive the
useful request: the log-branch reader is cancelled when the inbound `req.signal`
aborts (client disconnect), when the client branch ends, **and** by a capture
timeout (`logging.captureTimeoutMs`, default 120s, hung/slow upstream). Without
these, a disconnected client would leave the tee'd log branch pulling the
upstream to completion — holding the socket open and burning tokens/cost. A
separate capture accumulator bound + `CaptureBudget` byte caps bound memory
(content past the cap is marked truncated/shed).

```mermaid
sequenceDiagram
    participant CL as client branch
    participant LB as log branch (detached)
    participant ACC as AnthropicStreamAccumulator
    participant SIG as req.signal / timeout

    Note over CL: relayed to client verbatim
    LB->>ACC: read() loop → push(decoded chunk)
    SIG-->>LB: abort (client disconnect) OR timeout → reader.cancel()
    ACC->>ACC: content() + stopReason + usage
    LB->>LB: recordSystemPrompt + recordTurn (best-effort)
    Note over LB: finally: clearTimeout, remove abort listener, releaseLock
```

---

## 8. Dev token minting (local, no long-term key)

```mermaid
flowchart LR
    CRED{"config credential == dev/empty?"} -->|no| LONG["return long-term key (all regions)"]
    CRED -->|yes| ENV{"AWS_* env present?"}
    ENV -->|no| DIS["Bedrock disabled (tokenProvider = null)"]
    ENV -->|yes| MINT["generateShortLivedBedrockToken (per region)"]
    MINT --> SIG["aws4fetch SigV4-presign CallWithBearerToken"]
    SIG --> TOK["base64 + prefix 'bedrock-api-key-'"]
```

Short-lived tokens are region-scoped, so one is minted per region; a long-term
key is region-agnostic. A `dev` credential without AWS env creds disables
Bedrock (external providers only) — never a boot crash.

---

## 9. Operator lifecycle (control CLI)

The CLI (`src/cli/`, `bun run cli <cmd>`, or via `bootstrap.sh`/`.ps1`) drives
setup and run in `--local` (bare Bun) or `--docker` (compose) mode.

```mermaid
flowchart TD
    BOOT["bootstrap.sh / .ps1"] -->|install Bun if missing| CLI["bun run cli <cmd>"]
    CLI --> SETUP["setup"]
    SETUP --> DEPS["check Bun/Docker; install Claude Code"]
    SETUP --> CFG["copy .env + config.local.jsonc from examples"]
    SETUP --> TOK["ensure/rotate key files<br/>(PROXY_INBOUND_KEY_FILE + ADMIN_KEY_FILE)"]
    SETUP --> BIND["derive + persist BIND_IP"]
    SETUP --> CLA["write ~/.claude/settings.json (backup first)"]
    CLI --> UP["up / start"]
    UP --> MODE{"mode"}
    MODE -->|local| LP["spawn detached bun run src/server.ts (pid file)"]
    MODE -->|docker| DC["docker compose up -d --build (publish on BIND_IP + 127.0.0.1)"]
    CLI --> DOWN["down / stop → kill pid | compose down"]
    CLI --> DOC["doctor → deps, .env/config, BIND_IP checks"]
    CLI --> PING["ping [sound] → host-side /status.json watcher (servingAccount change)"]
```

- `setup` is idempotent and never overwrites an existing real auth token unless
  `--rotate` is passed; placeholder tokens are rejected/generated.
- Docker mode **requires** a `BIND_IP` (validated safe LAN/loopback; unsafe
  values refuse); local mode binds the server directly to the derived LAN IP
  (falling back to `127.0.0.1`).
- Client model ids (the full `ANTHROPIC_*` family incl. `ANTHROPIC_MODEL`,
  `ANTHROPIC_DEFAULT_*_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL`,
  `ANTHROPIC_CUSTOM_MODEL_OPTION`; legacy `ANTHROPIC_SMALL_FAST_MODEL` only as
  fallback) are read from `.env`, keeping model ids out of `src/`.
- `--base-url` flag > `CLAUDE_BASE_URL` in `.env` > `http://127.0.0.1:<PORT>`
  selects the Claude Code base URL written by `config-claude`/`setup`.

---

## 12. Testing lanes

Two lanes exercise the **real** translation/routing/streaming/failover code;
the mock is confined to the outbound HTTP boundary (`globalThis.fetch`), and the
fixtures it replays are authentic captured upstream responses (never
fabricated).

- **Hermetic lane** — `bun run test:unit` (`bun test`); the **merge gate** is
  `bun run test:coverage`, which runs the same suite under
  `scripts/coverage-gate.ts` and enforces 100% line/function coverage for every
  `src/` file (plus an allowlist-staleness self-check). Live suites register
  themselves via `describeLive` (`tests/helpers/live.ts`) and become
  `describe.skip` unless `RUN_LIVE=1`, so this lane touches no network. The
  fixture suites install the `globalThis.fetch` mock from
  `tests/helpers/fetch-mock.ts` and replay `tests/fixtures/*` (`.json` bodies,
  `.sse` text streams, base64 `.b64` binary eventstreams) through the real
  handlers — deterministic, zero provider cost.
- **Live lane (source of truth)** — `bun run test:live` (`RUN_LIVE=1 bun test`).
  `describeLive` requires AWS creds when `RUN_LIVE=1` and registers a failing
  test (fails loudly) if they are missing; `awsCreds()` reads them in
  `beforeAll`. `providerLiveEnabled()`/`providerKeyPresent()` gate
  external-provider suites on that provider's own key (skipping individually
  when absent). This lane hits real endpoints and is the ultimate source of
  truth.

```mermaid
flowchart LR
    CAP["bun run test:capture<br/>(scripts/capture-fixtures.ts)"] -->|records raw upstream| FIX["tests/fixtures/*.json|.sse|.b64"]
    FIX --> HERM["Hermetic: bun run test:unit / test:coverage"]
    HERM --> GATE["coverage-gate.ts: 100% lines+funcs + stale-allowlist self-check"]
    HERM --> FM["fetch-mock.ts replays fixtures via globalThis.fetch"]
    FM --> REAL["real handlers (Path P/C/M + failover) run"]
    LIVE["Live: RUN_LIVE=1 bun test"] --> ENDP["real provider endpoints (creds from env)"]
    ENDP -.re-capture on contract change.-> CAP
```

The capture step (`bun run test:capture` → `scripts/capture-fixtures.ts`) is run
manually with live creds; it drives the real handlers against live Bedrock with
deterministic model selection while wrapping `globalThis.fetch` to record the
raw pre-translation upstream bodies into `tests/fixtures/`. `CAPTURE_META_ONLY=1`
captures the Meta passthrough/error fixtures (retained fixtures; production
Meta is blocked by `blockedModels`); `CAPTURE_ZAI_ERRORS_ONLY=1`
captures minimal z.ai error bodies. Re-run it when a provider's upstream
contract changes.
