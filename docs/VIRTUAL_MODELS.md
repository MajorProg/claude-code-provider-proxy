# Virtual Model Tiers & Provider Key Pools — Design

Status: **implemented** (2026-09-06; M6 added `ds-max`/`ds-high`/`ds-low`
DeepSeek clone tiers, `cloneOf` providers and `blockedModels` — see
`deploy/config.jsonc` and `tests/tiers-contract.test.ts`; hermetic suites
`tests/virtual-tiers.test.ts`,
`tests/failover.test.ts`, pool coverage in `config*`/`catalog-graceful`/
`server-dispatch`/`capture-wiring`/`cli-*`). The engine lives in `src/failover.ts`;
tier expansion in `src/router.ts` (`routeCandidates`/`virtualTierStatuses`);
pools validate/serialize in `src/config.ts`. This file is hand-maintained
— like the rest of `docs/`, which has **no doc generator** in this repo
(see the deviation notes in `docs/deploy-notes.md`).

## Problem

- Claude Code wants a small set of quality tiers (fast / workhorse / heavy), but
  the cheapest or best model per tier lives on different providers, and which one
  is *available* changes (quota, rate limits, disabled credentials, regional
  outages).
- A single provider account can have several API keys (e.g. a sponsored key plus
  personal keys) whose quota should be consumed in a chosen order.
- Model ids must never be hardcoded in `src/` (binding repo rule) — tiers and
  pools are pure config.

## Goals

1. Config-defined **virtual tiers** — `sonnet-like`, `haiku-like`,
   `opus-like`, and (for the Claude Code fable alias) `fable-like` — each an
   ordered fallback list of real canonical ids spanning providers.
2. **Key pools** per provider (and per region entry): an ordered credential
   list with labels, e.g. sponsor key first.
3. **Request-time failover** across keys and tiers, strictly pre-stream, with
   bounded attempts.
4. Zero behavior change for existing configs (single `credential:` = pool of one;
   no `virtualModels` block = no virtual ids).

## Config surface (all in `config.local.jsonc`)

The secret-free production declaration ships the full tier map at
`deploy/config.jsonc` (Owner copies it to `.90`'s `config.local.jsonc`; see
AGENTS.md "Production declaration"):

```jsonc
"virtualModels": {
  // Four R1 tiers stay addressable/listed. No Meta/Ember candidates (R2/H2).
  "sonnet-like": ["deepseek.anthropic.global.deepseek-flash"],
  "haiku-like": ["deepseek.anthropic.global.deepseek-flash"],
  "opus-like": [
    "zai.anthropic.global.glm-5.4",
    "deepseek.anthropic.global.deepseek-flash",
    "eurouter.openai.global.kimi-k3.1-pro"
  ],
  "fable-like": [
    "zai.anthropic.global.glm-5.4",
    "deepseek.anthropic.global.deepseek-flash",
    "eurouter.openai.global.kimi-k3.1-pro"
  ],
  // DeepSeek effort-clone tiers (H1): each resolves to the clone provider's
  // canonical id (shared credential pool/cooldown scope with `deepseek`).
  "ds-max": ["deepseek-max.anthropic.global.deepseek-flash"],
  "ds-high": ["deepseek-high.anthropic.global.deepseek-flash"],
  "ds-low": ["deepseek-low.anthropic.global.deepseek-flash"]
}
```

The `eurouter` third candidate in `opus-like`/`fable-like` is the dated Owner
decision 2026-12-29 (H1); compliance confirms its legal basis under H2 before
rollout.

### DeepSeek clones + reasoning capability

A clone provider is a minimal config entry that inherits transport, credential
pool, discovery and capability fields from a base external provider and
overrides only `reasoning` (provider-default effort) and an optional display
`name`:

```jsonc
"deepseek": {
  "type": "anthropic",
  "credential": "${DEEPSEEK_API_KEY_FILE}",
  "auth": "x-api-key",
  "baseUrl": "https://api.deepseek.com/anthropic",
  "countTokens": true,
  "modelsUrl": "https://api.deepseek.com/v1/models",
  "reasoning": { "wire": "anthropic_reasoning_effort" },
  "contextWindows": [{ "pattern": "^deepseek-", "tokens": 600000 }]
},
"deepseek-max": {
  "cloneOf": "deepseek",
  "reasoning": { "wire": "anthropic_reasoning_effort", "defaultEffort": "max" }
},
"deepseek-high": {
  "cloneOf": "deepseek",
  "reasoning": { "wire": "anthropic_reasoning_effort", "defaultEffort": "high" }
},
"deepseek-low": {
  "cloneOf": "deepseek",
  "reasoning": { "wire": "anthropic_reasoning_effort", "defaultEffort": "low" }
}
```

- Canonical ids use the clone id (`deepseek-max.anthropic.global.deepseek-flash`);
  discovery runs once per base and maps models under the base + every clone id.
- Cooldown/quota/account-scoped/serving-account state keys by `credentialScope =
  cloneOf ?? provider`, so a 429 on one clone benches the shared pool.
- Serialization emits only `{cloneOf, name?, reasoning?}`; a clone may not
  declare credentials/baseUrl/auth/type or any other inherited field.
- `blockedModels` (top-level canonical-id glob list) is enforced everywhere: a
  blocked candidate never resolves, is skipped in tier expansion (reason
  `blocked by policy`), and is omitted from the inference-key-gated
  `/v1/models` + `/v1/tiers` views. Candidate lists still keep config order; shared `/v1/tiers` reports
  `candidates`, `available`, `resolution` and `reasons` for drift checks.

### Inbound keys (R6/R11)

`inboundAuth.keys` accepts legacy strings or objects
`{label, key|keyFile, contextWindowTokens?, maxOutputTokens?, defaultEffort?}`.
The production declaration defines the owner key (`PROXY_INBOUND_KEY_PATH`, no
limits) plus 13 role keys (`CCPP_KEY_<ROLE>_PATH`) with per-key
`contextWindowTokens` (413 over-band) and `defaultEffort` (fallback effort when
the client sends none; precedence client `output_config.effort` >
`ccpp_reasoning_effort` > key `defaultEffort` > provider `defaultEffort`).

Key pools on a provider (and identically inside each `regions` entry):

```jsonc
"zai": {
  "type": "anthropic",
  "credentials": [
    { "credential": "${ZAI_API_KEY}",           "label": "primary" },
    { "credential": "${ZAI_API_KEY_SECONDARY}", "label": "secondary" },
    { "credential": "${ZAI_API_KEY_TERTIARY}",  "label": "tertiary" }
  ],
  "auth": "bearer",
  "baseUrl": "https://api.z.ai/api/anthropic",
  "countTokens": true,
  "modelsUrl": "https://api.z.ai/api/paas/v4/models"
}
```

Validation rules (extend the boot-resilience model — missing info degrades):

- `virtualModels` is optional; tier names are arbitrary config strings (never
  referenced in `src/`); entries must parse as canonical ids.
- A candidate whose env refs resolve empty is dropped from the tier at load with
  a load warning (the provider itself would be `inactiveReason` anyway).
- Pools: entries with empty credentials are filtered; a provider (or region)
  whose pool is entirely empty gets `inactiveReason: "no credentials"`.
  A flat `credential:` remains valid — normalized to a one-entry pool with
  label `"default"`. Incoming `label` values are kept (operator data), but
  labels are metadata only: never used for matching, never a secret.
- `serializeConfig` round-trips both blocks; credentials restored to `${VAR}`
  refs exactly like today (`${VAR}` refs, never literals, on the save path).

## Canonical id form

Virtual ids use the reserved provider name `virtual`:

```
virtual.anthropic.global.sonnet-like
└─provider└backend└prefix┘└─ tier name (arbitrary config string)
```

`route()` recognizes `provider === "virtual"`, expands the tier, and re-routes
the resolved real id through the normal path (P/C/M all work unchanged;
`count_tokens` resolves through the same expansion). `/v1/models` lists virtual
ids alongside real ones; the registry page shows each tier's current resolution.

