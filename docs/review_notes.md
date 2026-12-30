# Documentation Review Notes

> Consistency + completeness review of the `docs/` set. This file is advisory —
> it records what was checked, remaining gaps, and recommendations. It is not
> part of the knowledge base an agent must load.

---

## Consistency check

Cross-document terms were reconciled across the docs set, root
[`README.md`](../README.md), and [`AGENTS.md`](../AGENTS.md):

- **Two-lane tests + coverage gate.** Docs consistently describe the hermetic
  lane (`bun run test:unit`; merge gate `bun run test:coverage` with
  `scripts/coverage-gate.ts` enforcing 100% lines/functions plus a stale
  allowlist self-check) and the opt-in live lane (`RUN_LIVE=1 bun test`). Live
  Bedrock suites FAIL loudly when `RUN_LIVE=1` lacks AWS creds; provider-key
  suites skip individually when their own key is absent.
- **Fixtures.** Captured fixtures now include the Meta passthrough/error (retained captures; production Meta blocked by `blockedModels`)
  responses, Bedrock Mantle reasoning fixtures (`openai-reasoning-*`), and real
  z.ai error bodies (`zai-error-*.json`). `scripts/capture-fixtures.ts` uses
  deterministic model selection and documents narrow capture modes
  (`CAPTURE_META_ONLY=1`, `CAPTURE_ZAI_ERRORS_ONLY=1`). Provider-specific error
  codes that cannot be triggered on demand (z.ai 1310/1313/1210/1261) are used
  only as marked inline classifier inputs from the verified-provider-facts
  table, not presented as captured fixtures.
- **Route tables + auth/CSRF.** `interfaces.md` (per-surface route tables incl.
  `/metrics`, `/v1/tiers`, `/api/logs/metadata`),
  `architecture.md`, and `AGENTS.md` agree on the `Route` shape, the
  inference/admin listener split (inference keys ≠ admin keys; `/status.json`
  admin-only, `/v1/models`+`/v1/tiers` inference-key gated),
  `exact()`/`prefix()` matchers, auth/CSRF flags, and the full HTML hardening
  headers (CSP + `nosniff` + `no-referrer`; Tailwind/Alpine CDN assets are
  version-pinned with SHA-384 SRI; CSP still allows inline/eval as a documented
  accepted residual).
- **Config degradation.** `${VAR}` docs agree everywhere: a bare unset/empty
  ref resolves empty **with a load warning** (provider/region inactive, boot
  never crashes); `${VAR:-default}` is the explicit-default form;
  `config.example.jsonc` ships logging/servingChangePing **off** to match code
  defaults (chatPage is enabled by the example; code default off when omitted).
- **Failover / virtual models.** HMAC-SHA256 experiment-arm bucketing with
  `CCPP_EXPERIMENT_ARM_SALT`, sticky-session affinity, default
  `maxFailoverAttempts` 8, 429+`Retry-After` when every key is cooled, quota
  marks + cooldown-state persistence, and `accountScoped` benching are
  described consistently in `VIRTUAL_MODELS.md` and `AGENTS.md`. Message-path
  retry semantics: `postJson`'s `retryConnectionErrors` defaults to
  `retryTransientStatus`, so message bodies are never replayed; `count_tokens`
  keeps transient retries without in-place 429 retries.
- **SSRF / transport.** `isSecureExternalUrl` + `assertSafeExternalOrigin`
  enforce HTTPS and block literal private/link-local/loopback/metadata hosts at
  config validation, route time, and discovery (loopback literals allowed for
  local dev; DNS rebinding out of scope); upstream redirects are refused.
  `AGENTS.md` and `threat_model.md` agree.
- **IR + shared serializers.** `irToAnthropicResponse` lives in
  `paths/relay.ts` and is shared by `converse.ts` and `mantle.ts`;
  normalization/MCP/context-optimizer and their ordering are described in
  `components.md`.

---

## Completeness gaps

These are known, deliberate limitations rather than documentation defects — they
are recorded so they are not mistaken for omissions.

1. **CLI process-orchestration is not unit-tested.** `src/cli/index.ts`
   command handlers that shell out to `bun`/`docker`/installers and
   `src/cli/deps.ts` cannot be exercised hermetically without real
   subprocesses. The **pure** CLI logic (arg parsing, `.env` read/write and
   dotenv-compatible parsing, `BIND_IP` derivation, pid/path/port/model helpers,
   base-URL resolution, config/token bootstrap, Claude-settings
   `buildClaudeEnv` + `writeClaudeSettings` with an injected settings path,
   backup collision handling) is unit-tested.

2. **External-provider fixtures are partial.** `tests/fixtures/` holds real
   Bedrock Converse / OpenAI / native-Anthropic responses including reasoning
   fixtures, retained Meta passthrough + error fixtures (production-blocked), and captured z.ai 401/400 error
   bodies. External providers (DeepSeek, z.ai, Gemini, Alibaba, EUrouter,
   Mistral, Moonshot) reuse the same translation paths, so they are covered
   structurally by the captured fixtures + per-provider routing unit tests;
   their live suites remain the source of truth for provider-specific quirks.
   Extend `scripts/capture-fixtures.ts` when a provider contract needs pinning.

3. **Defensive branches live in the coverage-gate allowlist.** The few genuinely
   unreachable/untestable branches (platform chmod arms, TypeScript-exhaustive
   `assertNever` defaults, SQLite finalize failure guard, catalog-refresh
   contract guard, server entrypoint body) are enumerated with exact line
   numbers and reasons in `scripts/coverage-gate.ts`. The gate's self-check
   fails if an allowlisted line becomes covered or a `funcs` allowance goes
   stale, so masks cannot silently hide regressions.

4. **z.ai quota/Fair-Usage/conversion-bug error bodies are not recapturable on
   demand.** 1310 (quota reset stamp), 1313 (Fair-Usage account block), 1210
   (conversion bug) and 1261 (context too long) are documented wordings from
   live observations; tests use them as marked failover-classifier inputs.

---

## Recommendations

- **Re-capture fixtures when a provider contract changes.** Run
  `bun run test:capture` (with live creds) after any upstream schema change so
  the hermetic lane keeps replaying authentic data.
- **Keep `AGENTS.md` "Custom Instructions" hand-maintained.** It is the binding
  source for project rules and verified provider facts; update the table when
  provider behavior is re-verified.
- **Update `docs/` after structural changes.** New modules/routes are already
  reflected in `components.md`, `interfaces.md`, `data_models.md`,
  `codebase_info.md`, and `workflows.md`.
- **Run the coverage gate locally** (`bun run test:coverage`) before pushing any
  change touching `src/`; the allowlist error message reports both newly
  uncovered lines and stale allowlist entries.
