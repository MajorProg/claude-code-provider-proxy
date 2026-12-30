# AGENTS.md

Guidance for AI agents (and humans) working in this repository. Read this before
making changes. A navigable code summary lives in
[`docs/index.md`](docs/index.md) — start there to route a question to the right
document without reading every file. This file's **Custom Instructions** section
(below) holds the binding project rules and the live-verified per-provider facts.

---

## What this repo is

An Anthropic-Messages-mode HTTP proxy (Bun + strict TypeScript) that lets Claude
Code drive any AWS Bedrock model — Claude and non-Claude — plus external
providers, behind one Anthropic-compliant endpoint. Inbound is the Anthropic
Messages API; outbound is translated per model. Model availability is
**discovered at runtime** — there is no hardcoded model catalog. **Bedrock is
optional**: with no (or a placeholder) Bedrock credential the proxy runs on
external providers only; no discovery failure is fatal (see Custom
Instructions).

---

## Navigation — where things live

```
src/
  server.ts            HTTP entrypoint: inference + admin listeners (startListeners),
                       INFERENCE_ROUTES/ADMIN_ROUTES, runtime, hot-reload
  config.ts            Config load + ${ENV} interpolation + validate + serialize
  errors.ts            ProxyError taxonomy (rendered as Anthropic error bodies)
  router.ts            Canonical id -> RouteTarget (selects translation path)
  failover.ts          Pre-stream failover engine, credential cooldowns/quota state
  session-affinity.ts  Sticky-session LRU + keyed-HMAC experiment arms
  model/
    canonical-id.ts    parseCanonicalId / formatCanonicalId / isAnthropic
    catalog.ts         Runtime discovery, Catalog, CatalogManager, resolveInvocationId
  ir/types.ts          Provider-neutral intermediate representation (Paths C & M)
  paths/
    passthrough.ts     Path P — Claude / native-Anthropic (relay, no IR)
    converse.ts        Path C — Anthropic <-> Bedrock Converse
    mantle.ts          Path M — Anthropic <-> OpenAI Chat Completions
    relay.ts           Shared trust-boundary + relay helpers; irToAnthropicResponse
    normalize.ts       IR-path normalizer (system hoisting/demotion, tool pairing, schemas)
    mcp-blocks.ts      MCP-connector block normalization for non-Anthropic targets
    context-optimizer.ts  Opt-in tokenOptimization pruning (keepRecent + tool-result clip)
  stream/
    anthropic-sse.ts   AnthropicSseEmitter (+ synthetic ping keep-alive)
    keepalive-tee.ts   Passthrough SSE tee with event-boundary-safe ping injection
    converse-events.ts Bedrock binary eventstream decoder -> Anthropic SSE
    openai-sse.ts      OpenAI SSE line parser -> Anthropic SSE
  auth/
    inbound.ts         Validate inference inbound keys + admin keys (constant-time)
    bedrock-mode.ts    Optional-Bedrock decision (absent/placeholder/dev-without-AWS)
    bedrock-token.ts   Mint short-lived dev Bedrock token (SigV4 via aws4fetch)
    token-provider.ts  Long-term (region-agnostic) vs dev (per-region, cached) token
  http/
    upstream.ts        Outbound fetch + header builders + retry (postJson)
    registry-page.ts / config-page.ts / providers-page.ts / log-viewer-page.ts /
    chat-page.ts       Built-in HTML pages
    shell.ts / zip.ts  Shared HTML shell (CSP + SRI-pinned CDN assets); ZIP exports
  logging/
    log-store.ts       LogStore facade (config-gated); prompt library + turn index
    log-types.ts       TurnRecord, SystemPromptMeta, WriterConfig/Job types
    index-db.ts        SQLite turn index (WAL/statements); spool replay
    writer.ts / writer-worker.ts  Inline + worker-thread turn writer, retention
    capture.ts         Turn capture via transparent stream tee / SSE accumulator
    prompt-surface.ts  Deduped system prompt + tool schema + injected envelope hash
    metrics.ts         In-memory Prometheus counters (/metrics)
    request-context.ts AsyncLocalStorage request-id correlation
    serving-alert.ts   servingChangePing BEL/account-change alert
    logger.ts          Leveled structured logger + request-id correlation
  cli/                 Cross-platform Bun control CLI (setup/up/down/restart/
                       status/logs/config-claude/ping/doctor) — local & Docker
tests/                 bun:test suites: hermetic (merge gate) + live, + helpers/
  helpers/             fetch-mock.ts (captured-fixture replay), live.ts (lane gates)
scripts/
  capture-fixtures.ts  Record real upstream fixtures (live; Meta/z.ai error modes)
  coverage-gate.ts     Hermetic suite + 100% line/function coverage gate
docs/                  Generated code summary (index.md is the AI entry point)
bootstrap.sh / .ps1    Tiny shims: install Bun if missing, then run the Bun CLI
```

### Key entry points
- **`src/server.ts` → `main()`** — loads config, builds the `Runtime`
  (token provider + discovery + catalog + log store), starts the INFERENCE
  listener (`PORT`, default 8787), the optional dual-mode HTTPS INFERENCE
  listener (`server.tlsPort`, e.g. 8789) and optional ADMIN listener
  (`ADMIN_PORT`, default 8788) through `startListeners`, and owns the config hot-reload
  (`reloadRuntime`, serialized, atomic). `createFetchHandler(getRuntime,
  reloadRuntime, surface)` builds one handler per surface (`"inference"` |
  `"admin"`) backed by the declarative `INFERENCE_ROUTES` / `ADMIN_ROUTES`
  tables; routing/auth/CSRF is data-driven. Listener topology changes on reload
  save and log `restart required for listener changes`.
- **`src/router.ts` → `route()`** — the single point that maps a canonical id to
  an outbound `RouteTarget` and picks the translation path.
- **`src/cli/index.ts` → `main()`** — the operator CLI (`bun run cli <cmd>`).

### The three translation paths
- **P (passthrough)** — Claude on Mantle's native Anthropic route and external
  `type: anthropic` providers. Rewrites only `model`; relays body/SSE verbatim.
- **C (converse)** — any `bedrock.converse.*` model, via the IR.
- **M (mantle)** — non-Claude on Mantle and external `type: openai` providers,
  via the IR.

---

## Repo-specific tools & config-discoverable facts

