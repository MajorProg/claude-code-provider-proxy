# Deploy notes

Append-only record of milestone deployments: one dated entry per milestone,
newest entries appended at the end. Each entry records what shipped, its
prerequisites, rollback, and verification — **never secret values** (reference
secrets by env-var or file-ref name only). Generated docs have no generator in
this repo: when a milestone changes the surface, the affected docs are updated
by hand and that deviation is noted in the entry.

Production (`.90`) is only touched after the H4 gate: green definition of
done, independent review of the implementation delta, swarm-side readiness,
and the Owner's explicit go while the Owner is present.

## 2026-12-29 — Milestone 1: config/secrets foundation

- **Branch:** `feat/m1-config-secrets` (not yet deployed to production;
  pending the H4 gate above).
- **Summary:**
  - Secret refs with call-time file reads (`${NAME_FILE}` / `keyFile`);
    legacy `${VAR}` secrets keep working with a load warning; references are
    preserved on save and never change failure behavior by themselves.
  - Inbound key objects with call-time secret refs; stale inbound keys fail
    closed (401); ephemeral-key minting and resolved-config display behavior
    preserved across UI saves.
  - `blockedModels` canonical-id blocklist (R2): top-level glob list on full
    canonical ids; blocked models never route and are filtered from
    discovery/listings.
  - R13 doc fix: `config.example.jsonc` estimate comment corrected from
    `bytes / 4` to the shared `ceil(bytes / 2) × 1.1` ruler
    (`estimateInputTokensFromBytes`), plus commented `blockedModels`
    documentation in the example config.
- **Docs:** AGENTS.md Config section hand-updated (secret refs
  `${NAME_FILE}`/`${NAME_FILE:-default}`, `credentialFile`/`keyFile`, inbound
  key objects with labels/limits/`defaultEffort`, and `blockedModels`; note: no
  doc generator). Explicitly deferred to Tasks 6.1/6.4: full documentation and
  example-config schema sync (`docs/VIRTUAL_MODELS.md`, `config.example.jsonc`,
  deploy runbook/declaration docs).
- **Prerequisites:** _TBD at deploy time (versions, config/secret-file
  placement, env vars by name only — no values in this note)._
- **Rollback:** _TBD at deploy time (revert the milestone branch / restore
  the previous config; secret refs are additive, so a config without them
  still loads)._
- **Verification:** _TBD at deploy time (green
  `bun run format && bun run typecheck && bun run lint && bun run test:coverage`
  on the exact deployed head, plus the live probes recorded here once run)._

## 2026-12-29 — Milestone 2: admin listener, TLS, version, `/v1/tiers`

- **Branch:** `feat/m2-admin-tls` (not yet deployed to production; pending the
  H4 gate above).
- **Summary:**
  - Version/commit metadata: `src/version.ts`, `ccpp --version` / `ccpp version`,
    `GET /api/hello` JSON `{status, version, commit}` (HEAD stays 204);
    `package.json` 0.2.0; Dockerfile build args `CCPP_VERSION`/`CCPP_COMMIT`.
  - Native TLS support: `server.tls` / `admin.tls` config (`certFile`/`keyFile`,
    key file owner-only 0400/0600), `loadTlsMaterial` loader, `startListeners`
    seam for both listeners; admin without TLS only on loopback (non-loopback
    downgraded to 127.0.0.1 with warning); listener-topology changes on config
    reload save and log `restart required for listener changes`.
  - Surface split (R23): inference listener serves `/v1/messages`,
    `/v1/messages/count_tokens`, `/v1/models` + `/v1/tiers` (inference-key
    gated) and public `/api/hello` only; management surface (HTML shells,
    `/status.json`, `/api/config*`, `/api/providers/status`, `/api/logs/*`,
    `/api/chat`, `/metrics`) runs on the admin listener with its own admin key
    (`admin.keys`); inference keys no longer authorize management; no `admin`
    block → management routes 404.
  - R3 routing view: `GET /v1/tiers` returns per-tier candidates/available/
    resolution/reasons in config order; `/v1/models` virtual entries carry the
    same candidates/available/reasons; blocked candidates excluded from the
    public responses (R2 structured view).
  - Caller identity: matched inbound key label stored in request context
    (`callerKeyLabel`) for later telemetry; `/api/chat` authenticates via the
    admin key.
  - CLI/UI: admin URL/port (`ADMIN_PORT`, `CCPP_ADMIN_URL`, `CCPP_TLS_CA_FILE`)
    + admin key file (`ADMIN_KEY_FILE`) for `status`/`ping`/`doctor`;
    `config-claude`/`setup` read `PROXY_INBOUND_KEY_FILE` (preferred) or legacy
    `PROXY_INBOUND_KEY`; generated secrets written under `secrets/` (dir 0700,
    files 0600); Web UI prompts for the admin key and uses authenticated
    requests on admin pages; healthcheck HTTPS-capable (2xx-only).
