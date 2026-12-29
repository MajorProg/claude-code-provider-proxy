# Swarm Requirements R1–R26 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the swarm requirements R1–R26 (routing/blocklist, reasoning effort, limits, error contract, telemetry, admin/TLS/secrets, declaration/ops) in six layered milestones and one production rollout to `.90`.

**Architecture:** Additive config schema and new focused modules (`src/secrets.ts`, `src/model/blocklist.ts`, `src/effort.ts`, `src/tls.ts`, `src/version.ts`, `src/logging/request-metadata.ts`), a split inference/admin listener with separate credentials and native TLS, a shared reasoning-control preprocessor, an always-on response observer that writes a content-free metadata row through the existing writer, and a secret-free `deploy/config.jsonc` mirrored to `.90`.

**Tech Stack:** Bun 1.4.5, strict TypeScript 7, Biome 2.5.14, bun:test, bun:sqlite, zstd, Prometheus text exposition, Docker/Compose (NAS).

**Spec:** `docs/superpowers/specs/2026-12-29-swarm-requirements-design.md` (revised per swarm comment `docs/superpowers/specs/2026-12-29-swarm-requirements-swarm-comment.md`, findings #1084–#1092; owner decision H4: ccpp agent builds/deploys only after green DoD, independent review of the delta, and the Owner's explicit go while the Owner is present).

## Global Constraints

- DoD for every task/milestone: `bun run format && bun run typecheck && bun run lint && bun run test:coverage` exits 0; 100 % line + function coverage per `src/` file (existing allowlist self-check stays green; no new masks unless the branch is provably unreachable and justified).
- No hardcoded model IDs in `src/`; no secrets in logs, errors, commits, or test fixtures; fixtures are real captured responses (or minimal status-only objects for classification tests) per AGENTS.md rule 1; test private keys are generated at test runtime, never committed.
- Meta/Ember must never be routable: `blockedModels` enforces it; existing tier ids `virtual.anthropic.global.{opus-like,sonnet-like,haiku-like,fable-like}` stay addressable. R2 acceptance checks are structured (parse config; exclude the `blockedModels` field) — never a text grep for `meta`.
- Tests and live probes use DeepSeek flash only; every other model needs the Owner's personal approval (2026-12-29 constraint).
- Secrets are read from files at call time (mode owner-only, 0400/0600) via `${NAME_FILE}` / `keyFile`; `serializeConfig` preserves refs; legacy `${VAR}` secrets work with a warning. Log dirs are 0700 and log files 0600.
- Inference keys never authorize management; admin listener requires TLS unless loopback-only; admin port default 8788, inference 8787.
- `.90` is production: no build/deploy/config/secret change on `.90` before the H4 gate (green DoD, independent review of implementation delta, swarm-side readiness, explicit Owner go with Owner present). No swarm role builds or rolls out ccpp; ccpp runs on `.90` only.
- Each milestone is a branch `feat/mN-<slug>` off `main`, merged to `main` only after green DoD + independent review subagent; one deploy note entry per milestone in `docs/deploy-notes.md`. Leave only `main` at the end. Generated docs have no generator: update AGENTS.md, docs/VIRTUAL_MODELS.md and affected `docs/*.md` by hand in each milestone that changes the surface, and record the deviation in the deploy note (#1090).

## Review Focus

1. Explicit effort control (`ccpp_reasoning_effort` or `output_config.effort`) sent to a provider whose `wire` cannot honor it → must be a clear 400, never a silent strip; requests without effort fields must keep working. (Task 3.2/3.3 tests.)
2. Secret rotation/failure at call time → inbound key file missing/loose bits gives 401; provider credential file missing/loose bits makes the entry unusable with no upstream fetch/cooldown entry; rotated file content is picked up without restart. (Task 1.1/1.2 tests.)
3. Streaming/metadata observer → no buffering, no alteration of the client stream, no double counting of metrics, correct behavior on client disconnect and mid-stream errors, metadata still written with all capture modules off. (Task 5.3 tests.)
4. Limit boundaries → estimate exactly equal to a key/provider limit is allowed, +1 token rejected 413; key limit uses raw inbound estimate before optimizer, provider guard uses post-optimizer preview; upstream context-too-long 400 maps to 413 after failover exhaustion. (Task 4.1/4.2/4.3 tests.)
5. Listener split + reload → inference key rejected on admin routes and vice versa; unauthenticated `/status.json` and `/v1/models` rejected; admin without TLS downgrades to loopback only; reloading listener topology logs restart-required and keeps current listeners serving. (Task 2.3/2.4 tests.)

---

## Milestone 1 — Config & secrets foundation (R24, R11 schema, R2, R13)

Branch: `feat/m1-config-secrets`.

### Task 1.1: `src/secrets.ts` — secret refs with call-time file reads

**Files:**
- Create: `src/secrets.ts`
- Create: `tests/secrets.test.ts`

**Interfaces:**
- Produces:
  - `type SecretRef = { kind: "literal"; value: string } | { kind: "env"; envVar: string } | { kind: "file"; envVar: string };`
  - `type SecretInput = string | SecretRef;`
  - `const FILE_REF_SENTINEL = "\u0000ccpp-file:"` (marker used by config interpolation)
  - `function parseSecretInput(raw: string): SecretRef` (sentinel `${NAME_FILE}` marker → file ref; plain string → literal; rejects embedded markers)
  - `function readSecret(ref: SecretInput, env?: Record<string, string | undefined>): { value: string | null; error?: "missing-env" | "missing-file" | "bad-mode" | "read-error" }` (file path from `env[envVar]`; trailing `\r\n` stripped; mode check `(stat.mode & 0o077) === 0`; reads synchronously each call, no cache)
  - `function secretEnvRef(ref: SecretInput): string | undefined` (returns `${VAR}` / `${VAR_FILE}` for serialization)
  - `function isSecretSet(ref: SecretInput, env?): boolean` (resolved non-empty and not placeholder)
  - `function resolveSecret(ref: SecretInput, env?): string` (returns value or `""`; logs rate-limited `secret_read_failed` warn once per (envVar, error))

- [ ] **Step 1: Write failing tests** in `tests/secrets.test.ts`: file ref reads trimmed content; rewrite of file between two `readSecret` calls yields new value; mode `0644` returns `{value:null, error:"bad-mode"}`; `0400` accepted; missing env/file errors; literal/env refs; `parseSecretInput` round-trips sentinel; `secretEnvRef` returns `${NAME_FILE}` / `${VAR}` / undefined for literal.
- [ ] **Step 2: Run** `bun test tests/secrets.test.ts` — expect module-not-found failure.
- [ ] **Step 3: Implement** `src/secrets.ts` per the interfaces (use `statSync`/`readFileSync` from `node:fs`; no caching; `env ?? process.env`).
- [ ] **Step 4: Run** `bun test tests/secrets.test.ts` — PASS.
- [ ] **Step 5: Commit** `git add src/secrets.ts tests/secrets.test.ts && git commit -m "feat: secret refs with call-time file reads"`.

### Task 1.2: Config interpolation with tracked secret markers + inbound key objects

**Files:**
- Modify: `src/config.ts`
- Modify: `src/auth/inbound.ts`
- Modify: `src/server.ts` (auth call sites)
- Modify: `tests/config-interpolation.test.ts`, `tests/inbound-auth.test.ts`, `tests/config-serialize.test.ts`, plus any test constructing `inboundAuth: { keys: ["..."] }` stays valid via legacy-string normalization.

**Interfaces:**
- `interpolateEnvTracked(text, env, missing): { text: string; table: MarkerEntry[] }` where `MarkerEntry = { name: string; resolved: string; isFile: boolean }`; `${NAME_FILE}` (name ends `_FILE`) is NOT resolved to its value: it becomes sentinel token `\u0000ccpp-file:NAME_FILE\u0000`; ordinary `${NAME}` becomes `\u0000ccpp-env:<index>\u0000`; unset bare vars still add to `missing` and resolve empty.
- `decodeMarkers(s: string, table): string` resolves ordinary markers (used for all non-secret string fields, URLs, paths); `parseSecretField(s: string, table): SecretInput` turns a single file/env marker into a `SecretRef`, plain text into literal, rejects mixed marker+text.
- `loadConfig`/`configFromText` use tracked interpolation; `validateConfig` accepts raw plain strings (tests) as literals.
- `InboundKeyEntry`/`InboundAuthConfig` as spec §1.2; raw strings normalized with derived label `key-<sha256(secret).slice(0,8)>`; object form requires `label` unique + exactly one of `key`/`keyFile`; `keyFile` path via `decodeMarkers` (literal path or `${PATH_VAR}`); `contextWindowTokens`/`maxOutputTokens` positive ints; `defaultEffort` typed via a new `src/effort.ts` that this task creates with only `ReasoningEffort` + `REASONING_EFFORT_LADDER` (Task 3.1 extends the module).
- `authenticateInbound(headers: HeaderReader, keys: readonly InboundKeyEntry[]): InboundKeyEntry` resolves each key via `readSecret` at request time, constant-time compares all, returns matched entry, throws `UnauthorizedError` otherwise; a read error counts as no-match.
- Provider/bedrock fields `credential` become `SecretInput`; `CredentialPoolEntry.credential: SecretInput`; add `credentialFile` accepted in pool entries and flat provider block (`{credentialFile: "..."}` → file ref), serialized back as `credentialFile` when kind file and raw came from that field or `${NAME_FILE}` ref otherwise.
- `validateInboundAuth` filters empty/placeholder resolved-literal entries (env/file refs stay; file read errors are runtime not load); if none remain, mint ephemeral labeled entry `{label:"ephemeral", secret:{kind:"literal", value: generated}}`; `ephemeralKey` marker preserved.
- `serializeConfig` writes back `${NAME_FILE}`/`${VAR}` refs from SecretRefs and the original string/object key shape (legacy string entries without extras stay strings).
- `loadWarnings`: add `legacy_env_secret:<VAR>` for plain `${VAR}` secret refs and `secret_env_missing:<VAR>` for unset `*_FILE` vars.

- [ ] **Step 1: Write failing tests**: config with `inboundAuth.keys` objects (`label`, `keyFile`, limits, defaultEffort) validates; duplicate/missing-label/both-key-and-keyFile fail fast; legacy strings still load with derived labels; `${PROVIDER_KEY_FILE}` in `credential` produces file ref and serialization round-trips `${PROVIDER_KEY_FILE}`; `${PROVIDER_KEY}` emits `legacy_env_secret` warning and still resolves at call time; `authenticateInbound` returns matched entry and reads file each call (rewrite file → old key rejected, new accepted); serialization of key objects preserves limits/refs.
- [ ] **Step 2: Run** `bun test tests/config-interpolation.test.ts tests/inbound-auth.test.ts tests/config-serialize.test.ts` — expect failures.
- [ ] **Step 3: Implement** tracked interpolation + validation + serialization + auth; update every `authenticateInbound(...)` call and `config.inboundAuth.keys` consumer (`src/server.ts`, `src/router.ts`, `src/model/catalog.ts`, `src/auth/bedrock-mode.ts`, `src/auth/token-provider.ts`, `src/failover.ts`, `src/http/upstream.ts`) to resolve `SecretInput` via `resolveSecret` at call time; `isCredentialSet` resolves at call time.
- [ ] **Step 4: Run** the three test files plus `bun run typecheck` — PASS. Run full `bun run test:coverage` and update coverage allowlist lines only if exact shifted allowlist lines need regeneration (script-driven like prior audit; no semantic masks).
- [ ] **Step 5: Commit** `git add -A && git commit -m "feat: inbound key objects and call-time secret refs in config"`.

### Task 1.3: `blockedModels` glob enforcement (R2)

**Files:**
- Create: `src/model/blocklist.ts`
- Modify: `src/config.ts`, `src/router.ts`, `src/server.ts` (models list), `src/model/catalog.ts` (listing filter)
- Create: `tests/blocklist.test.ts`; extend `tests/router.test.ts`, `tests/config.test.ts`.

**Interfaces:**
- `function compileModelBlocklist(globs: readonly string[]): (canonicalId: string) => boolean`; glob `*`/`?`, anchored full-string match, pattern length ≤ 256 (fails validation otherwise), case-sensitive; compiled cache on frozen array.
- `ProxyConfig.blockedModels?: readonly string[]`.
- `route()`/`routeCandidates()` throw `ModelNotFoundError('Model "<id>" is blocked by configuration')` for blocked canonical ids; `virtualTierStatuses` filters blocked candidates into `reasons` with `"blocked by policy"`; `handleModelsList` omits blocked models and blocked tier candidates; config load warnings: `blockedModels: virtualModels["<tier>"] references blocked "<id>"` and `blockedModels matches provider "<id>"`.
- Hook into config validation: array of non-empty strings, ≤ 256 chars each; compile failure message `config.blockedModels[...]`.

- [ ] **Step 1: Write failing tests**: `blockedModels: ["meta.*", "*muse-ember*"]` blocks `meta.anthropic.global.muse-ember-1.1`; `?` single-char; direct route throws 404 `ModelNotFoundError`; tier candidate blocked → omitted from `/v1/models` and `/v1/tiers` status reasons; non-matching model unaffected; invalid type fails fast; load warning for tier reference.
- [ ] **Step 2: Run** tests — fail.
- [ ] **Step 3: Implement** blocklist module + wiring in router/status/models/config warnings.
- [ ] **Step 4: Run** targeted tests then full DoD.
- [ ] **Step 5: Commit** `git add ... && git commit -m "feat: blockedModels canonical-id blocklist"`.

### Task 1.4: R13 doc fix + deploy notes scaffold

**Files:**
- Modify: `config.example.jsonc` (line 95 comment `/4` → `/ 2`; add commented `blockedModels` documentation)
- Create: `docs/deploy-notes.md` (header + dated entries for M1..)
- Test: `tests/config-example.test.ts` (new; assert example parses and contains no `/ 4` estimate comment; assert `blockedModels` doc present)

- [ ] **Step 1:** Write failing test; [ ] **Step 2:** run to fail; [ ] **Step 3:** edit comment + create deploy notes with M1 entry; [ ] **Step 4:** run DoD; [ ] **Step 5:** commit; open milestone branch, run independent review subagent, merge to `main` (PR/ff), delete branch.

---

## Milestone 2 — Admin listener, TLS, version (R23, R25, R26 version/health, R3)

Branch: `feat/m2-admin-tls`.

### Task 2.1: `src/version.ts` + `--version` + `/api/hello` JSON

**Files:** Create `src/version.ts`, `tests/version.test.ts`; modify `src/cli/index.ts`, `src/server.ts`, `Dockerfile`, `package.json` (version `0.2.0`).

**Interfaces:**
- `export const VERSION: string` (from `package.json` import) and `export function commitSha(env?): string` (`CCPP_COMMIT` env, else cached `git rev-parse --short HEAD` via `Bun.spawnSync`, else `"unknown"`).
- `GET /api/hello` → JSON `{status:"ok", version, commit}`; `HEAD /api/hello` → 204 unchanged.
- CLI: `ccpp --version` / `ccpp version` prints `ccpp <version> (<commit>)`; help lists it.
- Tests: CLI output; GET body; HEAD status; commit env override.

### Task 2.2: `server.tls` + `admin` config + TLS loader

**Files:** Create `src/tls.ts`, `tests/helpers/tls-fixture.ts` (generates an ephemeral self-signed cert/key into a temp dir via `openssl` with chmod 0600 — no committed private-key fixture), `tests/tls.test.ts`; modify `src/config.ts`, `tests/config.test.ts`.

**Interfaces:**
- `interface TlsConfig { certFile: string; keyFile: string }` on `server.tls` and `admin.tls`; admin: `{ port: number; host?: string; tls?: TlsConfig; keys: readonly AdminKeyEntry[] }` where `AdminKeyEntry = { label: string; secret: SecretInput }` (same key/keyFile parsing as inbound entries, no limits/defaultEffort).
- Validation: port 1..65535; admin requires ≥1 usable key entry; `tls` requires non-empty `certFile`/`keyFile`; serialization round-trips.
- `src/tls.ts`: `loadTlsMaterial(cfg: TlsConfig): { cert: string; key: string }` reads both files at startup (path decoded, key mode owner-only via secrets rule); throws `ConfigError` with actionable message on missing/unreadable/bad-mode.
- Test helper runs `openssl req -x509 -newkey rsa:2048 -nodes ...` per test temp dir (CI ubuntu + local mac have openssl), returns `{certFile, keyFile}` with key chmod 0600; tests use the helper, no `tests/fixtures/tls` key files.
- [ ] **Steps:** write failing config/tls tests → run to fail → implement `src/tls.ts` + config validation/serialization → run targeted tests pass → full DoD → commit.

### Task 2.3: Split route tables, admin auth, tier endpoint, CLI/UI updates

**Files:** Modify `src/server.ts`, `src/http/shell.ts`, `src/auth/inbound.ts`, `src/cli/index.ts`, `src/cli/env.ts`, `tests/*` (management-auth, server-auth-error-paths, http-pages-coverage, cli-index, etc.).

**Interfaces:**
- `type Surface = "inference" | "admin"`; `createFetchHandler(getRuntime, reloadRuntime, surface: Surface)`.
- `INFERENCE_ROUTES`: `POST /v1/messages`, `POST /v1/messages/count_tokens`, `GET /v1/models` (requires inference key via `authenticateInbound`, returns `{data:[{id, aliasOf?, candidates?, available?, reasons?}]}`), `GET /v1/tiers` (inference key; `{tiers:[{name,candidates,available,resolution,reasons}]}`), `HEAD|GET /api/hello` public; all other paths 404.
- `ADMIN_ROUTES`: HTML shells (`/`, `/providers`, `/logs`, `/config`, `/chat` when enabled), `/status.json`, `/api/config*`, `/api/providers/status`, `/api/logs/*`, `/api/chat`, `/metrics`, plus `/api/hello`; `requiresAuth` uses `authenticateAdmin(req, config): AdminKeyEntry` against `config.admin.keys` only; no admin block → all admin routes 404.
- Inference dispatch (messages/count_tokens/chat) uses `authenticateInbound` returning key entry; caller label stored in request context (`callerKeyLabel`) via `updateRequestContext`.
- Shell prompt label "admin key"; `getAdminKey` unchanged mechanically.
- CLI reads `.env` `ADMIN_PORT`, `ADMIN_KEY_FILE`, `CCPP_ADMIN_URL`, `CCPP_TLS_CA_FILE`; `status`/`ping`/`doctor` use admin URL (`http://` only when loopback/no TLS; otherwise `https://` with `tls: { ca }` when CA file set); `config-claude`/`setup` read inbound key via `readSecret` from `PROXY_INBOUND_KEY_FILE` (new preferred) or `PROXY_INBOUND_KEY` (legacy warning).
- Tests: inference key → admin API 401; admin key → `/v1/messages` 401; unauth `/v1/models` and `/status.json` 401/404; `/v1/tiers` candidate order (incl blocked filter); CLI client TLS/port tests with mock fetch.
- [ ] **Steps:** update/extend route+auth tests (fail) → split route tables + admin auth + tier endpoint + CLI/UI changes → targeted tests pass → full DoD → commit.

### Task 2.4: `startListeners` seam, loopback admin rule, hot-reload topology warning, HTTPS coverage

**Files:** Modify `src/server.ts` (extract `startListeners(opts: { config; inferenceHandler; adminHandler; env; serve?: typeof Bun.serve })` returning `{ inference, admin? }`, matching design §1.5), compose/Dockerfile healthcheck, tests `tests/listener-tls.test.ts` (uses runtime-generated certs from `tests/helpers/tls-fixture.ts`).

**Interfaces:**
- `startListeners(opts: { config; inferenceHandler; adminHandler; env; serve?: typeof Bun.serve })` returns `{ inference, admin? }`; inference binds `resolveBindHost(config.server.host, HOST)` + TLS if `server.tls`; admin binds `resolveBindHost(config.admin?.host ?? config.server.host, ADMIN_HOST)` on `ADMIN_PORT ?? admin.port`; if admin TLS absent: loopback host → allowed + warn `admin listener without TLS on loopback`; non-loopback → downgrade to `127.0.0.1` + warn; if no admin config → no admin server.
- `listenerTopologyKey(config)` (host/ports/tls paths); in `performConfigReload`, if topology changed → log warn `restart required for listener changes` after save; running servers untouched.
- `main()` uses `startListeners`; logs `https://` or `http://` per listener.
- Tests: injected `serve` fake records host/port/tls; real subprocess test starts `bun src/server.ts` with temp config + runtime-generated HTTPS certs on ephemeral ports, fetches `/api/hello` over HTTPS (`tls.rejectUnauthorized:false`), stops cleanly; hot-reload topology test asserts warning and no second `serve` call. `main()` keeps only process bootstrap; any truly unreachable branch stays on the existing allowlist (no claim that `main()` needs no allowlist).
- Dockerfile/compose healthcheck switched to HTTPS-capable probe (`fetch(url, { method:'HEAD', tls:{ rejectUnauthorized:false } })` on 127.0.0.1; still 2xx-only) — full compose rework in M6.
- [ ] **Steps:** write failing listener/tls/reload tests → extract `startListeners` + loopback rule + topology warning + main() wiring → targeted tests pass → full DoD → commit.

### Task 2.5: Milestone commit/review/merge

- [ ] Run full DoD; [ ] update deploy notes M2; [ ] independent review subagent; [ ] merge branch to `main`, delete branch.

---

## Milestone 3 — Reasoning effort, clones, DeepSeek wire (R4–R8, H1)

Branch: `feat/m3-reasoning`.

### Task 3.1: Captured DeepSeek effort fixtures + `src/effort.ts`

**Files:** Modify `scripts/capture-fixtures.ts`; create fixtures `tests/fixtures/deepseek-effort-{default,low,high,max,thinking-disabled}.json`; create `src/effort.ts`, `tests/effort.test.ts`.

**Interfaces:**
- Capture mode `CAPTURE_DEEPSEEK_EFFORT_ONLY=1`: posts small requests to `https://api.deepseek.com/anthropic/v1/messages`; the native model id comes from `DEEPSEEK_CAPTURE_MODEL` env (never hardcoded in `src/`); the operator value is the **verified** `deepseek-flash` (live-probed 2026-12-29: 200 on the anthropic surface; before finalizing, confirm the exact id against DeepSeek `/v1/models`). Variants `{}`, `{reasoning_effort:"low"}`, `{reasoning_effort:"high"}`, `{reasoning_effort:"max"}`, `{thinking:{type:"disabled"}}`, `{thinking:{type:"enabled"}}`; writes `tests/fixtures/deepseek-effort-*.json`; refuses to run without `DEEPSEEK_API_KEY`; only the DeepSeek flash model is probed.
- `src/effort.ts`:
  - `type ReasoningEffort = "minimal"|"low"|"medium"|"high"|"xhigh"|"max"`; `REASONING_EFFORT_LADDER`.
  - `interface ProviderReasoningConfig { wire: "none"|"output_config"|"anthropic_reasoning_effort"|"openai_reasoning_effort"; effortMap: Record<ReasoningEffort, ReasoningEffort>; defaultEffort?: ReasoningEffort; thinkingDisabled: "passthrough"|"to-low"|"reject" }`.
  - `defaultEffortMap(wire): Record<ReasoningEffort, ReasoningEffort>`: `output_config` identity except minimal→low; `anthropic_reasoning_effort` `{minimal:"low",low:"low",medium:"high",high:"high",xhigh:"max",max:"max"}`; `openai_reasoning_effort` same; `none` rejects all (map undefined).
  - `resolveProviderReasoning(raw): ProviderReasoningConfig | undefined` (config validation helper; maps legacy flags `passthroughOutputConfig`/`mapThinkingDisabledToLow`/`defaultOutputConfigEffort` and `zaiWire` to capabilities when `reasoning` block absent).
  - `applyReasoningControls(input: { body: JsonObject; capability: ProviderReasoningConfig | undefined; keyDefaultEffort?: ReasoningEffort; providerDefaultEffort?: ReasoningEffort; path: "passthrough"|"mantle"|"converse" }): { body: JsonObject; effectiveEffort?: ReasoningEffort; rejected?: never }` — throws `BadRequestError` (400) for invalid ladder value or effort control on unsupported surface; precedence client `output_config.effort` > `ccpp_reasoning_effort` > key default > provider default; wires per capability; always strips `ccpp_reasoning_effort`; for `anthropic_reasoning_effort`: emits top-level `reasoning_effort` mapped value, passes `thinking` through, removes `output_config`; for `output_config`: keeps `output_config` and sets/keeps `.effort`, `thinkingDisabled: "to-low"` rewrites disabled→effort low only when no explicit effort; for `openai_reasoning_effort`: exposes `{wireEffort, thinking} ` for mantle (mantle applies to its body); `none`: rejects explicit effort controls on external paths; On every path except converse, rejects `ccpp_reasoning_effort` when capability undefined/none; converse rejects `ccpp_reasoning_effort` always.
- Tests: table-driven maps incl minimal; precedence; invalid values 400; wire none 400; stripping; DeepSeek body assertions (use captured fixture only for response replay tests in 3.4; pure body assertions here).
- [ ] **Steps:** write failing effort/translation tests → implement `src/effort.ts` → targeted tests pass → full DoD → commit.

### Task 3.2: Config `reasoning` block + router capability plumbing

**Files:** Modify `src/config.ts`, `src/router.ts`, tests `tests/config.test.ts`, `tests/router.test.ts`, `tests/passthrough.test.ts`, `tests/mantle.test.ts`.

**Interfaces:**
- Raw provider field `reasoning: { wire, effortMap?, defaultEffort?, thinkingDisabled? }`; structural validation (bad enum/level fails fast); resolved `ProviderReasoningConfig` (with complete `effortMap: Record<ReasoningEffort, ReasoningEffort>`, matching design §1.4) stored on `ExternalProviderConfig.reasoning?` and serialized back to raw object preserving user fields.
- `RouteTarget` gains `reasoning?: ProviderReasoningConfig` and `credentialScope: string` (`cloneOf ?? provider`; bedrock targets scope `"bedrock"`), plus passes key default effort via inference call arg (not target).
- `runInference`/`executeWithFailover` `exec` context receives `callerKey?: InboundKeyEntry`; path handlers call `applyReasoningControls` once before posting (passthrough external + mantle; passthrough bedrock rejects ccpp only; converse rejects ccpp).
- [ ] **Steps:** write failing config/router capability tests → implement validation/resolution/plumbing → targeted tests pass → full DoD → commit.

### Task 3.3: Path integration (passthrough + mantle), DeepSeek wire + tests

**Files:** Modify `src/paths/passthrough.ts`, `src/paths/mantle.ts`, `src/server.ts`, `tests/deepseek.test.ts`, `tests/passthrough.test.ts`, `tests/mantle.test.ts`, `tests/effort-wire.test.ts`.

**Interfaces:**
- Remove scattered effort branches in passthrough/mantle; both call `applyReasoningControls`; mantle maps zaiWire/OpenAI wire effort onto `reasoning_effort` using resolved capability.
- `tests/deepseek.test.ts`: replace the stale pinned `deepseek-v4-flash` id with the **verified** native id `deepseek-flash` everywhere (config, unit, live cases — #1086); hermetic tests assert outbound body per ladder level (with fetch mock replaying captured `deepseek-effort-*.json` fixture): minimal→low, low→low, medium→high, high→high, xhigh→max, max→max, default clone provider default; `output_config` removed; `thinking` (`enabled|disabled`) passthrough preserved; live suite adds per-effort-level requests including `thinking: {type:"disabled"}` and `enabled`, gated on `DEEPSEEK_API_KEY` (small `max_tokens`, asserts 200 + no error). R8 production visibility (`requested_effort`/`effective_effort` in `/api/logs/metadata`) is asserted live in M5 Task 5.5 tests / M6 Task 6.5 verification.
- Tests: provider `wire:"none"` + `output_config.effort` → 400 naming provider; same without effort field → normal; `ccpp_reasoning_effort` on bedrock → 400.
- [ ] **Steps:** extend capture script + record fixtures (DeepSeek flash only) → write failing hermetic/live tests → integrate `applyReasoningControls` in passthrough/mantle + thread requested/effective effort → targeted tests pass → full DoD → commit.

### Task 3.4: Clone providers (`cloneOf`) + shared credential scope/cooldown/discovery

**Files:** Modify `src/config.ts`, `src/router.ts`, `src/failover.ts`, `src/model/catalog.ts`, `src/logging/request-context.ts`, tests `tests/clone-providers.test.ts`, `tests/failover.test.ts`, `tests/catalog.test.ts`.

**Interfaces:**
- Validation per spec §1.7; clones inherit fields, share pool object; serialization emits `{cloneOf, reasoning?, name?}` only (no inherited fields); canonical/clone provider names validated (`^[a-zA-Z0-9_-]+$`).
- `RouteTarget.credentialScope`; cooldown store keys, quota marks, `accountScoped`, serving-account alert use `credentialScope`; `ServingInfo.provider` remains clone id for served model labels? Use scope for cooldown/identity and clone provider id in served model/logs.
- Discovery: `discoverExternalCatalog` iterates base providers only; maps results to base + clone provider keys (`source` per base); `Catalog` lists models under clone providers so `/v1/models` includes clone canonical ids.
- Tests: clone validation errors (unknown base, chain, credentials override); clone routes with shared pool; 429 on clone A benches clone B (both same pool in cooldown store); discovery fetch count once; model list includes clone ids; canonical id formatting.
- [ ] **Steps:** write failing clone/cooldown/discovery tests → implement `cloneOf` + `credentialScope` wiring → targeted tests pass → full DoD → commit.

### Task 3.5: Milestone DoD/review/merge + AGENTS facts

- [ ] Update AGENTS.md verified facts (DeepSeek effort ladder, reasoning block, clones); deploy notes M3; full DoD; independent review; merge/delete branch.

---

## Milestone 4 — Limits, exact count, error contract, served-model header (R9–R16, R22)

Branch: `feat/m4-limits-errors`.

### Task 4.1: Per-key limits (R11) + raw estimate plumbing

**Files:** Modify `src/server.ts`, `src/errors.ts` (message helpers if needed), tests `tests/key-limits.test.ts`.

**Interfaces:**
- `assertKeyLimits(parsed: JsonObject, key: InboundKeyEntry, inboundEstimate: number): void` (exported for tests): `contextWindowTokens` exceeded (`estimate > limit`) → `PayloadTooLargeError` message exactly contains key label, estimate and limit:
  `Request exceeds contextWindowTokens of key "<label>" (estimated <estimate> tokens, limit <limit>)`;
  `maxOutputTokens` and numeric `parsed.max_tokens > limit` → `BadRequestError` message `Request exceeds maxOutputTokens of key "<label>" (max_tokens <n>, limit <limit>)`.
- `dispatchMessages` computes `inboundEstimate = estimateInputTokensFromBytes(bytes)` from raw body bytes (before parse? bytes from `readBodyWithLimit` available) and calls `assertKeyLimits` after auth/parse/limits, before routing/optimizer/upstream. `/api/chat` uses admin key without limits (no-op).
- Tests: boundary equal allowed, +1 rejected 413 with label/limit; maxOutputTokens 400; optimizer enabled still rejects raw-over-limit; no upstream fetch (`fetch` mock not called); missing/unknown key fields.
- [ ] **Steps:** write failing key-limit tests → implement `assertKeyLimits` + raw estimate wiring → targeted tests pass → full DoD → commit.

### Task 4.2: Exact countTokens near limit (R12)

**Files:** Create/extract helper in `src/failover.ts` (or `src/count-tokens.ts`), modify `src/server.ts`, `src/paths/*`, tests `tests/exact-count.test.ts`.

**Interfaces:**
- `function canCountTokens(target: RouteTarget): boolean` (passthrough + `countTokensPath !== undefined`; bedrock mantle passthrough also has path).
- `countTokensForTarget(target, body, bearer, authStyle, headers, signal): Promise<number>` extracted from `dispatchCountTokens` backend call; shared with count_tokens handler.
- `executeWithFailover` option `exactCount?: { keyLimit?: number; reason?: ... }`; inside `exec` before path handler: when any applicable limit (key `contextWindowTokens`, target `contextWindowTokens`) satisfies `estimate >= Math.ceil(limit * 0.9)` and `canCountTokens(target)` → perform count_tokens once per candidate; on success record `exactInputTokens` into outcome/observable; if `exact > keyLimit` throw `PayloadTooLargeError` (413 naming label/limit/exact); if `exact > target.contextWindowTokens` mark candidate skipped and continue; if count call fails with transport/upstream error → warn + fall back to estimate; auth errors propagate per normal failover rules.
- Outcome carries `estimatedInputTokens` and `exactInputTokens?` (threaded to M5 metadata).
- Tests with fetch mock: far from limit → no count call; at 90 % with `countTokens:true` → count called once, exact over limit → 413 before message call; exact fits → message called; provider without countTokens → never called; exact exceeds provider window → candidate skipped then next candidate; count failure → falls back to estimate.
- [ ] **Steps:** write failing exact-count tests → extract count helper + wire near-limit hook → targeted tests pass → full DoD → commit.

### Task 4.3: Error contract (R14–R16)

**Files:** Modify `src/errors.ts`, `src/http/upstream.ts`, `src/failover.ts`, `src/server.ts`; create `tests/error-contract.test.ts`.

**Interfaces:**
- `UpstreamTimeoutError`, `UpstreamUnreachableError` classes (statuses 504/502, type `api_error`, messages `Upstream timeout (upstream_timeout)` / `Upstream unreachable (upstream_unreachable)`).
- `classifyTransportFailure(err): "timeout" | "unreachable"` walking cause chain (header-timeout abort reason message / TimeoutError name → timeout; else unreachable); failover converts final `UpstreamRequestError` via classifier; client abort keeps 499.
- Final `isContextTooLong` errors (`src/failover.ts::isContextTooLong`, the existing export — not a nonexistent `isProviderContextTooLong`) after failover exhaustion converted to `PayloadTooLargeError` preserving upstream wording (413).
- `tests/error-contract.test.ts`: fixture-based statuses: zai 401 fixture → 401 `Upstream 401`, captured meta error 400 (non-context) → 400, status-only 402/429/500/502/503/504 objects (allowed minimal) → same statuses; context-too-long fixture/wording → 413; timeout → 504; connect error → 502; all-keys-cooldown direct + tier → 429 + Retry-After exact seconds (core behavior already exists — pin it); raw upstream body never in client body.
- [ ] **Steps:** write failing error-contract tests → add transport error classes/classifier + context-too-long 413 mapping → targeted tests pass → full DoD → commit.

### Task 4.4: `x-ccpp-served-model` header (R22)

**Files:** Modify `src/server.ts` (messages + chat response wrapping), tests `tests/served-model-header.test.ts`.

**Interfaces:**
- `withServedModel(response: Response, servedModel: string): Response` copies status/headers/body and sets `x-ccpp-served-model: <servedModel>`; applied to successful `/v1/messages` (dispatchMessages) and `/api/chat` responses; streaming body identity/SSE unchanged; not applied on errors.
- Tests: JSON and SSE responses header value equals served canonical id (after failover candidate); error has no header.
- [ ] **Steps:** write failing header tests → implement `withServedModel` wrapping → targeted tests pass → full DoD → commit.

### Task 4.5: Milestone DoD/review/merge + contextWindows docs/config sync

- [ ] Fix R13 remaining mentions; update AGENTS (limits/errors/header); deploy notes M4; full DoD; independent review; merge/delete branch.

---

## Milestone 5 — Telemetry: JSON logs, metadata record, metrics, TTFB, capture defaults (R10, R17–R21)

Branch: `feat/m5-telemetry`.

### Task 5.1: JSON logger + request-context key-label enrichment (R18, R19)

**Files:** Modify `src/logging/logger.ts`, `src/logging/request-context.ts`, `src/server.ts`, tests `tests/logger.test.ts`, `tests/request-context.test.ts`.

**Interfaces:**
- `emit` writes `JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields })` to stdout (info/debug) or stderr (warn/error); field values keep types; no secrets.
- `logger.*` merges `currentRequestContext()` values when present: default fields `requestId` and `keyLabel` (callerKeyLabel) unless explicitly passed; explicit fields win; lines outside request scope have none.
- `RequestServingInfo` gains `callerKeyLabel?: string`; set after inbound auth.
- Tests: parse each output line as JSON, assert fields; enriched line inside `requestContext.run`; no keyLabel outside; timestamp ISO.
- [ ] **Steps:** write failing logger tests → implement JSON emit + context merge → targeted tests pass → full DoD → commit.

### Task 5.2: `request_metadata` storage + writer job + read API (R17, R10, R20)

**Files:** Modify `src/logging/log-types.ts`, `src/logging/index-db.ts`, `src/logging/writer.ts`, `src/logging/writer-worker.ts`, `src/logging/log-store.ts`; tests `tests/logging-metadata.test.ts`.

**Interfaces:**
- Table `request_metadata` per spec §4.2 (exact columns incl. `requested_effort` and `effective_effort` — #1085); IndexDb methods `insertRequestMetadata(row: RequestMetadataRecord)` (INSERT OR REPLACE), `listRequestMetadata(opts: { days: number; keyLabel?: string; tier?: string; limit: number; offset: number }): { rows: RequestMetadataRow[]; total: number }`, `summarizeRequestMetadata(days, filters): RequestMetadataSummary[]` (incl. requestedEffort/effectiveEffort), retention `pruneRequestMetadata(cutoffIso)`.
- Writer job union `WriterJob = TurnJob | MetadataJob` (new `{ kind: "metadata"; record: RequestMetadataRecord }`; turn jobs keep shape or get `kind: "turn"` and all call sites updated); worker structured-clone handles both; batch flush commits metadata rows in the same SQLite transaction pattern; queue budget: metadata is metadata-only (never sheds rows; reject? bounded queue drop with warn if saturated — no body budget); retention sweep calls `pruneRequestMetadata` alongside body prune using `retentionDays` (0 = keep).
- LogStore: `recordRequestMetadata(record)` enqueues metadata when `isEnabled()`; `listRequestMetadata`/`summarizeRequestMetadata` read via reader (empty when disabled); `metadataEnabled()` = isEnabled().
- Tests: round-trip all fields (incl. requested_effort/effective_effort), upsert idempotent, filters/days/limit/offset, summary aggregation by key label/tier, retention pruning, disabled store no-op, worker/inline both commit (existing writer test patterns).
- [ ] **Steps:** write failing index/writer/log-store tests → implement table, job union, worker/inline paths, read APIs + retention → targeted tests pass → full DoD → commit.

### Task 5.3: Response metadata observer + single metrics owner (R10, R17, R20)

**Files:** Create `src/logging/request-metadata.ts`; modify `src/logging/capture.ts` (share usage extraction incl `cache_creation_input_tokens`), `src/server.ts`, `src/logging/metrics.ts`; tests `tests/request-metadata.test.ts`, `tests/capture.test.ts`, `tests/metrics.test.ts`.

**Interfaces:**
- `interface RequestMetadataInput { requestId; requestedAt; sessionId?; callerKeyLabel; modelRequested; modelServed; provider; backend; translationPath; tier?; requestedCanonicalId; streamed; estimatedInputTokens; requestedEffort?: string; effectiveEffort?: string; requestedMaxTokens?; ... }` (`requestedEffort` from `extractRequestTelemetry`, `effectiveEffort` from `runInference` outcome after `applyReasoningControls` — #1085).
- `observeInferenceResponse(store, response, input, signal, startMs): Response` wraps successful response with a pull-driven tee (same backpressure-safe pattern as capture/keepalive): measures `ttfbMs` at first body chunk forwarded to client, accumulates only usage fields (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens_details.thinking_tokens` / fallbacks), stop_reason; on stream end/close/cancel enqueues metadata (`status`, `modelServed`, `servingKeyLabel`, `provider`, `backend`, `translationPath`, `failoverAttempts`, `exactInputTokens?`, `requestedEffort`, `effectiveEffort`, `ttfbMs`, `latencyMs`) and records metrics once via `metricsRegistry.observeRequest` + `observeTokens` + TTFB observation. When `capturesTurns()` is on, the same tee feeds turn capture (no second tee). On client disconnect: still enqueue metadata with streamed status as observed (200) and truncated usage if any; no unhandled rejection.
- `recordFailedMetadata(store, input, status, errorClass?, latencyMs): void` enqueues a failure row (null usage/ttfb).
- Server: dispatchMessages/dispatchChat call observer on success; catch path records failed metadata for auth-passed inference errors (mapErrorClass); server completion hook stops calling `metricsRegistry.observeRequest` for `messages`/`chat` (single owner = observer/failed path); completion log line gains `ttfbMs`.
- `extractUsage` shared helper extended for `cache_creation_input_tokens`; TurnRecord/`turns` capture adds `cacheCreationTokens` (telemetry field) in existing telemetry table? Add to `turn_telemetry` new table? Adding column impossible; put `cacheCreationTokens` in `request_metadata` only, and extend `TurnUsage` for body record (JSON, schema-free) — document.
- Tests: capture off + logging enabled → one metadata row per success/failure with tokens/ttfb/requested_effort/effective_effort; stream unchanged byte-for-byte; first-chunk ttfb; client cancel; usage from SSE fixture; no double metrics counting (requests total increments once); tokens counted even when capture off; a DeepSeek-wire request with `ccpp_reasoning_effort:"xhigh"` yields `requested_effort="xhigh"`, `effective_effort="max"` in the row.
- [ ] **Steps:** write failing observer/metadata tests → implement observer + tee + effort threading + metrics ownership move → targeted tests pass → full DoD → commit.

### Task 5.4: Metrics labels + TTFB counters (R18–R20)

**Files:** Modify `src/logging/metrics.ts`, `tests/metrics.test.ts`, `tests/metrics-analytics-endpoint.test.ts`.

**Interfaces:**
- `MetricsObservation` adds `keyLabel?`, `tier?`, `ttfbMs?`; `ccpp_requests_total{provider,model,status,key_label,tier}`; token families add `key_label`/`tier`; tier default `"direct"`, keyLabel default `"unknown"`; admission caps: existing (provider,model) 200 + new per-family cap 100 distinct (keyLabel,tier) pairs → overflow `other`/`other`.
- TTFB: `# HELP/TYPE ccpp_ttfb_ms_sum`/`ccpp_ttfb_ms_count` (global; finite non-negative only), reset clears.
- Tests: label rendering/escaping, overflow collapse, TTFB sums/counts, labels always present (`key_label`, `tier`; update expected renders).
- [ ] **Steps:** write failing metrics tests → extend registry/render with labels + TTFB + caps → targeted tests pass → full DoD → commit.

### Task 5.5: Capture defaults off + `/api/logs/metadata` endpoint + docs (R21)

**Files:** Modify `src/config.ts` (`DEFAULT_LOG_CAPTURE` all false), `src/server.ts` (admin route `GET /api/logs/metadata` with `days` 1..90 default 7, `key`, `tier`, `limit` 1..5000 default 500, `offset` ≥ 0 → `{days, rows, total, byKey}`), `config.example.jsonc` (capture all false + updated comment), tests `tests/config.test.ts`, `tests/metadata-endpoint.test.ts`, `tests/capture-wiring.test.ts`.

**Interfaces:**
- Endpoint admin-gated; uses LogStore read APIs; validation per spec Resolved choices (`days` clamp 1..90 default 7, `limit` 1..5000 default 500, `offset` ≥ 0, `key`/`tier` exact filters → `{days, rows, total, byKey}`); includes `requested_effort`/`effective_effort` in rows and summary.
- Defaults test asserts `DEFAULT_LOG_CAPTURE` all false and config example capture all false; production declaration will set logging enabled + capture false in M6.
- **Log permissions (R21/#1089):** logging root + session dirs created `0700`; all written files (turn bodies, `index.db` + WAL/SHM, spool, upstream-error files) created `0600`; writer startup/sweep chmods existing files under `logging.dir` to `0600` and dirs to `0700` (best-effort, warn on failure); tests assert modes via `statSync` in `tests/logging-metadata.test.ts` / `tests/logging-store.test.ts`; `doctor` check added in Task 6.2.
- Update deploy notes M5.
- [ ] **Steps:** write failing defaults/endpoint/permission tests → change defaults, enforce dir/file modes, add route → targeted tests pass → full DoD → commit.

### Task 5.6: Milestone DoD/review/merge

- [ ] AGENTS.md telemetry section update; full DoD; independent review; merge/delete branch.

---

## Milestone 6 — Declaration, doctor, compose, rollout (R26, H1, H4)

Branch: `feat/m6-declaration-rollout`.

### Task 6.1: `deploy/config.jsonc` secret-free declaration + config tests

**Files:** Create `deploy/config.jsonc`; create `tests/deploy-declaration.test.ts`.

**Contents (exact):**
- `server`: host placeholder `"127.0.0.1"`, port 8787, `tls: { certFile: "${TLS_CERT_PATH}", keyFile: "${TLS_KEY_PATH}" }`.
- `admin`: `{ port: 8788, keys: [{ label: "owner", keyFile: "${CCPP_ADMIN_KEY_PATH}" }], tls: inherited }` (use env path refs; `${*_PATH}` non-secret path vars, never `*_FILE` secret markers in path fields — `TLS_*_PATH`/`*_PATH` are plain path vars).
- `providers`: bedrock (credential `${BEDROCK_API_KEY_FILE}`), deepseek (`reasoning: { wire: "anthropic_reasoning_effort" }`, credential `${DEEPSEEK_API_KEY_FILE}`, contextWindows `[{"pattern":"^deepseek-","tokens":600000}]`), clones `deepseek-max`/`deepseek-high`/`deepseek-low` (`cloneOf: "deepseek"`, `reasoning: { wire: "anthropic_reasoning_effort", defaultEffort: "max"|"high"|"low" }`), eurouter/gemini/mistral (`reasoning: { wire: "none" }` + verified `contextWindows` values researched from provider docs and recorded in AGENTS.md), zai (`zaiWire` + `reasoning: { wire: "openai_reasoning_effort" }` + contextWindows); **no `meta` provider**.
- `blockedModels: ["meta.*", "*muse-ember*"]`.
- `virtualModels` per spec §6 (sonnet/haiku → deepseek-flash; opus/fable → zai glm-5.4, deepseek-flash, eurouter kimi; ds-max/high/low → clone ids).
- `inboundAuth.keys`: owner (`keyFile: "${PROXY_INBOUND_KEY_PATH}"`, no limits) + role keys (`keyFile: "${CCPP_KEY_<ROLE>_PATH}"`, `contextWindowTokens`, `defaultEffort`) per matrix, **13 role keys** (count derived from this list, #1087): orchestrator 400000 high; worker-1..3 400000 high; security-review 300000 max; code-review 300000 max; reliability 300000 high; ai-review 256000 high; design 256000 high; improver 256000 high; compliance 200000 high; performance 256000 low; **coordinator 300000 high** (14 key files total incl. owner).
- `logging`: `enabled: true`, `capture: { systemPrompts: false, chatTurns: false, upstreamErrors: false }`, `dir: "./logs"`, `retentionDays: 30`.
- `limits` + existing tokens/regions/sticky/experiments preserved.
- DeepSeek native id in declaration: **`deepseek-flash`** (verified live 2026-12-29; confirm against `/v1/models` in Task 3.1 before freezing). Live probes stay DeepSeek flash only; other models need Owner approval.
- `config.example.jsonc`: sync with all new schema fields (inbound key objects/limits, `blockedModels`, `reasoning`, `cloneOf`, `server.tls`, `admin`, capture all false, corrected estimate comment) and no Meta/Ember candidates in its tier block.
- Tests: `tests/deploy-declaration.test.ts` loads hermetically with temp secret files env (`*_FILE` set to temp 0600 files; `*_PATH` to paths), asserts **structured R2** (no blocked candidate/provider outside `blockedModels`; blocked candidates never resolve; `/v1/tiers` omits them — never a text grep for `meta`), tier candidates, 13 role keys with limits/defaultEffort, capture false, no secret-looking literal values (`sk-`, `ccpp_`, `LLM_`); `tests/tiers-contract.test.ts` pins R1 (four tiers addressable/listed with `candidates`/`available`) and example-config shape. Non-DeepSeek `contextWindows` values researched from official provider docs with sources recorded in AGENTS.md/config comment; unknown → no window + doctor warning (never invented). Eurouter-third-candidate is the dated Owner decision (2026-12-29) with H2 compliance confirmation noted.
- **Docs maintenance (#1090):** ccpp has no doc generator; hand-update `AGENTS.md` and `docs/VIRTUAL_MODELS.md` (and affected `docs/*.md` entries) here; record the deviation in the deploy note.
- [ ] **Steps:** write failing declaration/config-example/tiers-contract tests → create `deploy/config.jsonc` + sync `config.example.jsonc` + docs → targeted tests pass → full DoD → commit.

### Task 6.2: Doctor validation + `--config` + admin/TLS CLI completion

**Files:** Modify `src/cli/index.ts` (doctor + `--config <path>` flag), tests `tests/cli-index.test.ts`, `tests/cli-coverage.test.ts`.

**Interfaces:**
- `doctor --config <path>` loads that config (env from process + `.env`) and runs config diagnostics without network; checks: secret refs readable + owner-only mode (missing/loose → error lines), legacy `${VAR}` secrets → warning, literal secrets in declaration → warning, TLS files present/readable when TLS configured (else warning), admin configured with TLS + keys, external providers missing `contextWindows` → warning, **blocked references in virtualModels → error (doctor exits non-zero / refuses, #1091)**, log dirs/files modes under `logging.dir` (0700 dirs / 0600 files → error when looser, #1089), listener/port conflicts, shows version+commit.
- `status`/`ping` use admin URL/port/TLS key as Task 2.3; `doctor` prints admin reachability when running.
- Tests: pure diagnostics function exported (`doctorConfigDiagnostics(config, env, fileReader?)`) returning `{level, line}[]`; CLI output tests; blocked-tier and loose-log-mode cases exit non-zero.
- [ ] **Steps:** write failing doctor tests → implement diagnostics + flag + CLI wiring → targeted tests pass → full DoD → commit.

### Task 6.3: Compose/Dockerfile/.env.example production shape

**Files:** Modify `docker-compose.yml`, `Dockerfile`, `.env.example`, tests `tests/compose-env.test.ts`, `tests/dockerfile.test.ts` (if exists).

**Interfaces:**
- Compose `environment` carries only `*_PATH`/`*_FILE` path variables + `CONFIG_PATH`/`HOST`/`PORT`/`ADMIN_PORT`/`CCPP_COMMIT`; volumes add `./secrets:/app/secrets:ro` (or `/app/secrets` path matching paths), `./tls:/app/tls:ro`; ports publish 8787 and 8788 on `${BIND_IP}` + `127.0.0.1`; healthcheck HTTPS HEAD `/api/hello` with `tls:{rejectUnauthorized:false}` 2xx-only.
- Dockerfile build args `CCPP_VERSION`, `CCPP_COMMIT` → ENV; expose 8787 8788; CMD unchanged.
- `.env.example` documents all `*_FILE`/`*_PATH` vars, `ADMIN_PORT`, `CCPP_TLS_CA_PATH`, `CCPP_COMMIT`; no real values.
- Tests assert no secret env values are mapped in compose (only `*_FILE`/`*_PATH` indirections), two ports, healthcheck HTTPS.
- [ ] **Steps:** write failing compose/dockerfile/env-example tests → update compose/Dockerfile/.env.example → targeted tests pass → full DoD → commit.

### Task 6.4: Final DoD + independent review + merge + docs

- [ ] Update docs: `AGENTS.md`, `docs/VIRTUAL_MODELS.md`, affected hand-maintained `docs/*.md` (`architecture`, `components`, `interfaces`, `workflows`, `data_models`, `threat_model`); add note in deploy notes that ccpp has no docs generator and docs are hand-updated (#1090).
- [ ] Full `bun run format && bun run typecheck && bun run lint && bun run test:coverage`; [ ] independent review subagent on the whole branch; [ ] push to origin; [ ] merge branches/PRs; [ ] verify only `main` remains (delete branches, prune worktrees).

### Task 6.5: Production rollout to `.90` — prepared runbook, gated execution (H4)

**Preparation (allowed before the go; no production change):**
- [ ] Runbook package in the deploy note: exact secret/TLS file list (paths, owner 1002:10, modes 0600), backup commands, rollback tag/commands, verification commands, deploy-note template; **no secrets** in repo/notes/logs.
- [ ] Record `.90` compose deployment facts: current image tag, config hash/mtime, compose file, `.env` variable names (values never printed); prepare rollback actions.
- [ ] Certificate plan with the Owner: private CA + server cert SAN `IP:192.168.1.90` (issuer/custody decided with Owner); plan CA/role-key distribution to swarm hosts (Owner/swarm step per §8).
- [ ] Swarm-side readiness checklist (§8) handed to the Owner/swarm: role key paths (13 role keys + owner), CA trust/base URL for every role host, drift check via `/v1/tiers`, 502/504/429 handling, `/metrics` scrape with admin key.

**Execution — ONLY after ALL H4 gates: final head green DoD, independent review of delta `e2ad057..<head>`, swarm side ready, and the Owner's explicit go while the Owner is present:**
- [ ] Backups: tag current `.90` image as rollback tag; copy `config.local.jsonc`, `.env`, compose file to timestamped backups on NAS; backup local `~/.claude/settings.json`.
- [ ] Secrets: create `/volume1/docker/ccpp/secrets/` files (mode 0600, owner 1002:10) for provider keys, inbound owner key (same value as current so existing Claude Code token keeps working), admin key, **13 role key files**, TLS key; never print values; `.env` gets only `*_PATH`/`*_FILE` paths.
- [ ] TLS: generate/install CA + server cert (SAN `IP:192.168.1.90`, openssl) at `/app/tls` paths; CA cert available locally and path documented in deploy note for swarm hosts.
- [ ] Deploy: copy `deploy/config.jsonc` → `.90` `config.local.jsonc` (backup exists), update compose/Dockerfile, build image with `CCPP_VERSION=0.2.0` + `CCPP_COMMIT=$(git rev-parse --short HEAD)`, recreate containers.
- [ ] Local Claude settings: set `ANTHROPIC_BASE_URL=https://192.168.1.90:8787` (or base URL var used), add CA trust (`NODE_EXTRA_CA_CERTS=<ca path>`), keep auth token; backup exists.
- [ ] Live verify (record in deploy note): HTTPS `/api/hello` version+commit; `/v1/models` + `/v1/tiers` with owner key show candidates; **structured** no-Meta/Ember check (excluding `blockedModels`); unauth `/status.json` on inference/admin rejected; `docker inspect` env shows only `*_PATH`/`*_FILE` names; capture off in config; metadata row appears per request via `/api/logs/metadata` with `requested_effort`/`effective_effort`; logs are JSON with `keyLabel`; `/metrics` labels include `key_label`/`tier`/`ttfb`; `x-ccpp-served-model` present; >600000-token estimate → 413; per-role key over band → 413 with label+limit; persona sonnet/haiku/opus/fable requests 200 (only DeepSeek flash probes unless Owner approves other models); DeepSeek effort per level via `ds-max`/`ds-high`/`ds-low` accepted and `effective_effort` verified in metadata; WebSearch/WebFetch checked and consequence (Meta removed) reported honestly; no prompts/bodies in logs; log dirs/files 0700/0600.
- [ ] On failure: restore backup config/image tag/settings, report; never re-enable Meta/Ember.
- [ ] Append deploy note with commit SHA, image ID, rollback tag, verification results; cleanup branches leaving only `main`.