- **Bun control CLI** (`src/cli/`, `bun run cli <cmd>`) is the single operator
  surface — `setup`/`up`/`down`/`restart`/`status`/`logs`/`config-claude`/
  `ping [sound]`/`doctor`, in `--local` (bare Bun process) or `--docker`
  (compose) mode.
  `bootstrap.sh` / `bootstrap.ps1` are tiny shims that only install Bun then hand
  off to the CLI (there are no other shell scripts). `setup` auto-generates
  owner-only key files under `secrets/` (`secrets/proxy_inbound_key`,
  `secrets/admin_key`; dir 0700, files 0600), writes
  `PROXY_INBOUND_KEY_FILE` / `ADMIN_KEY_FILE` to `.env`, and auto-derives
  `BIND_IP`; the legacy inline `PROXY_INBOUND_KEY` still works with a warning
  (and `setup`/`up` migrate it to the file form). CLI `.env` knobs for the
  split listeners: `PORT` (inference, 8787; host-side `TLS_INFERENCE_PORT`
  maps the dual-mode HTTPS inference port, default 8789), `ADMIN_PORT` (admin,
  8788) and admin client overrides `CCPP_ADMIN_URL` / `CCPP_TLS_CA_FILE`; `status`,
  `ping`, and `doctor` talk to the admin listener (`https://` when TLS / CA is
  configured) using the key read at call time from `ADMIN_KEY_FILE`.
  `doctor --config <path>` validates a specific config file offline (env =
  process env overlaid with the project-root `.env`) and exits non-zero on any
  error-level diagnostic: secret refs readable + owner-only modes (literal →
  warning, legacy `${VAR}` → warning; Bedrock is optional, so its missing env/
  file is a `bedrock disabled` warning while loose permissions stay an
  error), TLS files readable (warning when
  `server.tls` absent), admin keys + TLS/loopback rule, a WARN informational
  dual-listener line when `server.tls` + `server.tlsPort` are configured
  (plain HTTP inference explicitly enabled on host:port; non-loopback notes the
  LAN plaintext exception and points TLS clients to https://host:tlsPort —
  never an error), external providers
  missing `contextWindows` (warning), `blockedModels` matches in
  `virtualModels`/providers (**error**), log dirs 0700 / files 0600 under
  `logging.dir` (error when looser), and listener/port conflicts (incl.
  `tlsPort` range/conflicts and `tlsPort` requiring `server.tls`); it also shows
  the version+commit and env/config paths. The pure seam
  `doctorConfigDiagnostics(config, env, opts)` is exported for tests; plain
  `doctor` additionally prints the soft admin reachability probe (never fails
  the offline config checks). The Claude Code model
  ids live in `.env` (the full `ANTHROPIC_*` family incl.
  `ANTHROPIC_DEFAULT_OPUS_MODEL` — on third-party providers that's also Claude
  Code's auto-fallback target — `ANTHROPIC_DEFAULT_FABLE_MODEL`,
  `ANTHROPIC_DEFAULT_MODEL`,
  `CLAUDE_CODE_SUBAGENT_MODEL`, `ANTHROPIC_CUSTOM_MODEL_OPTION`; optional
  client feature switches managed from `.env` (`ENABLE_TOOL_SEARCH`,
  `CLAUDE_CODE_AUTO_MODE_SERVER`, `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` —
  `CLAUDE_EXTRA_ENV_VARS`; written/removed in settings.json when set/cleared
  in `.env`); the pure env
  builder `buildClaudeEnv` in `src/cli/claude.ts` is the testable seam), never
  in `src/`. `ANTHROPIC_SMALL_FAST_MODEL` is deprecated upstream — kept only as
  a legacy fallback while `.env` still carries it.
  The Claude Code base URL written by `setup`/`config-claude` resolves
  `--base-url <url>` flag > `.env` `CLAUDE_BASE_URL` > `http://127.0.0.1:<PORT>`
  (`resolveClaudeBaseUrl` in `src/cli/index.ts`; validated http(s), trailing
  `/` stripped) — set the flag/env form when Claude Code talks to a remote
  proxy (e.g. a NAS) so re-running `config-claude` doesn't reset it to localhost.
- **Biome** (`biome.json`): 100-char line width — long lines fail lint. `format`
  targets `src/`, `tests/`, **and** `scripts/`; `lint` targets `src/` and
  `scripts/`. CI runs `bun run format:check` (same three targets, check-only).
- **tsconfig**: `allowImportingTsExtensions` + `verbatimModuleSyntax` require
  explicit `.ts` import extensions and `import type` for type-only imports.
  Strict flags include `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
  `include` covers `src`, `tests`, **and** `scripts`.
- **Docker/compose (production shape, mirrored to .90)**: all THREE listener
  ports — 8787 plain HTTP inference, 8789 HTTPS inference, 8788 admin — are
  published only on `${BIND_IP}` (LAN) + `127.0.0.1`, never
  `0.0.0.0` host-side (compose `TLS_INFERENCE_PORT` defaults the host-side
  HTTPS inference mapping to 8789). Compose requires `BIND_IP` and
  `PROXY_INBOUND_KEY_FILE` (both `:?`-gated; `setup`/`up` migrate a
  legacy-only `.env`). The `environment` block carries ONLY `*_PATH`/`*_FILE`
  path indirections — every `deploy/config.jsonc` ref defaults to its
  container-absolute file (`/app/secrets/...`, `/app/tls/server.crt|key`;
  setup's `PROXY_INBOUND_KEY_FILE`/`ADMIN_KEY_FILE` names and the
  declaration's `PROXY_INBOUND_KEY_PATH`/`CCPP_ADMIN_KEY_PATH` names point at
  the same files) — plus non-secret settings (`HOST`/`PORT` fixed
  container-side; `ADMIN_HOST` defaults to `0.0.0.0` **in-container** so port
  publishing reaches the admin listener: an explicit env host wins
  `resolveBindHost`'s downgrade, and the production declaration's
  `server.tls` (inherited by admin) keeps the non-loopback admin bind legal —
  regardless). `CCPP_VERSION`/`CCPP_COMMIT` are build args baked into the
  image ENV (`/api/hello` identity) and are deliberately NOT `environment:`
  entries — an empty `${CCPP_COMMIT:-}` mapping would override the baked value
  and report `unknown`. Secret VALUES are never mapped: no legacy inline
  `PROXY_INBOUND_KEY`, no `*_API_KEY`, no `AWS_*` dev creds in compose —
  legacy inline keys are `--local` host-mode only (guarded by
  `tests/compose-env.test.ts`). `./secrets` and `./tls` mount `:ro`,
  `config.local.jsonc` mounts `rw` (on .90 it is the copied declaration),
  `./logs` persists. In `--local` mode `BIND_IP` becomes the server `HOST`
  bind. The base image is digest-pinned (`oven/bun:1.4.5-alpine@sha256:…`),
  `config.example.jsonc` ships in the image for the missing-config bootstrap,
  `EXPOSE 8787 8788 8789`, and both the Dockerfile `HEALTHCHECK` and compose
  healthcheck (byte-identical) assert a 2xx `HEAD /api/hello` probe tried in
  order: HTTPS on the dual-listener TLS port 8789, then HTTPS on 8787
  (single-listener TLS), then plain HTTP on 8787 (dev configs without
  `server.tls`); `rejectUnauthorized: false` self-signed accepted on loopback.
- **Config**: `config.local.jsonc` (JSONC) with `${ENV}` interpolation — bare
  `${VAR}` unset/empty resolves EMPTY with a load warning (missing info
  degrades: provider/region goes inactive, never a boot crash; warning names
  surface in `/status.json`, `/api/config/status`, and `doctor`);
  `${VAR:-default}` (bash-like, empty default allowed) is the "configured but
  inactive until the env var is set" form; secrets are restored to `${ENV}`
  form on UI save. Secret refs: `${NAME_FILE}` (env var holds an owner-only
  0400/0600 file path, read at call time) and `credentialFile`/`keyFile`
  (literal or `${VAR}`-interpolated path, read at call time) are resolved at
  call time; `${NAME_FILE:-/path}` falls back to the literal default path when
  unset and serializes back as that fallback form; legacy `${VAR}` secrets load
  with a `legacy_env_secret:<VAR>` warning and unset `*_FILE` vars warn
  `secret_env_missing:<VAR>`. `inboundAuth.keys` accepts legacy strings
  (normalized with a derived `key-<sha256:8>` label) or objects
  `{label, key|keyFile, contextWindowTokens?, maxOutputTokens?,
  defaultEffort?}` (unique non-empty label; positive-int limits; `defaultEffort`
  on `minimal|low|medium|high|xhigh|max`); placeholder or stale-ephemeral
  resolved inbound keys fail closed and do not suppress ephemeral minting.
  `GET /api/config` returns display-resolved values while UI save preserves
  refs (resolved secrets are never persisted as literals). Optional top-level
  `blockedModels` is a glob list (`*`/`?`) on full canonical ids; blocked
  models never route and are filtered from discovery/listings. `server.tls` /
  `admin.tls` (`{certFile, keyFile}`, owner-only key file, read at boot) enable
  native HTTPS. Optional `server.tlsPort` (integer 1..65535, requires
  `server.tls`, must differ from `server.port` and `admin.port`; config-only,
  no env override; serialized/round-tripped) enables DUAL inference listeners:
  `server.tlsPort` serves the SAME inference handler over HTTPS with
  `server.tls`, while `server.port` serves plain HTTP (explicit Owner choice
  for home settings; `startListeners` logs a startup warning naming host:port,
  mentioning LAN plaintext when non-loopback; doctor emits a WARN
  informational line, never an error). Without `tlsPort`, `server.tls` keeps
  the original single-listener behavior (inference on `server.port` is HTTPS).
  Optional `admin: {port, host?, tls?, keys}` defines the admin
  listener and its separate key pool (`keys` entries are
  `{label, key|keyFile}` with unique labels; no ephemeral admin key). **Boot
  never fails for missing info**: a missing config file
  bootstraps (real file → copy `config.example.jsonc` → example in memory →
  built-in zero-provider default via `loadConfigResilient`), an admin block
  whose every key entry is missing info (unset env ref / empty decoded path,
  e.g. `keyFile: "${ADMIN_KEY_FILE}"` with ADMIN_KEY_FILE unset) degrades to
  NO admin listener with an `admin_keys_unusable:<VAR>` load warning (malformed
  entries / duplicate labels / explicit `keys: []` still fail fast), and an
  unset inbound key mints an EPHEMERAL inbound key (printed once at boot,
  boolean marker in `/status.json`, rotates every restart AND every config
  save — the save response carries the new one — auth is never bypassed).
  STRUCTURAL errors (wrong types, non-https URLs, bad enums) still fail fast.
  Provider/region `regions` maps are validated, preserved through validation
  AND UI saves, and degrade per-region (an unset env ref marks that region
  `skipped` with its reason while siblings keep working). `.env`,
  `config.local.jsonc`, and AWS creds are git-ignored. An inbound key object
  whose `keyFile` path env ref resolves empty is filtered like an empty key
  (ephemeral minting still applies).
- **Production declaration (`deploy/config.jsonc`, M6/R26):** the secret-free
  production config is checked into the repo and copied to `.90`'s
  `/volume1/docker/ccpp/config.local.jsonc` during the **Owner-manual
  rollout** (H4 directive 2026-12-29 — no agent builds/changes `.90`). Every
  provider credential is a `${*_FILE}` ref; inbound/admin key files and TLS
  files are `${*_PATH}` path refs (no secret values anywhere). Contents:
  `server` host `127.0.0.1` port 8787 plain HTTP + `tlsPort` 8789 HTTPS with
  `tls` (`TLS_CERT_PATH`/`TLS_KEY_PATH`) — explicit dual-listener Owner
  decision 2026-12-30 so home `~/.claude/settings.json` stays unchanged
  (`http://192.168.1.90:8787`) while swarm clients use
  `https://192.168.1.90:8789` + CA; `admin` port 8788 HTTPS with one owner
  admin key file (inherits server TLS); no `meta` provider plus
  `blockedModels: ["meta.*",
  "*muse-ember*"]` (R2/H2); providers `bedrock`, `deepseek` (+ `reasoning:
  {wire:"anthropic_reasoning_effort"}` and `contextWindows` 600000) with
  `cloneOf` clones `deepseek-max`/`deepseek-high`/`deepseek-low`
  (`defaultEffort` max/high/low, shared credential scope), `zai` on the SAME
  native Anthropic wire as the current production config (`type: "anthropic"`,
  bearer, `https://api.z.ai/api/anthropic`, `countTokens: true`,
  `https://api.z.ai/api/paas/v4/models`, `accountScoped: true`,
  `reasoning: {wire:"anthropic_reasoning_effort"}` — z.ai anthropic wire
  accepts top-level `reasoning_effort` (live-probed 2026-12-30 -> 200) and
  Claude Code sends `output_config.effort`, so client effort is mapped instead
  of rejected 400; no `zaiWire`; 2-entry live pool `ZAI_API_KEY_FILE`/`ZAI_API_KEY_SECONDARY_FILE`
  labels primary/secondary, tertiary..quinary documented optional future
  entries), `eurouter`, `gemini` (`reasoning: {wire:"openai_reasoning_effort"}`
  — Gemini live-probed 2026-12-30 accepts `reasoning_effort` 200; EUrouter
  unverified because the account returned 402), `mistral`
  (`reasoning: {wire:"none"}` — Mistral live-probed 2026-12-30 rejects
  `reasoning_effort` 400 "reasoning_effort is not enabled for this model" on
  ministral-14b-2512, so generic mapping is unsafe), each with verified
  `contextWindows`; `zaiWire` + `openai_reasoning_effort` stays an
  opt-in capability for a `type: "openai"` z.ai provider (config.example.jsonc
  commented alternative), not used by the declaration so discovery and the
  `zai.anthropic.global.glm-5.4` tier candidate keep the same backend;
  tiers `sonnet-like`/`haiku-like` → `deepseek.anthropic.global.deepseek-flash`,
  `opus-like`/`fable-like` → `zai.anthropic.global.glm-5.4`,
  `deepseek.anthropic.global.deepseek-flash`, `eurouter.openai.global.kimi-k3.1-pro`
  (third candidate = dated Owner decision 2026-12-29; H2 compliance basis
  confirmed by compliance before rollout), `ds-max`/`ds-high`/`ds-low` →
  the matching clone's `deepseek-flash` canonical id; inbound keys = owner
  (`PROXY_INBOUND_KEY_PATH`, no limits) + 13 role keys
  (`CCPP_KEY_<ROLE>_PATH` with `contextWindowTokens`/`defaultEffort` per the
  R6/R11 matrix); `logging.enabled: true` with every capture module false;
  `maxFailoverAttempts: 8`, `stickySessions`, `servingChangePing`,
  `chatPage`, `limits` preserved. `.env.example` documents every
  `*_FILE`/`*_PATH` variable the declaration references. Tests:
  `tests/deploy-declaration.test.ts`, `tests/tiers-contract.test.ts`.
  Docs are hand-maintained (no doc generator; deviation recorded in
  `docs/deploy-notes.md`).
