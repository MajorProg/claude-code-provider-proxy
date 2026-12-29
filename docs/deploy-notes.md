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