- **Docs:** Hand-updated in this milestone (no doc generator; deviation
  recorded per #1090): `AGENTS.md` (compose `PROXY_INBOUND_KEY_FILE` `:?` gate,
  split listeners/admin key/TLS, `/v1/models` + `/v1/tiers` inference-key gated,
  `/status.json` admin-only, CLI `ADMIN_PORT`/`ADMIN_KEY_FILE`/`CCPP_ADMIN_URL`/
  `CCPP_TLS_CA_FILE`, degraded admin key warnings), `docs/threat_model.md`
  (admin key gates management; inference key gates inference only; blast-radius
  and rotation sections), `docs/interfaces.md` (`/api/hello` JSON + HEAD,
  `/v1/tiers`, admin listener route tables/auth, `startListeners` seams), and
  `README.md` (ports, TLS, admin key, CLI, registry/admin UI).
  `config.example.jsonc` / `.env.example` / `docker-compose.yml` were also
  updated for file-backed keys, the example admin block and admin env vars.
  Explicitly deferred to Tasks 6.1/6.4: `docs/VIRTUAL_MODELS.md`, the remaining
  generated-layout docs (`docs/architecture.md`, `docs/components.md`,
  `docs/data_models.md`, `docs/workflows.md`, `docs/index.md`), and the full
  production declaration/runbook documentation.
- **Prerequisites:** _TBD at deploy time (TLS cert/key paths, admin key file
  path, `ADMIN_PORT`, updated `.env` / compose wiring — names only)._
- **Rollback:** _TBD at deploy time (revert milestone branch, restore previous
  compose/config/`.env`, remove admin listener exposure)._
- **Verification:** _TBD at deploy time (green
  `bun run format && bun run typecheck && bun run lint && bun run test:coverage`
  on the exact deployed head, HTTPS `/api/hello`, auth-separation probes,
  `/v1/tiers` checks — recorded once run)._

## 2026-12-30 — Milestone 3: reasoning effort, clones, DeepSeek wire (R4–R8, H1)

- **Branch:** `feat/m3-reasoning` (not deployed to production; rollout is
  manual by the owner per the 2026-12-29 directive).
- **Summary:**
  - Shared reasoning capability/translation module (`src/effort.ts`): full
    ladder `minimal|low|medium|high|xhigh|max` (minimal→low on surfaces
    without it), documented maps per wire (`output_config`,
    `anthropic_reasoning_effort` DeepSeek, `openai_reasoning_effort` zaiWire,
    `none`), invalid ladder values and unsupported explicit effort controls
    rejected 400 naming the provider, precedence client
    `output_config.effort` > `ccpp_reasoning_effort` > thinking-disabled
    `to-low` rewrite > inbound-key `defaultEffort` (R6) > provider
    `reasoning.defaultEffort` (R5); `effectiveEffort` reported only when
    actually emitted.
  - Config `reasoning` block validation (wire/type compatibility) and
    serialization; legacy `passthroughOutputConfig` /
    `mapThinkingDisabledToLow` / `defaultOutputConfigEffort` / `zaiWire` map
    to resolved capabilities; absent external block = `wire: "none"`.
  - Passthrough/mantle/converse call the single preprocessor; DeepSeek
    anthropic wire emits top-level `reasoning_effort`, passes `thinking`
    through, removes `output_config`; Bedrock keeps native behavior and
    rejects `ccpp_reasoning_effort`; `count_tokens` bodies carry
    key/provider default effort on passthrough (DeepSeek live-verified).
  - Clone providers (`cloneOf`): inherit transport/credential pool/capability
    from a base external provider, override only `reasoning`/display `name`;
    shared `credentialScope` cooldown/quota/account-scoped/serving state;
    discovery once per base mapped under base + clone ids; serialization emits
    only `{cloneOf, name?, reasoning?}`. External provider keys/`cloneOf`
    targets validated `^[a-zA-Z0-9_-]+$` (previously loose dotted keys now
    fail structurally).
  - Live verification (DeepSeek flash only): native id `deepseek-flash`
    confirmed via `/v1/models`; six real fixtures captured
    (`tests/fixtures/deepseek-effort-*.json`); live suite
    `RUN_LIVE=1 bun test tests/deepseek.test.ts` 17/17 (ladder levels incl.
    minimal/xhigh/max + thinking disabled/enabled through the proxy).
  - Docs: AGENTS.md reasoning-effort/clone/DeepSeek facts updated (no doc
    generator; full docs sync remains Tasks 6.1/6.4).
- **Behavior notes:** `wire: "none"` now rejects explicit client effort
  controls (`output_config.effort`, `ccpp_reasoning_effort`) with a 400 naming
  the provider — pre-M3 these were silently stripped; legacy provider default
  now applies when a client sends `thinking:{type:"disabled"}` without a
  to-low policy (Meta configs with to-low unchanged); `provider default +
  disabled thinking` note recorded; config Web UI does not yet edit clone-only
  provider shapes (JSONC works). DeepSeek `thinking` was live-probed only for
  `enabled`/`disabled`; `budget_tokens`/adaptive behavior is to be verified at
  the M6 rollout.
- **Prerequisites:** _TBD at deploy time (none beyond existing config; new
  `ds-*` provider clones/tiers live in the M6 declaration)._
- **Rollback:** _TBD at deploy time (revert branch: configs without
  `reasoning`/`cloneOf` still load and route via `wire: "none"`, but explicit
  effort controls on those providers return to the pre-M3 silent-strip
  behavior instead of a 400, and the DeepSeek anthropic wire returns to its
  pre-M3 pass-through)._
- **Verification:** Final-fix head DoD ran green on the exact tree of the M3
  final-fix commit: `bun run format` (186 files), `bun run typecheck` (clean),
  `bun run lint` (58 files clean), `bun run test:coverage` — 2014 pass, 51
  skip, 0 fail across 2065 tests in 105 files; coverage gate OK (56 src files,
  all 100% lines/functions). Exact 40-char head SHA: see the M3 final-fix
  commit on `feat/m3-reasoning` (and `task-3-final-fix-report.md`; the commit's
  own SHA cannot be embedded in a file it hashes). _Deploy-time TBD: DeepSeek
  effort per level via `ds-*` tiers and metadata `effective_effort`._