- **Bedrock is optional** (`src/auth/bedrock-mode.ts`): an absent
  `providers.bedrock` block, an empty/placeholder (`REPLACE_ME`) credential, or
  `dev` without AWS env creds ⇒ Bedrock disabled (external providers only); the
  decision is never fatal. Discovery failures (any region, incl. primary) are
  non-fatal — each source gets a `SourceStatus` (`ok|error|skipped|disabled`)
  on the immutable `Catalog`, surfaced in `/status.json` + `/api/config/status`
  + `doctor`. Requests for a disabled provider get a clean 404
  `ProviderDisabledError`; `Runtime.tokenProvider` is `| null` when disabled.
- **Declarative route tables**: `server.ts` matches requests against two
  arrays — `INFERENCE_ROUTES` (`/v1/messages`, `/v1/messages/count_tokens`,
  inference-key-gated `/v1/models` + `/v1/tiers`, public `HEAD|GET /api/hello`;
  everything else 404) and `ADMIN_ROUTES` (management HTML shells +
  `/status.json`, `/api/config*`, `/api/providers/status`, `/api/logs/*`,
  `/api/chat`, `/metrics`, plus `/api/hello`; admin-key gated) — each entry
  `{method, match, requiresAuth, requiresCsrf?, handler}` with
  `exact()`/`prefix()` matchers, so auth + CSRF policy is data-driven per route.
  Without an `admin` block all admin routes 404. `POST /api/config` and
  `POST /api/chat` additionally require the `x-ccpp-csrf` header + same-origin
  `Origin`; HTML pages carry a CSP + `nosniff` + `no-referrer`, and the
  Tailwind/Alpine CDN scripts are pinned to exact versions with SHA-384 SRI
  (`crossorigin`, `shell.ts`). The CSP still allows
  `'unsafe-inline'`/`'unsafe-eval'` for the inline page scripts and Tailwind
  Play CDN (accepted residual, compensated by audited escaping of untrusted
  values). Public HTML shells embed no live snapshot (the `/` page seeds an
  empty snapshot and refreshes `/status.json` via `window.adminFetch`).
- **Trust-boundary/relay helpers**: `paths/relay.ts` centralizes untrusted-JSON
  parsing (`parseJsonObject`/`parseUpstreamJson`), the upstream-error relay
  (`assertUpstreamOk`), header relaying, and the shared `irToAnthropicResponse`
  serializer used by both Path C and Path M — prefer these over ad-hoc
  `JSON.parse(...) as T` at any boundary.
- **Two-lane tests + fixtures + coverage gate**: the hermetic merge gate
  (`bun run test:coverage` — runs the hermetic suite plus
  `scripts/coverage-gate.ts`, which enforces 100% LINE and FUNCTION coverage
  for every `src/` file with exact line-scoped allowlist exceptions and a
  stale-mask self-check) mocks only `globalThis.fetch` and replays real
  captured upstream responses in `tests/fixtures/`; regenerate them with
  `bun run test:capture` (`scripts/capture-fixtures.ts`, needs live creds;
  `CAPTURE_META_ONLY=1` / `CAPTURE_ZAI_ERRORS_ONLY=1` for narrow modes). The
  live lane is `RUN_LIVE=1 bun test` (`test:live`); with `RUN_LIVE=1` but AWS
  creds missing, Bedrock live suites FAIL loudly instead of skipping
  (`tests/helpers/live.ts`), while provider-key suites still skip individually
  when their own key is absent. CI's unit job runs `bun run test:coverage`, so
  a coverage regression blocks merge.