## Resolution algorithm (per request)

1. Candidates = tier list, in config order, filtered at **routing time** to
   those that are *available*: provider present + not `inactiveReason` +
   credential pool non-empty + model present in the live catalog (for
   bedrock candidates) / provider active (external candidates).
2. For each candidate, its provider's key pool in config order.
3. Serve the first (candidate × key) combination that succeeds; see failover.

**Primary first, with two session-scoped exceptions (implemented).** Every
request re-walks the list from the top — EXCEPT a session's preferred
candidate (below) is moved to the front, and keys currently in cooldown are
skipped: a 429
marks the (provider, key-label) pair degraded — until the quota-reset time
when the 429 body names one (z.ai 1308/1310/1316-1321 `"limit will reset at
<UTC stamp>"` — parsed via `parseQuotaResetAt`, clamped to 1h so a recharged
account or renewed plan is re-probed within the hour and returns to the front
automatically), else for 5 minutes **±45s per-key jitter** so a benched herd
reinstates staggered rather than as a synchronized burst (`CredentialCooldownStore`
in src/failover.ts, unref'd TTL timers, shared across hot-reloads) — and
`buildAttempts` skips degraded entries. A key whose
whole provider-pool is cooled is skipped as a candidate; when EVERY usable key
of every routable candidate is cooled, the request answers **429
`rate_limit_error` + `Retry-After`** (the real remaining window to the earliest
reinstatement) — never a 404 — on both the messages and count_tokens paths.
Each 429 also records a **quota mark** (parsed reset stamp + arrival time,
`quotaSnapshot()`) that outlives the clamped cooldown so the `/providers` page
can show the provider-side reset date even after a key reinstates. Live
cooldowns + quota marks persist across restarts via
`<logging.dir>/cooldown-state.json` (labels + epoch ms only, atomic tmp+rename,
loaded best-effort at boot). A provider with `accountScoped: true` benches its
whole pool at once on an account-level 429 (parsed reset stamp or Fair-Usage
1313 signature) instead of cascading one 429 per key. The cooldown TTL is the
reinstate mechanism — a recovered key returns to primary automatically.
401/403 never start a cooldown (those are mis-configured keys, not quota).

### Session-sticky affinity + experiment arms (implemented)

Both key off the inbound `x-claude-code-session-id` header (absent ⇒ the
plain config order above, byte-identical to the pre-affinity behavior) and
both only REORDER — the full attempt set (every candidate × key, cooldowns
applied) always remains behind the preferred candidate.

- **Sticky affinity** (`stickySessions`, default **true**; `false`
  serializes, absent means true). A bounded in-memory LRU+TTL store
  (`SessionAffinityStore`, src/session-affinity.ts: 1000 pins, 60 min TTL
  from the last successful serve, shared across hot-reloads) remembers
  `(sessionId, tier) → servedModel`. On the next request of that session the
  pinned candidate's attempts go first — its prompt-cache prefix stays warm,
  whereas a mid-session provider switch forces a full conversation
  re-ingest. Recorded on success only; a pin that is no longer configured,
  no longer routable, or fully cooled is ignored. `count_tokens` neither
  reads a pin for recording nor records one.
- **Experiment arms** (`experiments` config: tier → candidate id → positive
  integer weight). A session's arm is a **keyed HMAC-SHA256** bucket
  (`experimentArmBucket`: first 4 bytes of
  `HMAC-SHA256(salt, "tier\0sessionId")`, big-endian) taken modulo the tier's
  total positive weight (`selectExperimentArm`): the same session always lands
  on the same arm for a given salt, different sessions split in weight
  proportion, and the arm candidate is ordered first with normal failover
  behind it. Keying prevents a client-chosen `x-claude-code-session-id` from
  deliberately picking (or reverse-mapping) an arm without the secret. The
  HMAC key is a per-process random 32-byte salt unless the operator sets
  `CCPP_EXPERIMENT_ARM_SALT` (a high-entropy value shared by every proxy
  instance); without it arms are stable per process, and across restarts a
  session may be reshuffled (acceptable for the in-memory sticky store).
  With sticky on, the first successful serve pins the session to its arm's
  candidate naturally. Unknown tiers/candidates and negative/non-integer
  weights are dropped at load with a warning (`droppedExperimentWarnings`);
  structural type errors fail fast.
- **Token-optimizer A/B arm** (`tokenOptimization.experimentActiveWeight` /
  `experimentControlWeight`, opt-in, only meaningful while the optimizer is
  enabled): the arm for `("token-optimizer", sessionId)` is the SAME keyed
  HMAC bucket (`selectOptimizerArm` in src/session-affinity.ts) over the two
  non-negative integer weights — a different hash input from any tier name,
  the same salt/keying, the same determinism guarantees. `active` runs the
  optimizer; `control` forwards the ORIGINAL body (no pruning, no frontier
  write) and still records `triggered: false` plus the size estimate. Both
  absent = no experiment (every session active); no session id = active; a
  zero weight never arms; all-zero weights warn at load and fall back to
  active; set-while-disabled warns at load. Results land in the
  `turn_optimizer` table and the `/api/logs/analytics` `optimizer` member.

### Context-window guard (implemented)

A provider may declare `contextWindows: [{pattern, tokens}]` (external
providers only, validated RegExp + positive tokens). At route time the
smallest matching `tokens` rides on the `RouteTarget`
(`contextWindowTokens`); the failover engine skips a candidate whose window
is smaller than the request's estimated input size —
`ceil(inbound JSON bytes / 2) × 1.1` (`estimateInputTokensFromBytes`), the
ONE shared calibrated estimate: 2 bytes/token measured on production
JSON/code/base64 traffic (the old `bytes/4` prose heuristic undercounted
~2.2x) plus a 10% safety margin, deliberately conservative (it counts JSON
scaffolding, tool schemas and base64 payloads as text and ignores output
reservation — set rule tokens with headroom). The same ruler drives the
token-optimizer threshold, so "fits the window" and "over the compaction
threshold" are one measurement. When NO candidate fits, the request answers
**413 `request_too_large`** naming the estimate instead of burning a billed
generation the upstream would reject.

The production declaration sets `contextWindows` on every external provider:
DeepSeek/clones `^deepseek-` 600000, z.ai GLM-5.x 1M, EUrouter kimi-k3
1,048,576 / kimi-k2 262,144, Gemini verified families (1M / 128K / 16K) and
Mistral verified families (1M / 256K / 128K). Verified values and official
source URLs are recorded in `AGENTS.md` ("Verified context-window values");
families without a documented figure carry no rule (never invented).

## Request-time failover (decided)

- **Triggers:** upstream `401 / 403 / 429` or connection-level failure
  (ECONNREFUSED, DNS, TLS, timeout on *connect*). NOT 5xx (avoids re-sending —
  and double-charging — long generations). Message-path `postJson` calls set
  `retryTransientStatus: false` and `retryRateLimit: false`; `retryConnectionErrors`
  defaults to `retryTransientStatus`, so the handler never replays a message
  body on any status or pre-header connection error — the failover engine owns
  advancement. (`count_tokens`, which does not generate, keeps transient
  status/connection retries in place, while still passing `retryRateLimit: false`.)
  One narrow 400 exception: a body matching known "context/input too long"
  wording (`isContextTooLong` — provider phrasings like "range of input length
  should be [1, N]", "context_length_exceeded", "prompt is too long") IS
  failover-eligible: the next tier candidate may have a larger context window
  and succeed. So is a 400 matching a KNOWN provider conversion-bug signature
  (z.ai `1210` "Invalid API parameter" — a server-side bug in their
  Anthropic-route converter that rejects occasional valid shapes): the
  identical request succeeds on the next candidate, so the bug is never
  surfaced.
- **Only before first byte reaches the client.** Once SSE streaming has begun,
  errors relay to the client as today; no mid-stream model or key switching.
  The existing `assertUpstreamOk` throw (paths/relay.ts) is the natural hook:
  a failure there means nothing was streamed yet.
- **Order of advancement:** next key (same model) → next candidate model → next
  provider, strictly in config order. Total attempts capped by
  `maxFailoverAttempts` (default **8**, valid range 1..16 — keep it ≥ the
  largest tier plan: a 5-key pool plus remaining candidates).
- Exhaustion surfaces the LAST upstream error to the client, unchanged in shape
  from today's relayed errors; the attempt chain (candidate + key label per
  attempt) is logged.

## Discovery with pools

Discovery uses the first pool credential; on a 401 it advances to the next key
for that attempt. SourceStatus stays per source as today. (A dead primary key
therefore doesn't blank the catalog.)

## Observability

- **Audible account-switch alert** (`servingChangePing`, default **off**; the
  shipped `config.example.jsonc` also keeps it false). The proxy itself runs
  headless in Docker and cannot reach the host's speakers, so the sound comes
  from a HOST-side watcher:
  - `/status.json` exposes `servingAccount` ("zai/secondary", labels only —
    null while nothing served / feature off);
  - `bun run cli ping [sound.aiff]` (run on the host, any terminal) polls it
    every 2s and plays a real sound on the default audio device when it
    changes — macOS via `afplay` (default
    `/System/Library/Sounds/Glass.aiff`), Linux best-effort via
    paplay/ffplay/play. Works for both run modes (targets the published
    port).
  The proxy ALSO writes a BEL byte + `SERVING ACCOUNT CHANGED from=… to=…`
  warn line (src/logging/serving-alert.ts), so a `logs -f` terminal with
  audible bell pings as well. The signal is the key (account), not the model —
  model alternation is normal traffic, not an event. The `/providers` page
  (backed by `GET /api/providers/status`) shows per-key cooldowns and quota
  reset dates.

- Every `request completed` log line carries the serving truth: the canonical
  id the client asked for (`requested=`, the virtual tier when applicable),
  the REAL canonical id that answered (`served=`), the serving pool key
  (`key=zai/secondary`), and the failover depth (`attempts=2`). The
  `requestId` correlates these with the per-attempt `failover attempt failed`
  / `upstream selected` lines. (AsyncLocalStorage context in
  src/logging/request-context.ts; key LABELS only, never values.)
- The **serving key's label** (never its value) is attached to the request log
  and the LogStore TurnRecord — cost attribution per key ("how much of today
  ran on the sponsor key").
- `/status.json` + `/api/config/status`: per-tier current resolution; per-pool
  state (key labels + which is primary). Registry page renders both.
- Virtual ids appear in `/v1/models` with an `aliasOf` field naming the current
  resolution.

## Claude Code integration — the full env-var family

The proxy CLI (`bun run cli config-claude` / `setup`) propagates the complete
model-variable family into Claude Code settings (verified against
code.claude.com/docs/en/model-config, 2026-09-06):

| Variable | Role | Pin (recommended) |
|---|---|---|
| `ANTHROPIC_MODEL` | Session model (3rd priority) | `virtual.anthropic.global.sonnet-like` |
| `ANTHROPIC_DEFAULT_MODEL` | Lowest-priority default (v2.1.236+) | `virtual.anthropic.global.sonnet-like` |
| `ANTHROPIC_DEFAULT_SONNET_MODEL` | `sonnet` alias + opusplan execution | `virtual.anthropic.global.sonnet-like` |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `haiku` alias + background tasks | `virtual.anthropic.global.haiku-like` |
| `ANTHROPIC_DEFAULT_OPUS_MODEL` | `opus` alias + **auto-fallback target on third-party providers** | `virtual.anthropic.global.opus-like` |
| `ANTHROPIC_DEFAULT_FABLE_MODEL` | `fable` alias | `virtual.anthropic.global.fable-like` (when a `fable-like` tier is configured) |
| `CLAUDE_CODE_SUBAGENT_MODEL` | Subagents / teammates / workflows | `virtual.anthropic.global.haiku-like` |
| `ANTHROPIC_CUSTOM_MODEL_OPTION` (+`_NAME`/`_DESCRIPTION`) | One extra `/model` picker entry, validation skipped | expose `virtual.anthropic.global.opus-like` |
| `ANTHROPIC_DEFAULT_{OPUS,FABLE,SONNET,HAIKU}_MODEL_NAME` / `_DESCRIPTION` / `_SUPPORTED_CAPABILITIES` | Display name + capability declaration (`thinking`, `effort`, …) for third-party gateways | set per-tier to match GLM/Qwen reality |

Notes baked into the CLI template:

- `ANTHROPIC_SMALL_FAST_MODEL` is **deprecated** → the template writes
  `ANTHROPIC_DEFAULT_HAIKU_MODEL` and warns when it finds the old var
  (existing `settings.json.*` snapshots should be migrated).
- `ANTHROPIC_DEFAULT_OPUS_MODEL` matters beyond the alias: on third-party
  providers Claude Code's automatic classifier fallback lands on the opus
  resolution — pinning it means fallbacks land on `opus-like` instead of
  erroring against Anthropic-native ids the providers don't have.
- The `[1m]` context suffix is per-variable; leave it off unless a tier's
  models genuinely support 1M (`CLAUDE_CODE_MAX_CONTEXT_TOKENS` remains the
  authoritative cap the CLI already propagates).

## Security / threat model

- Key **labels** are operator metadata: logged and shown in UI; key **values**
  never logged, never in `/status.json` (admin-key gated), only in the auth-gated
  `GET /api/config` like all resolved secrets today.
- Pools don't change the SSRF posture: origins still resolve through
  `assertSafeExternalOrigin`; failover only rotates credentials/tiers, never
  hosts beyond what config already declares.
- `POST /api/config` round-trips pools/tiers like any config; `${ENV}` restore
  keeps secrets out of the file. Empty-pool providers degrade via
  `inactiveReason` — a UI save cannot brick the next boot.

## Testing (hermetic; mock only `globalThis.fetch`)

- Config: pools normalize (single → 1-entry), empties filtered, round-trip
  serialization; tier candidates dropped when refs empty.
- Router: `virtual.anthropic.global.<tier>` expands to first available;
  unavailable candidates skipped (catalog + inactiveReason fixtures).
- Failover: sequenced fetch mocks — `401 then 200` (same model, next key),
  `429 → next model`, connect-error → next candidate, exhaustion → last error
  relayed; streaming-started case does NOT retry; attempt cap enforced.
- Discovery: primary key 401 → discovery succeeds with secondary key.
- Server surfaces: `/status.json` tier resolution + pool labels, no values;
  `/v1/models` includes virtual ids.

## Implementation outline (files)

1. `src/config.ts` — validate/serialize `virtualModels` + credential pools
   (provider & region), normalize single `credential` to a pool.
2. `src/router.ts` — reserved `virtual` provider; tier expansion +
   availability filter; RouteTarget carries the candidate's credential pool.
3. `src/failover.ts` + `src/session-affinity.ts` — pre-stream failover loop
   (401/403/429/connect/context-400, ≤ `maxFailoverAttempts`), credential
   cooldowns/quota state, sticky-session LRU and keyed-HMAC experiment arms.
4. `src/model/catalog.ts` — pool-aware discovery.
5. `src/server.ts` + `src/http/registry-page.ts` + `src/http/config-page.ts` +
   `src/http/providers-page.ts` — status/UI surfaces, `/v1/models` alias
   entries, `/providers` + `/api/providers/status`.
6. `src/cli/` — full env-var family in `config-claude`/`setup` (+ deprecation
   warning for `ANTHROPIC_SMALL_FAST_MODEL`) and the host-side `ping` watcher.
7. Tests + `AGENTS.md` (Custom Instructions: pools, virtual ids, failover
   semantics) + `docs/`.

Prerequisite config work (not code): add the `alibaba` Singapore block to
`config.local.jsonc` (fork-verified form, `ap-southeast-1` workspace +
`${DASHSCOPE_API_KEY_INTL}`/`${DASHSCOPE_WORKSPACE_ID_INTL}` — already in
`.env`), since two of the shipped tiers reference it.