## 2026-12-30 — Milestone 4: limits, exact count, error contract, served-model header (R9–R16, R22)

- **Branch:** `feat/m4-limits-errors` (not deployed to production; rollout is
  manual by the owner per the 2026-12-29 directive).
- **Summary:**
  - Per-inbound-key limits (R11): `contextWindowTokens` rejects over-band
    requests with 413 `request_too_large` naming the key label, estimate and
    limit on the RAW inbound body estimate before parse/routing/optimizer/
    upstream; `maxOutputTokens` rejects numeric `max_tokens` over the limit
    with 400 naming label/limit; `/api/chat` unaffected.
  - Exact `count_tokens` near limit (R12): shared `countTokensForTarget` helper
    (count_tokens endpoint unchanged); at ≥ 90 % of key or candidate window,
    countTokens-capable passthrough candidates call provider `count_tokens`
    once per candidate before the message call; exact > key limit → 413 abort;
    exact > candidate window → skip candidate (all skipped → 413); count
    transport/upstream failure → warn + estimate fallback; auth/429 surfaces
    via normal message attempt/failover. Trigger uses post-optimizer preview
    estimate (prod optimizer off); exact-window skips consume attempt slots as
    documented for the plan-size rule.
  - Error contract (R14–R16): all non-2xx upstream statuses unchanged with
    `Upstream <status>`; final context-too-long 400 → 413
    `request_too_large` preserving wording (SSE `data:` wording extracted), with
    the original `UpstreamError` kept as `cause` so opt-in upstream-error
    capture continues recording raw bodies (e.g. z.ai 1261); final transport
    failures typed as 504 `Upstream timeout (upstream_timeout)` / 502
    `Upstream unreachable (upstream_unreachable)` via cause-chain classifier
    (client abort stays 499); all-keys-cooldown 429 + `Retry-After` pinned
    (direct and virtual tiers, messages and count_tokens).
  - R22: successful `/v1/messages` and `/api/chat` responses carry
    `x-ccpp-served-model: <served canonical id>` (post-failover, streaming-safe,
    added after the capture tee; never on errors).
- **Docs:** AGENTS.md limits/error/header facts and `docs/interfaces.md` error
  taxonomy/header updated by hand (no doc generator; full sync remains Tasks
  6.1/6.4).
- **Prerequisites:** _TBD at deploy time (per-key limits and contextWindows
  live in the M6 declaration)._
- **Rollback:** _TBD at deploy time (revert branch; clients switch from 500 to
  typed 504/502 for transport failures and from final 400 to 413 for
  context-too-long — both intended R14/R15 behavior)._
- **Verification:** DoD green at branch head `fe4569f` / docs commit on top:
  `bun run format && bun run typecheck && bun run lint && bun run test:coverage`
  → 2114 pass / 51 skip / 0 fail, coverage gate OK (57 src files 100 %/100 %).
  One first coverage run had a single unreproduced test failure; two subsequent
  full runs plus two isolated runs of the M4-touched suites (117 pass each)
  were clean (likely a load-timing test under instrumentation — watch for
  recurrence). Live checks on the deployed head remain for the owner's manual
  rollout (413 over 600000 and per-key bands; 413/504/502/Retry-After contract
  probes; `x-ccpp-served-model` header).

## 2026-12-30 — Milestone 5: telemetry — JSON logs, metadata record, metrics, TTFB, capture defaults (R10, R17–R21)

- **Branch:** `feat/m5-telemetry` (not deployed to production; rollout is
  manual by the owner per the 2026-12-29 directive).