- **Upstream error capture (opt-in fixtures)**: `logging.capture.upstreamErrors`
  (default OFF, master-gated by `logging.enabled`) persists raw UPSTREAM error
  bodies — status, route/model context, and the body (capped 256 KiB) — as JSON
  files under `<logging.dir>/upstream-errors/<YYYY-MM-DD>/` (500/day, 14-day
  retention; never request headers/credentials; the serving key is stored by
  LABEL only). Turn it on to collect real z.ai 1310/1313/1210/1261 (etc.) error
  bodies, then import one into `tests/fixtures/` with
  `CAPTURE_IMPORT_UPSTREAM_ERROR=<path> CAPTURE_IMPORT_NAME=<name>
  bun run scripts/capture-fixtures.ts` instead of hand-authoring the wording.
  Only errors surfaced to the client are captured — failover-consumed
  intermediate errors and in-stream SSE errors are not (documented in
  `src/logging/upstream-errors.ts`).
- **Request metadata + JSON logs + metrics + analytics (M5: R17–R21)**:
  every authenticated inference request (`POST /v1/messages` and `/api/chat`,
  success or error) produces ONE `request_metadata` row (SQLite
  `CREATE TABLE IF NOT EXISTS` in `index.db`; no prompt/body/header content)
  whenever `logging.enabled` is true — independent of `logging.capture.*` —
  enqueued through the existing writer job union (`{kind:"metadata"}`) by the
  always-on response observer (`src/logging/request-metadata.ts`), which is the
  **single metrics owner** (request/token/TTFB/latency/failover observed once;
  the server completion hook no longer observes metrics for inference routes).
  Rows carry caller/serving key LABELS, requested/served canonical ids,
  provider/backend/translation path, tier, status/error class,
  requested/effective effort (client-sent vs actually emitted), token usage
  (incl. cache-creation + thinking), `estimated_input_tokens` = the
  post-optimizer guard estimate (`estimateInputTokensFromBytes` of the guard
  bytes; equals the raw inbound estimate while the optimizer is off — this
  reconciles spec §2's raw key-limit basis with §4.2's guard estimate; key
  limits still enforce on the RAW inbound estimate before parsing/routing) and
  near-limit `exact_input_tokens`, TTFB/latency, failover attempts and
  `streamed`; `ttfb_ms` is measured at the first non-ping data event/chunk
  (synthetic `event: ping` / `{"type":"ping"}` keepalives from Path P
  keepAliveTee and Paths C/M AnthropicSseEmitter are excluded). A pre-routing
  failure (e.g. 413 key limit) still carries the canonical requested model and
  the raw inbound `estimated_input_tokens`. Validation order in
  `dispatchMessages`: body JSON, `limits`, `max_tokens` and canonical `model`
  (400) run BEFORE key-limit enforcement (413), so a missing/malformed `model`
  on an over-key-limit request answers 400 before 413. JSON logs
  (`src/logging/logger.ts`) emit one JSON object per line, request-scoped
  enriched with `requestId`, `keyLabel` (caller label) and serving `key`
  (`provider/label`) — labels only, never secrets/headers/bodies. Per-turn
  extended telemetry (`thinking_tokens` from `usage.output_tokens_details`,
  inbound `output_config.effort`/`ccpp_reasoning_effort` + `thinking.type`,
  emitted `tool_use` count) persists in `turn_telemetry` when chat turns are
  captured. `GET /metrics` (admin-key gated, Prometheus text) serves bounded
  in-memory counters from `src/logging/metrics.ts`:
  `ccpp_requests_total{provider,model,status,key_label,tier}` and token
  counters incl. `ccpp_tokens_thinking_total` (distinct (key_label, tier)
  combinations capped at 100 per family, overflow `other`), global TTFB pair
  `ccpp_ttfb_ms_sum`/`ccpp_ttfb_ms_count`, latency sum/count, failover
  attempts, and a `ccpp_cooldown_keys` gauge — labels from observed traffic
  only. `GET /api/logs/analytics?days=7` (1..90) aggregates day × tier ×
  provider in SQL (virtual ids collapse to the tier name; bare legacy native
  served ids report as `legacy:<id>`); the log viewer has an Analytics tab
  consuming it. `GET /api/logs/metadata?days=7&key=&tier=&limit=&offset=`
  (admin-key gated) returns `{days, limit, offset, rows, total, byKey}` from
  `LogStore.listRequestMetadata`/`summarizeRequestMetadata`: `days` clamped
  1..90 (default 7), `limit` 1..5000 (default 500), `offset` >= 0 (default 0),
  `key`/`tier` exact string filters; rows include requested/effective effort
  and `byKey` summarizes the full filtered window grouped by
  (key_label, tier) with distinct observed efforts. **Log capture defaults
  (R21):** `logging.enabled` is off by default and `logging.capture` is
  `{systemPrompts:false, chatTurns:false, upstreamErrors:false}` — capture is
  explicit opt-in. **Log storage permissions:** the logging root and
  session/date subdirectories are created 0700, every file under
  `logging.dir` (turn bodies, `index.db` + sidecars, spool, upstream errors,
  `cooldown-state.json`) is created 0600, and writer startup + the retention
  sweep best-effort chmod existing directories to 0700 and files to 0600
  (skipping symlinks, warning once per failure class).

---

## Custom Instructions

<!-- This section is for human and agent-maintained operational knowledge.
     Add repo-specific conventions, gotchas, and workflow rules here.
     This section is preserved exactly as-is when re-running codebase-summary. -->

### Non-negotiable rules

1. **No placeholders, no shortcuts; real logic, real data.** Every
   dependency-injection interface MUST have a real production implementation,
   and tests MUST exercise real translation/routing/streaming code — never
   fabricated logic or hand-invented "expected" provider payloads. Two test
   lanes are supported:
   - **Live lane** (`RUN_LIVE=1 bun test`) hits real provider endpoints using
     env credentials. This is the ultimate source of truth and MUST stay green.
   - **Hermetic lane** (`bun run test:unit`; the merge gate is
     `bun run test:coverage`, which also enforces 100%/100% line+function
     coverage) mocks ONLY the outbound HTTP boundary (`globalThis.fetch`) and
     replays **real upstream responses captured once from live endpoints**
     (`tests/fixtures/`, produced by `scripts/capture-fixtures.ts`). This
     gives full behavioral coverage with no ongoing provider cost. The mock is
     limited to the network edge; all code under test is the real
     implementation, and fixtures are authentic captured data (never
     fabricated). Re-capture fixtures when provider contracts change.
     Provider-specific error payloads replayed through the fetch mock MUST be
     captured fixtures (e.g. `tests/fixtures/zai-error-*.json`). When a
     provider condition genuinely cannot be triggered on demand without
     exhausting an account or sending an oversized billed request (e.g. z.ai
     quota/Fair-Usage 1310/1313, conversion-bug 1210, context-length 1261), a
     pure classifier test may use the documented wording from the
     verified-provider-facts table — clearly marked as a documented wording,
     never presented as a captured payload. Minimal status-only error objects
     (e.g. `{ status: 429 }`) are likewise fine for status-classification
     tests.
2. **Zero errors, zero warnings.** `bun run typecheck` and `bun run lint` MUST
   both exit 0 before any task is considered done.
3. **No hardcoded model catalogs.** Model/region specifics are discovered at
   runtime (`src/model/catalog.ts`) or read from config. Never embed literal
   model IDs in `src/` (tests may reference them).
4. **Never commit secrets.** `.env`, `config.local.jsonc`, and AWS credentials
   are git-ignored. Reference secrets by env-var name, never by value.

### Toolchain & definition of done

- Runtime: **Bun** (see `package.json` / lockfile). TypeScript is strict.
- `bun run typecheck` — `tsc --noEmit` over `src`/`tests`/`scripts`, strict +
  `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` +
  `verbatimModuleSyntax`.
