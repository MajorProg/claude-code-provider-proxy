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