- **Summary:**
  - JSON logs (R19): one JSON object per line
    `{ts, level, msg, ...fields}` (stdout debug/info, stderr warn/error); inside a
    request scope every line auto-carries `requestId` and caller `keyLabel`
    (`callerKeyLabel`, when set); explicit fields win; serving provider key
    remains `key` (`provider/label`).
  - `request_metadata` record (R17/R10/R20): new SQLite table (no migration)
    written by the writer worker/inline path; one row per authenticated
    inference request (`/v1/messages`, `/api/chat`), success or failure,
    **independent of `logging.capture.*`** (capture modules default OFF, R21).
    Fields: caller/serving key labels, requested/served model, provider, tier,
    status, error_class, `requested_effort`/`effective_effort`,
    input/output/cache-read/cache-creation/thinking tokens,
    estimated_input_tokens (post-optimizer guard estimate — equals the raw
    inbound estimate while the optimizer is off; this reconciles spec §2's raw
    key-limit basis with §4.2's guard estimate, and key limits still enforce on
    the raw inbound estimate before routing), exact_input_tokens (near-limit
    count), TTFB, latency, failover attempts, streamed, backend/path; no
    prompt/body/header content. Retention uses `logging.retentionDays` (0 =
    keep).
  - Response observer (single tee): pull-driven, byte-identical stream, TTFB at
    first non-ping data event/chunk forwarded to client (synthetic
    `event: ping` / `{"type":"ping"}` keepalives from Path P keepAliveTee and
    Paths C/M AnthropicSseEmitter are excluded), usage parsed from JSON/SSE
    (incl. cache_creation/thinking); capture-on path shares the same tee (no
    double tee); client cancel still records metadata/metrics; exactly one
    metric observation per /v1/messages + /api/chat request (success or
    failure, capture/logging on/off); server completion log gains `ttfbMs`.
  - Metrics (R18–R20): `ccpp_requests_total{provider,model,status,key_label,tier}`
    and token families gain `key_label`/`tier` (defaults unknown/direct),
    shared 100-pair `(key_label,tier)` admission (overflow `other`/`other`)
    alongside the existing 200-pair model cap; global
    `ccpp_ttfb_ms_sum`/`ccpp_ttfb_ms_count` (finite non-negative only).
  - `/api/logs/metadata` (admin key, admin listener): `days` 1..90 default 7,
    `key`/`tier` exact filters, `limit` 1..5000 default 500, `offset` ≥ 0 →
    `{days, limit, offset, rows, total, byKey}`; summary per key/tier incl.
    tokens, averages, errors, requested/effective effort.
  - Log permissions (R21): logging root/session dirs 0700, all written files
    0600 (bodies, index.db + WAL/SHM/journal, spool, cooldown state,
    upstream-error files), startup + 6h sweep tighten existing trees
    (symlinks skipped), disabled store touches nothing.
  - Capture defaults: `DEFAULT_LOG_CAPTURE` and `config.example.jsonc` all
    false (systemPrompts/chatTurns/upstreamErrors).
  - Carry-over: pre-routing failure rows (e.g. 413 key limit) now carry the
    canonical requested model id and the raw inbound `estimated_input_tokens`.
  - Validation order (`dispatchMessages`): body JSON, `limits`, `max_tokens`
    and canonical `model` (400 on missing/malformed model) run BEFORE
    key-limit enforcement (413), so a request with a missing/malformed `model`
    and an over-key-limit body now answers 400 before 413.
- **Docs:** AGENTS.md telemetry/logging section and `docs/interfaces.md`
  route table hand-updated (no doc generator; full sync Tasks 6.1/6.4).
- **Prerequisites:** _TBD at deploy time (production declaration keeps
  `logging.enabled: true` with capture all false; ensure `./logs` mounted and
  writable)._
- **Rollback:** _TBD at deploy time (revert branch; `request_metadata` is a
  new table ignored by older code; older log format text lines return)._
- **Verification:** DoD green at branch head `c1cda27` / docs commit on top of
  `c1cda27`: `bun run format && bun run typecheck && bun run lint &&
  bun run test:coverage` → 2231 pass / 51 skip / 0 fail, coverage gate OK
  (59 src files 100 %/100 %). Includes the whole-branch review fixes (TTFB at
  first non-ping data event/chunk, parse-failure warns quote no body token,
  pre-routing 413 rows carry raw `estimated_input_tokens`). Live verification
  remains for the owner's manual rollout (JSON log lines with keyLabel,
  `/api/logs/metadata` rows with capture off and requested/effective effort per
  DeepSeek level, `/metrics` labels + TTFB, log modes 0700/0600).

## 2026-12-30 — Milestone 6: declaration, doctor, compose, docs (R26, H1)

- **Branch:** `feat/m6-declaration` (rollout is Owner-manual per the 2026-12-29
  directive / H4; the agent prepares the declaration/runbook only and never
  touches `.90`).