- `bun run lint` — Biome over `src` + `scripts`. `bun run format` — Biome
  auto-format over `src`/`tests`/`scripts` (**run before lint**; long lines
  >100 fail lint). `bun run format:check` is the check-only CI form.
- `bun test` — runs unit and live tests. Live tests need
  `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN`), and the
  relevant external-provider API keys for provider-specific suites; with
  `RUN_LIVE=1` and missing AWS creds the Bedrock live suites fail loudly.
- `bun run test:coverage` — runs the full hermetic suite with lcov and the
  100% line/function coverage gate (`scripts/coverage-gate.ts`), including the
  allowlist staleness self-check. This is the CI merge gate.

Definition of done for any task:

```
bun run format && bun run typecheck && bun run lint && bun run test:coverage
```

All must pass with zero errors/warnings, and any new behavior must have tests.
(`test:coverage` runs `bun test` itself, so it replaces a separate `bun test`.)

### Conventions & known gotchas

- **Imports:** use explicit `.ts` extensions (`allowImportingTsExtensions` +
  `verbatimModuleSyntax`). Use `import type` for type-only imports.
- **Headers type collision:** `new Request()` in tests can resolve to
  `undici-types` `Headers`, which lacks Bun's `toJSON/count/getAll`. Do **not**
  annotate params as the global `Headers`. Use a structural type
  (`interface HeaderReader { get(name): string | null }`). See `src/auth/inbound.ts`.
- **Biome `useTemplate`:** forbids string concatenation — use a single template
  literal.
- **`bun run format` targets `src/`, `tests/`, and `scripts/`; `bun run lint`
  targets `src/` and `scripts/`.** Keep `tests/` clean regardless (biome check
  in CI covers all three).
- **Timers:** the `setInterval` used for catalog refresh is `unref()`'d so it
  never keeps the process alive on its own (see `CatalogManager`).

### Verified provider facts

These are confirmed against live endpoints; treat them as the source of truth
when wiring or debugging a provider.

**Bedrock**
- One **Bedrock bearer token** authenticates all routes on both backends **and**
  the control-plane (`/foundation-models`, `/inference-profiles`). Discovery and
  inference share the same credential.
- **Short-lived** Bedrock tokens are **region-scoped** (a `us-east-1` token is
  rejected `403` by the `eu-west-1` control-plane). Use a per-region token
  provider. A **long-term** key is region-agnostic (recommended for production).
- **Claude on Mantle's OpenAI route is rejected**; Claude uses the native
  `/anthropic/v1/messages` route (works on both `bedrock-runtime` and
  `bedrock-mantle`).
- **Inference-profile-only models** (Claude, some Llama) reject bare IDs; resolve
  to a `global.*` or `<region>.*` profile. `ON_DEMAND` models accept bare IDs.
- Default regions by measured coverage: **`us-east-1`** (richest) + **`eu-west-1`**
  (richest EU with both backends). `eu-west-3` has no Mantle endpoint.
- **Images (TC6, live-verified):** Converse accepts an image only as base64
  `image.source.bytes` (a JSON base64 string) with a `format` token derived from
  the media type — it has **no URL image support**, so a `url`-source Anthropic
  image degrades to a placeholder text block. Mantle's OpenAI route accepts
  `image_url` as a **data: URI or an S3 URL only** — a plain `http(s)` image URL
  is rejected `400 "Only inline image data URLs and S3 URLs are supported"`, so a
  `url`-source image is passed through (correct for real OpenAI / external
  providers that accept http URLs) and surfaces a clean relayed 400 on Mantle;
  we never server-side-fetch a URL to inline it (SSRF). Inbound `media_type` is
  validated against {png,jpeg,gif,webp}, defaulting an unknown base64 media type
  to `image/png`.

**External (non-Bedrock) providers**
- Providers are a keyed map under `config.providers`; each non-`bedrock` entry
  carries a `type` discriminator: `anthropic` (native Anthropic → passthrough
  path) or `openai` (OpenAI Chat Completions → mantle translation path). Drive
  path selection off `type`, **not** the model-name substring.
- **No model ids in source; discovery is runtime-only.** External providers
  supply a `modelsUrl` (an OpenAI-style `/models` discovery endpoint); ids are
  fetched at runtime and refreshed on the same cadence as Bedrock. `modelsUrl`
  is a discovery endpoint, exactly like Bedrock's `hosts.control`. The shipped
  `config.example.jsonc` DOES include a reference `virtualModels` tier block
  (mirroring `config.local.jsonc` so a copy is a complete template) — those ids
  are operator-side routing choices, not a code-level catalog; tier candidates
  pointing at unconfigured providers simply never route.
- Canonical id backends: `converse | mantle | anthropic | openai`. External
  models are single-endpoint → `profilePrefix = global`, addressable as
  `<provider>.anthropic.global.<model>` (or `.openai.`).
- Credential resolver is per-provider: Bedrock uses region-aware token minting;
  external providers use a `credentials` pool (flat `credential:` normalizes to
  a one-entry pool). Header auth style is `auth: "x-api-key" | "bearer"`
  (`buildAnthropicHeaders(..., authStyle)`).
