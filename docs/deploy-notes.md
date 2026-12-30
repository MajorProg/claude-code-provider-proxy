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