- **Summary (Task 6.1 — declaration + config tests):**
  - New secret-free production declaration `deploy/config.jsonc` (copied to
    `.90`'s `/volume1/docker/ccpp/config.local.jsonc` during rollout): server
    `127.0.0.1:8787` with native TLS path refs (`TLS_CERT_PATH`/
    `TLS_KEY_PATH`); admin listener port 8788 with owner key file
    (`CCPP_ADMIN_KEY_PATH`, inherits `server.tls`); providers `bedrock`
    (`BEDROCK_API_KEY_FILE`), `deepseek` (`DEEPSEEK_API_KEY_FILE`,
    `reasoning.wire: anthropic_reasoning_effort`, `contextWindows`
    `^deepseek-` 600000) + `cloneOf` clones `deepseek-max`/`deepseek-high`/
    `deepseek-low` (`defaultEffort` max/high/low, shared credential scope,
    inherited contextWindows), `zai` on the SAME native Anthropic wire as the
    current production config (`type: "anthropic"`, bearer,
    `https://api.z.ai/api/anthropic`, `countTokens: true`,
    `https://api.z.ai/api/paas/v4/models`, `accountScoped: true`,
    `reasoning: {wire:"none"}`, no `zaiWire`; 2-entry live pool
    `ZAI_API_KEY_FILE`/`ZAI_API_KEY_SECONDARY_FILE` labels primary/secondary,
    tertiary..quinary documented optional future entries; GLM-5.x 1M window;
    `zaiWire`/OpenAI-wire effort stays opt-in for a `type: "openai"` z.ai
    provider), `eurouter` (`^kimi-k3` 1048576,
    `^kimi-k2` 262144), `gemini` and `mistral` (verified contextWindows),
    each non-reasoning provider `reasoning.wire: "none"`; **no `meta` provider**
    plus `blockedModels: ["meta.*", "*muse-ember*"]`; tiers `sonnet-like`/
    `haiku-like` → `deepseek.anthropic.global.deepseek-flash`, `opus-like`/
    `fable-like` → `zai.anthropic.global.glm-5.4` (GLM-first),
    `deepseek.anthropic.global.deepseek-flash`,
    `eurouter.openai.global.kimi-k3.1-pro` (third candidate = dated Owner
    decision 2026-12-29; H2 compliance basis to be confirmed before rollout),
    `ds-max`/`ds-high`/`ds-low` → the matching clone's `deepseek-flash` id;
    inbound keys = owner (`PROXY_INBOUND_KEY_PATH`, no limits) + 13 role keys
    (`CCPP_KEY_<ROLE>_PATH`) with the R6/R11 limits/defaultEffort matrix;
    `logging.enabled: true` with all capture modules false; `limits`,
    `maxFailoverAttempts: 8`, `stickySessions`, `servingChangePing: true`,
    `chatPage: {enabled: true}` preserved.
  - `config.example.jsonc` synced to the schema/declaration shape: inbound key
    object example, active `blockedModels`, `reasoning`/`contextWindows` on
    providers, DeepSeek clone examples, `ds-max`/`ds-high`/`ds-low` tiers,
    documented `server.tls` sample, Meta provider + Meta/Ember tier candidates
    removed, capture modules all false.
  - Validator fix (`src/config.ts` `validateInboundAuth`): an inbound key
    object whose `keyFile` path env ref resolves empty is filtered like an
    empty key, so missing inbound key paths still mint an ephemeral key
    (declaration/example load with unset path env vars).
  - Tests: new `tests/deploy-declaration.test.ts` (hermetic load with temp
    0600 secret files; exact tiers, clones/credential scope, reasoning wires,
    contextWindows, 13 role keys + owner, admin/TLS/logging, structured R2 —
    no blocked candidate/provider, blocked ids never route, `/v1/tiers` +
    `/v1/models` exclude them; no secret-looking literals; every credential/
    key path is an env ref; `.env.example` documents every `*_FILE`/`*_PATH`
    variable used); `tests/tiers-contract.test.ts` extended to pin R1 for the
    declaration and the example-config shape (incl. `ds-*`); example/test
    expectations updated for the object-key form.
- **Summary (Task 6.2 — doctor validation + `--config`):**
  - `doctor --config <path>` (also `--config=<path>`) loads that config via the
    real `loadConfig` with env = process env overlaid with the project-root
    `.env`, prints the version+commit (`src/version.ts`) and env/config paths,
    skips the admin reachability probe in offline `--config` mode, and returns
    exit code 1 on invalid/missing config or any error-level diagnostic.
  - Exported pure seam `doctorConfigDiagnostics(config, env, opts)` (returns
    `{level: ok|info|warn|error, line}[]`, no network): existing
    ephemeral/loadWarning/provider diagnostics plus secret-ref checks (file refs
    read via `readSecret`: missing env/file, owner-only mode failure, empty
    file → error, except the optional Bedrock credential — missing env/file or
    empty → `bedrock disabled` warning (exit 0), loose permissions or
    unreadable existing file → error; literal and legacy `${VAR}` refs →
    warning; never prints values), TLS material via `loadTlsMaterial`
    (missing/unreadable/loose key → error; absent `server.tls` → warning;
    independent `admin.tls` check), admin block/keys + effective-TLS loopback
    rule (loopback/no-TLS → warning; non-loopback admin host — `admin.host`,
    `ADMIN_HOST`, or inherited `0.0.0.0` — without effective TLS → **error**),
    per-provider missing `contextWindows`
    → warning, `blockedModels` matches in `virtualModels`/providers/Bedrock
    → **error**, log tree modes under `logging.dir` (dirs 0700 / files 0600
    owner-only; symlinks skipped; missing dir → info), listener/port checks
    (config + `PORT`/`ADMIN_PORT` env overrides, conflicts, invalid host/port),
    Bedrock dev-mode AWS env credential warning.
  - Plain `doctor` prints a soft admin reachability probe (`/status.json` via
    `resolveAdminEndpoint` + `ADMIN_KEY_FILE`; reachable → ok, unreachable or
    fetch failure → warning only) so offline config checks never fail on a
    stopped proxy.
  - Tests: new `tests/doctor-config.test.ts` (pure diagnostics for every rule
    incl. injected fs failure paths, CLI `--config` valid exit 0 / blocked tier
    exit 1 / loose log modes exit 1 / non-loopback admin without TLS exit 1 /
    missing bedrock env exit 0 / missing config exit 1, admin probe
    reachable/unreachable/failing/skipped, no secret sentinel in output);
    `parseArgs` tests updated for the `configPath` field.
- **Docs:** Hand-updated in this milestone (no doc generator; deviation
  recorded per #1090): `AGENTS.md` (production declaration + Owner-manual H4
  rollout, verified context-window values with official source URLs, Meta/
  Ember blocked note, empty inbound `keyFile` path filtering, `doctor
  --config` diagnostics), `docs/VIRTUAL_MODELS.md` (`ds-*` tiers, `cloneOf`
  providers, `blockedModels`, inbound key limits), `README.md` (declaration,
  secret refs, blocked list, reasoning/clone/contextWindows, `doctor
  --config`), `.env.example` (all declaration `*_FILE`/`*_PATH` variables),
  `config.example.jsonc`. Full docs sync / deploy note completion in Task 6.4.
- **Behavior notes:** `zai` in the declaration stays on the native Anthropic
  wire (same as the current production config and verified provider facts), so
  discovery/listing and the `zai.anthropic.global.glm-5.4` tier candidate share
  the same canonical id/backend; `reasoning: {wire: "none"}` rejects explicit
  effort controls 400. Config loading with unset `${*_PATH}`/`${*_FILE}` env
  vars degrades (inbound keys → ephemeral, admin → no admin listener,
  providers inactive) as documented. (Task 6.1 fix review: an earlier draft
  switched declaration `zai` to `type: "openai"`/`zaiWire`; reverted to the
  native anthropic wire per the coordinator ruling — same tiers/providers as
  today.)
- **Prerequisites:** _TBD at deploy time (owner-manual rollout per Task 6.5:
  `/volume1/docker/ccpp/secrets/*` 0600 owner 1002:10 for provider keys, admin
  key, owner inbound key and 13 role key files; TLS cert/key paths; `.env`
  carries only `*_FILE`/`*_PATH` paths; config copied from `deploy/config.jsonc`;
  H2 compliance confirmation for the EUrouter third candidate; compose/Dockerfile
  changes from Task 6.3)._
- **Rollback:** _TBD at deploy time (restore the backed-up
  `config.local.jsonc`/`.env`/compose and the previous image tag; the
  declaration is additive and older configs without `blockedModels`/clones/
  reasoning still load)._
- **Verification:** Task 6.1 tree DoD green: `bun run format && bun run
  typecheck && bun run lint && bun run test:coverage` → 2255 pass / 51 skip /
  0 fail, coverage gate OK (59 src files, all 100% lines/functions). Includes
  the new declaration/R2/R1/tiers-contract tests. Task 6.2 tree DoD green:
  same command → 2296 pass / 51 skip / 0 fail, coverage gate OK (59 src files,
  all 100% lines/functions), including `tests/doctor-config.test.ts`.
  _Deploy-time TBD: live
  `/v1/tiers` + `/v1/models` structured no-Meta/Ember check, HTTPS health/
  TLS, per-role key limits, metadata/effort verification (Task 6.5 runbook)._

## 2026-12-30 — Milestone 6 completion: final docs sync + rollout runbook prep (Tasks 6.4 / 6.5-prep)

- **Branch:** `feat/m6-declaration` (not deployed; rollout is Owner-manual
  per the 2026-12-29 directive / H4 — the agent prepared everything and did
  not touch `.90` in any way).
- **Shipped summary (M6.1–6.4):**
  - 6.1 secret-free production declaration `deploy/config.jsonc` + schema sync
    (see the M6 entry above).
  - 6.2 `doctor --config` offline validation (see the M6 entry above).
  - 6.3 compose/Dockerfile/`.env.example` production shape (see commit
    `db14c27`), plus the 6.4 fix: `CCPP_COMMIT` removed from compose
    `environment:` (build arg baked into image ENV only, so `/api/hello`
    reports the real commit in-container) and the compose-env test updated.
  - 6.4 final docs sync: stale pre-M2–M6 claims corrected across
    `docs/architecture.md`, `docs/components.md`, `docs/workflows.md`,
    `docs/data_models.md`, `docs/interfaces.md`, `docs/threat_model.md`,
    `docs/VIRTUAL_MODELS.md`, `docs/codebase_info.md`, `docs/dependencies.md`,
    `docs/review_notes.md`, `docs/index.md`, `README.md`, `AGENTS.md` —
    two-listener split (`startListeners`; `/status.json` admin-only,
    `/v1/models` + `/v1/tiers` inference-key gated, `PROXY_INBOUND_KEY_FILE`
    compose `:?` gate), `/api/logs/metadata` (admin) + `request_metadata`,
    `x-ccpp-served-model`, `cloneOf` + `reasoning` block (legacy
    `passthroughOutputConfig`/`mapThinkingDisabledToLow` documented as mapped
    input flags, never `RouteTarget` fields; `wire: "none"` 400 semantics),
    secret refs (`${NAME_FILE}`/`keyFile`), TLS listeners, metrics
    `key_label`/`tier` labels + `ccpp_ttfb_ms_*`, per-key limits and the
    504/502/413 error contract, Meta consistently recorded as blocked in
    production (`blockedModels`; retained fixtures/facts for reference only),
    and README's shipped-config provider list corrected (no `meta`).
  - 6.5 preparation half: `docs/rollout-runbook.md` written (below).
- **Docs deviation:** the `docs/` set remains **hand-maintained — there is no
  doc generator in this repo**; every milestone updates the affected docs by
  hand in the same change. This deviation stays in force (noted here and in
  `docs/index.md` Maintenance).
- **Prerequisites:** [`docs/rollout-runbook.md`](rollout-runbook.md) — the
  complete Owner-manual runbook for `.90` (preconditions/gates incl. green DoD
  on the exact head + swarm readiness, timestamped backups + rollback image
  tag, secret-file migration under `/volume1/docker/ccpp/secrets/` 0600
  owner 1002:10 with path-only rewritten `.env`, private-CA TLS with SAN
  `IP:192.168.1.90`, build via `CCPP_VERSION`/`CCPP_COMMIT` build args,
  local-client update, verification checklist, rollback, swarm handoff).
- **Rollback:** `docs/rollout-runbook.md` §9 (restore backed-up
  config/`.env`/compose, retag the `rollback-pre-m6-<TS>` image, recreate;
  old image+config resume legacy behavior and ignore the `request_metadata`
  table if the logs volume is kept).
- **Verification:** _TBD at deploy time by owner (runbook checklist)_
  (`docs/rollout-runbook.md` §7: HTTPS health version/commit, structured
  `/v1/tiers` drift check incl. `ds-*` and no blocked ids, auth separation,
  `docker inspect` path-only env, 413 over 600000 + role band, metadata
  requested/effective effort per DeepSeek level, JSON logs keyLabel-only,
  `/metrics` labels/TTFB, `x-ccpp-served-model`, existing tier sessions 200,
  honest WebSearch/WebFetch check with Meta excluded, log modes 0700/0600,
  `doctor --config` exit 0).
- DoD evidence: green on the final M6 branch head before merge (incl. docs-only review-fix commits `2a1d486`/`e015b7f`): `bun run format && bun run typecheck && bun run lint && bun run test:coverage` → 2307 pass / 51 skip / 0 fail, coverage gate OK (59 src files 100 %/100 %)

## 2026-12-30 — add-on: dual HTTP/HTTPS inference listeners (branch `feat/dual-inference-tls`)

- **Branch:** `feat/dual-inference-tls` (base `main` @ `7936aec`; not deployed —
  rollout remains Owner-manual per H4 directive 2026-12-29; the agent did not
  touch `.90` in any way).
- **Rationale (Owner directive 2026-12-30 / spec amendment H5):** the Owner's
  home `~/.claude/settings.json` must remain unchanged (`http://192.168.1.90:8787`,
  plain HTTP LAN, no CA/TLS override), while the swarm requires TLS (R25/H3).
  Production therefore supports BOTH inference schemes simultaneously:
  **8787 plain HTTP inference** (same handler; explicit Owner-accepted R25
  exception, startup warning), **8789 HTTPS inference** on the new config
  `server.tlsPort` (same handler, `server.tls`) for swarm clients
  (`https://192.168.1.90:8789` + CA trust), and **8788 admin HTTPS** unchanged
  (inherits `server.tls`).
- **Implemented:**
  - Config: `server.tlsPort` (integer 1..65535, requires `server.tls`, must
    differ from `server.port`/`admin.port`; config-only, serialized and
    round-tripped). Without `tlsPort`, `server.tls` keeps the original
    single-listener HTTPS behavior on `server.port`.
  - `src/server.ts::startListeners` returns `{ inference, inferenceTls?, admin? }`;
    resolves all listener plans (and TLS material, env-override port conflict
    checks) before any `serve` call; logs a startup warning
    `plain HTTP inference listener enabled on <host>:<port>` (non-loopback adds
    LAN plaintext + points TLS clients at `https://<host>:<tlsPort>`).
    `listenerTopologyKey` includes `tlsPort`/dual mode (reload warns `restart
    required for listener changes` when it changes); `installShutdownHandlers`
    stops all three servers; `main()` logs `http://`/`https://` per listener.
  - Doctor (`src/cli/index.ts::doctorConfigDiagnostics`): dual mode emits a
    WARN informational line (loopback: plain HTTP enabled on host:port, HTTPS
    on `https://host:tlsPort`; non-loopback notes LAN plaintext exception);
    never an error (doctor exits 0). Listener diagnostics validate `tlsPort`
    range, conflicts (incl. env `PORT`/`ADMIN_PORT` overlay) and
    `tlsPort`-without-`server.tls`. Local `cmdUp` readiness probe is dual-aware
    (probes plain HTTP on `PORT` when `tlsPort` is configured).
  - `deploy/config.jsonc`: `server` host `127.0.0.1`, `port` 8787, `tlsPort`
    8789, `tls` file refs; all providers/tiers/keys/blockedModels/logging
    unchanged. `config.example.jsonc` documents the optional dual mode.
  - Compose/Dockerfile: three ports published on `${BIND_IP:?}` + `127.0.0.1`
    (8787 plain, 8789 HTTPS via `${TLS_INFERENCE_PORT:-8789}:8789`, 8788
    admin); `EXPOSE 8787 8788 8789`; Dockerfile + compose healthchecks
    byte-identical, probing in order HTTPS 8789 (dual mode) -> HTTPS 8787
    (single-listener TLS) -> plain HTTP 8787 (dev), 2xx-only `HEAD
    /api/hello`. No new/changed secret env (compose
    `environment:` stays secret-free; dual mode needs no new env var).
  - Docs: `AGENTS.md` (ports, `server.tlsPort` dual semantics, doctor dual
    warning, R25 explicit 8787 exception, declaration description),
    `README.md`, `docs/interfaces.md`, `docs/architecture.md`,
    `docs/workflows.md`, `docs/components.md`, `.env.example`,
    `docs/rollout-runbook.md` (home settings unchanged + no settings restore
    on rollback; swarm base URL `https://192.168.1.90:8789`; HTTP 8787 +
    HTTPS 8789 + admin HTTPS 8788 verification; three-port publish check;
    §7.5 413 probes consistently on HTTPS 8789 using `jq --rawfile`, no
    `python3`), and a dated 2026-12-30 amendment (H5) in
    `docs/superpowers/specs/2026-12-29-swarm-requirements-design.md`.
  - Tests: config validation/serialization (requires tls, range, conflicts,
    absent keeps old shape); `startListeners` dual fake-serve order/host/port/
    TLS + env-port conflict pre-serve + real Bun.serve dual listeners +
    subprocess dual smoke (HTTP 8787 + HTTPS 8789 + admin 8788, warning on
    stderr); topology key on `tlsPort`; three-listener shutdown; doctor dual
    warn + exit 0 + crafted listener errors; declaration (`tlsPort: 8789`);
    compose/Dockerfile ports/EXPOSE/healthchecks; `cmdUp --local` dual
    readiness; example docs coverage.
- **Prerequisites:** _TBD at deploy time by Owner (Owner-manual rollout per
  H4; updated `docs/rollout-runbook.md`: sync new `deploy/config.jsonc` +
  compose/Dockerfile, rebuild image, three published ports on BIND_IP +
  loopback, TLS files/CA unchanged from M6 plan; home settings untouched)._
- **Rollback:** _TBD at deploy time by Owner (runbook §9: no local settings
  restore needed — home settings were never modified; restore backed-up
  config/`.env`/compose/Dockerfile and retag the previous image; swarm hosts
  must revert from `https://192.168.1.90:8789` to their pre-rollout base URL)._
- **Verification:** _Deploy-time TBD by Owner (runbook §7: HTTP 8787 and HTTPS
  8789 `/api/hello` + inference, admin HTTPS 8788 with admin key, unauthorized
  `/status.json` 404/401 checks, structured `/v1/tiers` drift check, 413
  probes on HTTPS 8789, metadata/logs/metrics, three-port `docker port`/inspect
  env path-only, in-container doctor exit 0 with dual-mode warning)._
- **Fix follow-up:** healthchecks (Dockerfile + compose, byte-identical) now
  probe in order HTTPS 8789 (dual) → HTTPS 8787 (single-listener TLS: `server.tls`
  without `tlsPort`) → plain HTTP 8787 (dev), so existing single-listener TLS
  Docker configs also pass; tests assert all three probes are present, unique,
  tried in that order, and still 2xx-only.
- DoD evidence: `bun run format && bun run typecheck && bun run lint && bun run test:coverage`
  → 2328 pass / 51 skip / 0 fail, coverage gate OK (59 src files 100 %/100 %),
  including the new dual-listener tests. Coverage allowlist updated only for
  line shifts (server.ts main/guards + cli/index.ts boot guard); no new masks.

## 2026-12-30 — .90 image swap (pre-rollout test) + zai/deepseek effort-mapping hotfix

- **Context:** Owner instructed build-on-`.90` + registry push + image replace
  without full config/secret/TLS rollout yet. Image built on `.90` from
  `main` @ `27fed9bfbfcdac13e7a521959bf322f7f6734e71` (`CCPP_VERSION=0.2.0`,
  arm64) and pushed to `192.168.1.190:5000/chimera/claude-code-provider-proxy`
  tags `sha-27fed9b…` / `latest` (digest `sha256:0482d569…cabf`). Registry CA
  installed on `.90` at `/etc/docker/certs.d/192.168.1.190:5000/ca.crt`.
- **Failure found on first image swap:** the new image with the OLD `.90`
  config rejected Claude Code's `output_config.effort` with `400 Provider
  "deepseek": reasoning effort is not supported` (old config has no `reasoning`
  blocks → wire `none`). Container was rolled back to the old image
  (`f4b5bb77…`) immediately.
- **Hotfix:** `.90` `config.local.jsonc` backed up to
  `config.local.jsonc.bak-newimage-20261230T062921Z`, then `reasoning: { "wire":
  "anthropic_reasoning_effort" }` added to `deepseek` and `zai`. z.ai native
  Anthropic wire live-probed 2026-12-30: baseline, `reasoning_effort:"high"`,
  `output_config:{effort:"high"}`, `thinking:{type:"disabled"}` → all 200.
  Repo declaration/example/tests/docs updated to the same zai mapping
  (spec amendment 2026-12-30b).
- **Validation before re-applying:** canary container on `127.0.0.1:18787`
  (same new image, old config + hotfix, temp logs): `sonnet-like` baseline /
  `output_config.effort:"high"` / `ccpp_reasoning_effort:"xhigh"`,
  `opus-like` `output_config.effort:"high"`, `haiku-like` `output_config.effort:"high"`
  → all 200 with `x-ccpp-served-model`. Canary + temp env/logs removed.
- **Applied:** `claude-code-provider-proxy:local` retagged to the new image and
  container recreated via compose. Verified from `.90` (docker exec) and from
  the Mac through `http://192.168.1.90:8787/v1/messages` with
  `output_config.effort:"high"` → 200; `/api/hello` →
  `{status:"ok",version:"0.2.0",commit:"27fed9b…"}`; container healthy.
- **State after swap:** new image still runs the OLD `.90` compose/config
  (only 8787 HTTP, old tiers incl. Meta, old capture flags, no admin/TLS/
  blockedModels/role keys). Full production shape remains the Owner-manual
  runbook rollout (`docs/rollout-runbook.md`). Rollback tag:
  `claude-code-provider-proxy:rollback-20261230T062416Z` (`f4b5bb77…`).
- **Verification (DoD):** run on the repo state with this note; recorded on
  merge/push (expected: full `bun run format && bun run typecheck && bun run
  lint && bun run test:coverage` green, 100 % coverage gate).

- **2026-12-30 follow-up (repo only; no `.90` change):** after live
  `request_metadata` showed Claude Code always sends `output_config.effort`
  (`high`/`low`), the declaration/example were updated for the remaining
  OpenAI-wire providers: `gemini` -> `openai_reasoning_effort` (live-probed
  200), `eurouter` -> `openai_reasoning_effort` (UNVERIFIED: 402 insufficient
  balance on probe; re-check when funded), `mistral` stays `wire:"none"`
  (Mistral rejects `reasoning_effort` 400 "not enabled for this model" on
  ministral-14b-2512; explicit rejection at the proxy). Spec amendment
  2026-12-30c; `.90` was not touched.