- **Virtual model tiers** (`docs/VIRTUAL_MODELS.md`, reserved provider `virtual`):
  `virtual.anthropic.global.<tier>` expands to the first available candidate
  from the config `virtualModels` map; pre-stream failover advances next pool
  key → next candidate on upstream 401/403/429, connect exhaustion, or a 400
  whose body matches known "context too long" wording (incl. z.ai's documented
  1261 "Prompt too long") or a known provider conversion-bug signature (z.ai
  1210) (never generic 5xx), capped by `maxFailoverAttempts` (default 8 —
  sized to cover the shipped 5-key zai pool plus the remaining tier
  candidates; keep it >= the largest tier plan or later keys/candidates are
  never tried),
  primary first — except a session's preferred candidate (below) and
  keys in the cross-request 429 cooldown (`CredentialCooldownStore` — TTL is
  the quota-reset time parsed from the 429 body when present (z.ai 1308/1310/
  1316-1321 "limit will reset at", clamped to 1h), else 5 min ±45s per-key
  jitter so a benched herd reinstates staggered, not as a synchronized burst;
  survives hot-reloads). Message-path 429s are owned by the engine, not
  `postJson`: a rate limit is the upstream's decision about the
  credential/account, so the body is never re-sent on the same key; the message
  path disables in-place 5xx retries too (a 5xx after the model generated would
  be a second billed generation). `postJson`'s `retryConnectionErrors` defaults
  to `retryTransientStatus`, so the message path (which sets
  `retryTransientStatus: false`) never replays a message body — neither on any
  status nor on a pre-header connection error/timeout (the upstream may have
  billed the generation). `count_tokens`, which does not generate, leaves the
  default and may retry transient statuses/connection errors; it also passes
  `retryRateLimit: false` so 429s go to the failover engine. A provider whose
  pool keys all belong to one
  account may
  set `accountScoped: true` — then a 429 proving an ACCOUNT-level block (a
  parsed reset stamp or the Fair-Usage 1313 signature) benches the whole pool
  at once instead of cascading one 429 per key. When EVERY usable key of every
  routable candidate is cooled,
  the request answers **429 `rate_limit_error` + `Retry-After`** (the real
  remaining window to the earliest reinstatement) — never a 404: z.ai's rate
  shaping is ACCOUNT-scoped, so one burst benches the whole pool within
  ~90s while the provider's dashboard still looks healthy (live-verified
  2026-10-03/04, three same-key marks within 24 ms on cooldown expiry). Each
  429 also records a QUOTA MARK (parsed reset stamp + arrival time,
  `CredentialCooldownStore.quotaSnapshot()`) that OUTLIVES the clamped
  cooldown — the Providers tab shows the real provider-side reset date (z.ai
  weekly stamps can be days out) under each key even after it reinstates.
  Live cooldowns + quota marks persist across restarts/reboots via
  `<logging.dir>/cooldown-state.json` (labels + epoch ms only, atomic
  tmp+rename write, loaded at boot; absent/corrupt => warn + fresh — never
  a boot dependency; inside the Docker-mounted ./logs volume).
  **Session-sticky affinity** (`stickySessions`, default true — only `false`
  serializes): a bounded in-memory LRU+TTL store (`SessionAffinityStore`,
  1000 pins, 60 min TTL, survives hot-reloads) pins `(sessionId, tier)` →
  last successfully served candidate (from the `x-claude-code-session-id`
  header; absent ⇒ inert) and orders it first next request — a provider
  switch loses the prompt-cache prefix, so pinning preserves it. Recorded
  on success only; pure reorder, full failover behind it (count_tokens
  never records). **Experiment arms** (`experiments`: tier → candidate →
  positive weight): the arm for `(tier, sessionId)` is a keyed HMAC-SHA256
  bucket (`experimentArmBucket`, first 4 bytes big-endian) over the tier's
  weights, ordered first; sticky then pins the session to its arm naturally.
  The HMAC key is a per-process random 32-byte salt unless the operator sets
  `CCPP_EXPERIMENT_ARM_SALT` (shared by every proxy instance for stable arms
  across restarts/instances); a client-chosen session id cannot deliberately
  pick/reverse-map an arm without the salt. Unknown tiers/candidates/invalid
  weights drop at load with a warning (structural type errors fail fast).
  **Context-window guard**: a provider may set `contextWindows`
  (`[{pattern, tokens}]`, external only) — candidates whose matching window
  is smaller than the byte-based estimate (`ceil(bytes/2) × 1.1`, the ONE
  shared calibrated estimate — 2 bytes/token measured on production
  JSON/code/base64 traffic, +10% margin, see `estimateInputTokensFromBytes`
  in src/failover.ts) are skipped, and when none fits the answer is a clean
  413 naming the estimate.
  **Per-inbound-key limits (R11)**: an inbound key object may set
  `contextWindowTokens` (413 `request_too_large` naming key label, estimated
  tokens and limit, enforced in `dispatchMessages` on the RAW inbound body
  estimate before routing/optimizer/upstream, AFTER body/limits/`max_tokens`/
  canonical `model` validation — so a missing/malformed `model` on an
  over-key-limit request answers 400 before 413) and `maxOutputTokens`
  (400 `invalid_request_error` naming label/limit when numeric `max_tokens`
  exceeds it). `/api/chat` (admin key) has no key limits. **Exact count near
  limit (R12)**: at ≥ 90 % (`ceil(limit × 0.9)`) of key or candidate window,
  passthrough targets with `countTokensPath` call provider `count_tokens`
  once per candidate before the message call (same bearer/headers/body as the
  message attempt): exact > key limit → 413 abort; exact > candidate window →
  skip candidate (all skipped → 413); count transport/upstream failure → warn
  + estimate fallback (auth/429 surfaces through the normal message attempt
  and failover). R12 triggers on the post-optimizer preview estimate; prod runs
  the optimizer off. **Error contract (R14–R16)**: every non-2xx upstream
  status reaches the client unchanged with message `Upstream <status>` (raw
  upstream body never in the client body); a final context-too-long 400 after
  failover exhaustion becomes 413 `request_too_large` preserving upstream
  wording (original `UpstreamError` kept as `cause` so opt-in upstream-error
  capture still records the raw body); final transport failures are typed —
  timeout → 504 `api_error` `Upstream timeout (upstream_timeout)`,
  unreachable → 502 `api_error` `Upstream unreachable (upstream_unreachable)`
  (`classifyTransportFailure` walks the cause chain; client abort stays 499);
  all-keys-in-cooldown answers 429 + `Retry-After` (ceil seconds to earliest
  reinstatement). **Served-model header (R22)**: successful `/v1/messages`
  and `/api/chat` responses carry `x-ccpp-served-model: <served canonical
  id>` (post-failover candidate; streaming-safe; never on errors).
  The serving key's LABEL is logged + stored in
  `TurnRecord.servingKeyLabel` — never the key value. `servingChangePing`
  (config, default off) additionally emits a terminal BEL + marked warn line
  when the serving account CHANGES across requests (failover/cooldown
  reinstatement/provider shift), exposes `servingAccount` on /status.json,
  and pairs with the host-side `bun run cli ping [sound]` watcher (afplay on
  macOS) that plays a real sound on the default audio device on change.
- **Usage semantics on the mantle path:** OpenAI-wire `prompt_tokens` INCLUDES
  the cached subset; the Anthropic face reports `input_tokens` EXCLUDING cached
  reads (subtracted at the emitter, streaming and JSON alike). Converse /
  passthrough are already exclusive and unchanged.
- **Reasoning-effort controls:** the inbound proxy extension
  `ccpp_reasoning_effort` (full ladder `minimal|low|medium|high|xhigh|max`;
  invalid values rejected 400, never silently ignored) is never forwarded
  as-is. External providers use their resolved `reasoning` capability
  (`src/effort.ts`: explicit provider `reasoning` block, else legacy
  `passthroughOutputConfig` / `zaiWire` flags, else `wire: "none"`):
  `anthropic_reasoning_effort` (DeepSeek anthropic wire) emits top-level
  `reasoning_effort` via the map minimal→low, low→low, medium→high,
  high→high, xhigh→max, max→max, passes `thinking` verbatim, and removes
  `output_config` + `ccpp_reasoning_effort`; `output_config` keeps other
  fields, map identity low..max with minimal→low, and `thinkingDisabled:
  "to-low"` (legacy `mapThinkingDisabledToLow`) rewrites
  `thinking:{type:"disabled"}` to `output_config.effort:"low"` unless an
  explicit effort exists; `openai_reasoning_effort` (z.ai `zaiWire`) maps
  with the same DeepSeek map onto OpenAI `reasoning_effort`
  (`reasoningEffortModels` gating and preserved-thinking/disabled policy
  unchanged); `wire: "none"` rejects explicit `ccpp_reasoning_effort` or a
  valid-ladder `output_config.effort` with 400 naming the provider while
  `output_config` non-effort fields keep stripping. Precedence: client
  `output_config.effort` > `ccpp_reasoning_effort` > thinking-disabled
  `to-low` rewrite > inbound-key `defaultEffort` > provider
  `reasoning.defaultEffort` (legacy `defaultOutputConfigEffort`).
  Bedrock targets (Paths C/P/M) keep native field behavior and reject
  `ccpp_reasoning_effort` with 400 everywhere.
- **Clone providers (`cloneOf`):** an external provider may set
  `cloneOf: "<base>"` to inherit transport/credential/capability fields from a
  base external provider (base must exist, not be bedrock, not itself a clone;
  only `reasoning` and display `name` may be overridden). A clone shares the
  base's credential-pool object and uses `credentialScope = cloneOf ?? provider`
  for cooldown/quota/account-scoped/serving-account state, so a 429 benches all
  clones of the same account; discovery fetches once per base and maps models
  under base + clone ids (`/v1/models`, `/v1/tiers` include clone canonical
  ids). Serialization emits only `{cloneOf, name?, reasoning?}`; external
  provider keys and `cloneOf` targets must match `^[a-zA-Z0-9_-]+$`.
- **Token optimization (`tokenOptimization` config block, opt-in, default
  off):** threshold-triggered deterministic context pruning
  (`src/paths/context-optimizer.ts`) on the message path only (never
  `count_tokens`; turn capture still records the original). Below
  `compactAboveTokens` (the ONE shared calibrated estimate
  `estimateInputTokensFromBytes`: `ceil(JSON bytes / 2) × 1.1` — 2
  bytes/token measured on production JSON/code/base64 traffic, +10% margin,
  so the threshold fires ~10% early in real tokens; the default 150k ≈ 273 KB
  of JSON) the body is forwarded untouched so the ~200k-token prompt-cache
  prefix stays stable. Above it: old assistant turns (all but the last
  `keepRecentAssistantTurns`) lose `thinking`/`redacted_thinking` blocks, and
  oversized old `tool_result` contents are replaced by a deterministic
  `[ccpp-pruned <bytes> bytes sha256:<8>]` head+tail placeholder (string or
  text-block-array shape preserved; tool_use pairing never touched; idempotent).
  Per-turn telemetry (the SERVING attempt's arm/triggered/byte sizes/block
  counts) is persisted in the `turn_optimizer` table (a NEW table, no column
  migration; a row only while enabled — disabled writes nothing), exposed via
  `LogStore.getTurnOptimizer` and the additive `optimizer` member of
  `/api/logs/analytics`. **A/B experiment** (`experimentActiveWeight` /
  `experimentControlWeight`, non-negative ints; absent = no experiment): the
  arm for `(scope "token-optimizer", sessionId)` is the same keyed HMAC bucket
  as the tier experiments (`selectOptimizerArm`); `active` runs the optimizer,
  `control` forwards the ORIGINAL body and records `triggered: false`. No
  session id → active; a zero weight never arms; all-zero weights warn at load
  and fall back to active; set-while-disabled warns at load.
