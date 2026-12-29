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