- **Discovery always uses bearer.** External-provider `/models` discovery sends
  `Authorization: Bearer` regardless of the provider's message-path `auth` —
  some providers reject `x-api-key` on `/models` (`401`), but the OpenAI
  `/models` convention is bearer, which all providers accept. Discovery walks
  the credential pool (advances on 401/403), so a dead primary key can't blank
  the catalog.
- **Host templating** (for workspace/regional domains, e.g. Alibaba): a provider
  may set `hostTemplate` (`{workspaceId}`/`{region}` placeholders) + `workspaceId`
  + `region` + `basePath` instead of a flat `baseUrl`; `externalProviderOrigin()`
  builds the origin.
- **z.ai openai wire (`zaiWire` provider block):** a `type: "openai"` z.ai
  provider may set `zaiWire` with model-regex lists (`forcedThinkingModels`,
  `reasoningEffortModels`) — the model families are operator-side research in
  config, never source. Ported from the chimera-employee llm-router
  (live-verified there 2026-10-10), the mantle translator then: replays
  assistant `thinking` blocks as `reasoning_content` and always sends
  `thinking:{type:"enabled",clear_thinking:false}` (Preserved Thinking
  activation — the standard endpoint ships it OFF); forwards a `disabled`
  request only on optional-thinking models (dropped + logged-once on forced
  families); maps an inbound `ccpp_reasoning_effort` ladder value
  (minimal→low, low→low, medium→high, high→high, xhigh→max, max→max) onto
  `reasoning_effort`; forwards
  a sanitized `request_id` (6–64 chars `[A-Za-z0-9_-]`, echoed to the client
  as `x-ccpp-upstream-request-id`); REQUIRES inbound `max_tokens` (z.ai
  defaults a missing field to 65,536 output tokens); and classifies abnormal
  in-stream termination finish_reasons into typed Anthropic errors
  (network_error→`api_error`, sensitive→`invalid_request_error`,
  model_context_window_exceeded→`request_too_large`) — typed SSE error event
  (streaming) / 502 UpstreamError with the raw body (JSON).

Per-provider, verified live:

| Provider | `type` | Auth | Endpoint | `count_tokens` | Discovery | Notes |
|---|---|---|---|---|---|---|
| DeepSeek | anthropic | x-api-key | `api.deepseek.com/anthropic` | ✅ | `api.deepseek.com/v1/models` | Single global endpoint. Native id `deepseek-flash` verified 2026-12-29 (`/v1/models` + live effort probes); anthropic wire accepts top-level `reasoning_effort` mapped via `reasoning: { wire: "anthropic_reasoning_effort" }` (minimal→low, low→low, medium→high, high→high, xhigh→max, max→max), `thinking` enabled/disabled passed through, `output_config` removed. A raw client-supplied `reasoning_effort` on this wire is stripped from the body and never forwarded as-is; `reasoning_effort` is re-emitted only from validated effort controls (precedence client `output_config.effort` > `ccpp_reasoning_effort` > thinking-disabled rewrite > key/provider defaults), and dropped entirely when no control supplies one. Live effort fixtures in `tests/fixtures/deepseek-effort-*.json`. |
| z.ai / GLM | anthropic | bearer | `api.z.ai/api/anthropic` | ✅ | `api.z.ai/api/paas/v4/models` | Documented Claude-Code endpoint (docs.z.ai devpack). The native Anthropic wire accepts top-level `reasoning_effort` (live-probed 2026-12-30 -> 200; use `reasoning: { wire: "anthropic_reasoning_effort" }` so Claude Code's `output_config.effort` is mapped, not rejected 400). Coding plan: glm-5.3 + glm-5.3-flash only; quota = 5h window + weekly; 429 error codes 1302/1305/1308/1310/1311/1313/1113 (reset stamps parsed; 1313 Fair-Usage is account-scoped); 1261 = context-length 400; public rate-limits page removed (console-only). Set `accountScoped: true` for single-account pools. OpenAI wire: see the `zaiWire` bullet above (Preserved Thinking, effort, request_id, stream-error finish_reasons, inclusive prompt_tokens). |
| Gemini | openai | bearer | `generativelanguage.googleapis.com/v1beta/openai` | ❌ | `.../v1beta/openai/models` | Discovery returns `models/gemini-…`; the `models/` prefix is stripped. |
| Alibaba / Qwen | anthropic | x-api-key | `dashscope-intl.aliyuncs.com/apps/anthropic` | ✅ | `.../compatible-mode/v1/models` | Host-templated; EU (Frankfurt) by default. |
| EUrouter | openai | bearer | `api.eurouter.ai/v1` | ❌ | `.../v1/models` | EU data-residency router (not openrouter.ai). |
| Meta (Model API) | anthropic | x-api-key | `api.meta.ai` | ✅ | `api.meta.ai/v1/models` | Dashboard dev.meta.ai; keys start `LLM_…` and belong to `api.meta.ai` (NOT `api.llama.com` — that rejects them 401). Anthropic-Messages-compatible (passthrough path P): returns `redacted_thinking` + `text` blocks, native Anthropic SSE, `/v1/messages/count_tokens` works. Models are `muse-*` (e.g. `muse-spark-1.3`, `muse-ember-1.1`); `count_tokens` verified. **`output_config` accepted** (opt-in `passthroughOutputConfig`; everyone else keeps stripping it): `output_config.effort` `low..max` on the Messages surface (`minimal` is rejected there), default `max` for Ember/Wonder, `high` for Spark. `thinking:{type:"disabled"}` → 400 `reasoning_effort 'none' is not supported` (logged with `upstreamErrorClass=reasoning_disabled_unsupported`; opt-in `mapThinkingDisabledToLow` rewrites it to `output_config.effort:"low"`). **Server `web_search` tool**: bare `web_search_20250305` works (200 + `server_tool_use`), but fields `max_uses` (400 `web_search field 'max_uses' is not supported`), `allowed_domains`, and `blocked_domains` (400 `tools[0] did not match any supported type`) are rejected — `user_location`/`citations` are accepted; opt-in `sanitizeUnsupportedServerTools` strips those three fields. `web_fetch_*` server tools are rejected in every probed shape, so the same flag drops them (client-side WebFetch custom tool unaffected). |
| Mistral | openai | bearer | `api.mistral.ai/v1` | ❌ | `.../v1/models` | OpenAI-compatible. |
| Moonshot / Kimi | anthropic | bearer | `api.moonshot.ai/anthropic` | ❌ | `api.moonshot.ai/v1/models` | Returns `thinking` blocks. |

**Meta / Ember are blocked by policy (R2/H2):** the facts above are kept for
reference only — the shipped example and `deploy/config.jsonc` carry no `meta`
provider and block `meta.*` / `*muse-ember*` via `blockedModels`.

**Verified context-window values (`contextWindows`, declaration/example):**
research 2026-12-30 from official provider docs; unverified families carry no
rule (never invent a window).

- DeepSeek: `^deepseek-` → 600000 (declared operator limit, not provider docs).
- z.ai GLM: `^glm-5\\.(2|3|4)` → 1,000,000 input tokens (GLM-5.4 / 5.3 /
  5.3-flash / 5.2 each documented as "1M", 128K output) —
  <https://docs.z.ai/guides/llm/glm-5.4>, `/glm-5.3`, `/glm-5.3-flash`,
  `/glm-5.2`.
- EUrouter: `^kimi-k3` → 1,048,576 (kimi-k3 / kimi-k3.1-pro `context_length`
  1048576), `^kimi-k2` → 262,144 — official model metadata at
  <https://api.eurouter.ai/v1/models>.
- Gemini: `^gemini-(4-(carbon|neon)|helium|2\\.0-flash)` → 1,000,000 (1M),
  `^gemini-live-1` → 128,000 (128K), `^gemini-4-live-translate` → 16,000 (16K)
  — <https://aistudio.google.com/docs/models>. Other families (2.5/3/etc.)
  have no documented figure on that page, so no rule is set.
- Mistral: `^mistral-5-(0-)?flash$` → 1,000,000 (1M),
  `^mistral-large-4` → 1,000,000 (1M), `^mistral-large-(3|2512)` → 256,000
  (256K), `^mistral-medium-(3\\.1|2508)` → 128,000 (128K) — official model
  pages <https://docs.mistral.ai/models/mistral-large-4-0>,
  `/mistral-5-flash`, `/mistral-large-3-25-12`,
  `/mistral-medium-3-1-25-08`.

### Security & configuration

- **`${ENV}` preserved on UI save.** `saveConfig` restores `${VAR}` references
  for secret fields (exact-match for credentials/workspaceId/keys;
  embedded-restore for URLs) so a save never bakes a resolved secret into
  `config.local.jsonc`. `GET /api/config` still returns resolved values for
  display only.
- **LAN-only bind.** The container listens on `0.0.0.0` (all listeners)
  internally, but the host publishes the three ports **only** on `${BIND_IP}` (LAN
  IPv4) + `127.0.0.1` — never `0.0.0.0` host-side. Compose requires `BIND_IP`; the Bun CLI
  auto-derives it (RFC-1918, physical interface, excluding VPN/virtual NICs)
  and writes it to `.env`. In `--local` mode it becomes the server `HOST`
  bind. This keeps the service off VPN/public interfaces at the network layer.
- **Split listeners, admin key, TLS.** Inference listener (`PORT` env,
  default `server.port` 8787) serves ONLY `POST /v1/messages`,
  `POST /v1/messages/count_tokens`, `GET /v1/models`, `GET /v1/tiers`
  (inference keys), and public `HEAD|GET /api/hello`. Admin listener
  (`ADMIN_PORT` env, default `admin.port` 8788; optional `host`) serves the
  management surface (`/`, `/status`, `/config`, `/logs`, `/providers`,
  `/chat`, `/status.json`, `/api/config*`, `/api/providers/status`,
  `/api/logs/*`, `/api/chat`, `/metrics`, `/api/hello`) authenticated with
  `config.admin.keys` ONLY (`authenticateAdmin`); inference keys never
  authorize management and admin keys never authorize inference.
  `/status.json` and `/v1/models` are no longer public on any listener. No
  `admin` block → no admin listener and all admin routes 404. TLS
  (`server.tls`, optionally overridden by `admin.tls`) is required for any
  non-loopback admin bind; without TLS the admin listener is loopback-only
  (non-loopback binds are downgraded to `127.0.0.1` with a warning).
  **Dual-listener inference (`server.tlsPort`, explicit Owner decision
  2026-12-30):** hard rule R25 (TLS on every listener) has one explicitly
  Owner-accepted exception: the production declaration sets
  `server.tlsPort: 8789` alongside `server.tls`, so 8789 serves HTTPS for
  swarm clients while `server.port` 8787 serves the SAME inference handler
  over plain HTTP so the home `~/.claude/settings.json` stays unchanged
  (`http://192.168.1.90:8787`). A startup warning names the plain-HTTP
  host:port (LAN plaintext when non-loopback); admin remains HTTPS on 8788.
  Swarm clients MUST use `https://192.168.1.90:8789` (+ CA trust).
- **Prompt caching.** Provider-native prompt caching needs no code: the
  passthrough path forwards `cache_control` markers verbatim, and OpenAI-type
  providers cache automatically. Gateway-side semantic response caching is
  intentionally not implemented (leakage risk, low hit rate for coding).

### Threat model (operator-trust boundary)

The management surface on the ADMIN listener (`/status.json`, `/api/config*`,
`/api/providers/status`, `/api/logs/*`, `/api/chat`, `/metrics`, and the
`/config`/`/providers`/`/logs`/`/chat` HTML shells' API calls) is gated behind
the ADMIN key (`authenticateAdmin` against `config.admin.keys`); `POST
/api/config` and `POST /api/chat` additionally require the CSRF header +
same-origin `Origin`. Inference keys only authorize the inference listener
(`/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, `/v1/tiers`) and
never authorize management; admin keys never authorize inference. HTML shells
are public markup carrying no secret or live snapshot (the `/` page seeds an
empty snapshot and refreshes via `window.adminFetch`). Within the admin gate,
two exposures are **accepted by design** — the holder of a valid admin key is
treated as a trusted operator. Both are called out here so they are not
mistaken for defects:

1. **`GET /api/config` returns fully-resolved secrets to any valid ADMIN-key
   holder.** The response includes the resolved Bedrock credential,
   external-provider API keys, and the inbound/admin keys themselves in
   cleartext — this is intentional so the operator can view/edit the keys they
   manage (reveal-on-demand in the UI; `${ENV}` form is restored on save so
   resolved values are never persisted to `config.local.jsonc`). The
   short-lived minted SigV4 dev token is the one exception: `describeAuth`
   returns metadata only (mode/region/expiry/awsPresent), never the token,
   since it is regenerable. **Blast radius:** a single leaked admin key lets an
   attacker enumerate *every* other configured key/provider secret; treat it
   as the highest-value credential and rotate the keys (`bun run cli setup
   --rotate`) if exposure is suspected. A leaked inference key does NOT grant
   management access — it only authorizes inference within its configured
   limits. If operators are *not* trusted, mask secrets in the GET response
   (last-4) instead of returning resolved values — this is deliberately not
   done today.

2. **Authenticated config-write can send a provider credential to an
   operator-chosen PUBLIC HTTPS host.** An authenticated operator can
   `POST /api/config` setting an external provider's `modelsUrl` / `baseUrl` to
   an arbitrary host; runtime discovery then fetches that URL **with a Bearer
   credential attached**, and message-path handlers fetch derived paths.
   `isSecureExternalUrl` enforces `https://` (with an explicit localhost/loopback
   dev exception), and `assertSafeExternalOrigin` rejects literal
   private/link-local/loopback/metadata hosts (RFC-1918, `169.254.169.254`,
   `fe80::`/`fc00::`, IPv4-mapped IPv6) at config validation and again at
   route/discovery time; `localhost`/`127.0.0.0/8`/`::1` literals are permitted
   for local dev, and DNS-based rebinding to an internal address is out of scope
   for the config-time check. Internal IP literals are therefore blocked today
   (Wave-1 SEC-9), but a public host is still trusted operator config — inherent
   to a *configurable* proxy and admin-gated. If operators are untrusted, add an
   egress allow/deny list (and DNS-resolution checks) for discovery + message
   fetches — deliberately not done today, as the operator is trusted and the LAN
   bind limits reachability.

3. **Trust-preserving system-hoisting (SEC-5).** The IR-path normalizer
   (`normalize.ts`, Paths C/M only — Path P relays verbatim) hoists a
   `role: "system"` message into the top-level system prompt **only when it
   appears before the first user turn**. A `role: "system"` message that arrives
   *after* the conversation has started (e.g. an injected mid-conversation
   `<system-reminder>`) is **not** elevated to system-prompt trust — it is
   demoted to a `user` turn so its text is still delivered but attributed to the
   conversation, not the authoritative system prompt (OWASP LLM01 mitigation).
   This depends on TC4's same-role merge: a demoted trailing system message can
   produce consecutive user turns, which the Converse mapper coalesces
   (live-verified: Bedrock Converse accepts the merged result 200 OK).

### Token generation (dev/testing)

A short-lived Bedrock API key is a SigV4-presigned `CallWithBearerToken`
request, base64-encoded and prefixed `bedrock-api-key-`. Implemented in
`src/auth/bedrock-token.ts` via `aws4fetch`. Production uses a long-term key from
config; the proxy never needs to mint keys in production.

### When adding a provider

1. Add the provider entry under `config.providers` with its credential + hosts
   (or a `modelsUrl` discovery endpoint for an external provider).
2. Add discovery (or a static capability source) — still no hardcoded model IDs.
3. Add routing in `src/router.ts` and, if a new path is needed, a translation
   handler under `src/paths/`.
4. Add tests (live where possible), and record verified specifics in this file's
   "Verified provider facts" table.

## Steering

See [Steering](.ktools/steering/) for project guidelines.
