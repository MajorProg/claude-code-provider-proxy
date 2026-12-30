# Swarm requirements R1–R26 — design

Date: 2026-12-29. Source: Gitea `chimera/chimera-swarm#1055` handoff (R1–R26, hard
rules) + owner decisions (below). Repo base: `main` @ `e2ad057`.

## Intent

The Chimera swarm routes all role traffic through ccpp. The swarm requires
routing/policy, reasoning-effort, context-limit, error-contract, measurement,
security and operations guarantees from the proxy. This document turns the 26
requirements into one shippable design.

## Owner decisions (dated; not design decisions)

| ID | Date | Decision |
|----|------|----------|
| H1 | 2026-12-29 | Keep the four existing virtual tiers (Meta/Ember removed everywhere) **and** add `ds-max` / `ds-high` / `ds-low` tiers backed by DeepSeek provider clones with provider-default effort. Selected option included the opus-like/fable-like candidates zai glm-5.4 first, deepseek-flash backup, eurouter kimi-k3.1-pro third — this third candidate extends the R2 mapping and is recorded as a dated Owner decision; compliance confirms legal basis under H2 before rollout. |
| H2 | 2026-12-27 / 2026-12-29 | Legal gate: no Meta/Ember lane. DeepSeek and z.ai stay (development under conditions). |
| H3 | 2026-12-29 | Native TLS in ccpp (`Bun.serve` `tls`), no Caddy. |
| H4 | 2026-12-29 | **Owner-manual rollout (directive 2026-12-29):** the ccpp agent never builds or changes `.90`; it prepares the runbook, declaration and file list only. The Owner performs the rollout on `.90` manually (next morning per the directive) using the prepared runbook. No production change by the agent without a fresh explicit instruction for that specific action. |
| R4/R5/R7 | 2026-12-29 | Full effort implementation including provider defaults/DeepSeek clones. |
| R23 | 2026-12-29 | Separate admin listener on its own port with TLS and its own admin credential; inference keys never authorize management. |
| R12 | 2026-12-29 | Exact `countTokens` only near a limit (estimate ≥ 90 % of an applicable limit); otherwise estimate, and always record estimate + upstream-reported input tokens for calibration. |
| Approach | 2026-12-29 | Layered branches/PRs on `main`, each with green DoD (100 % line/function coverage) + independent subagent review; one production rollout at the end, gated by H4. |
| Live probes | 2026-12-29 | Tests and live probes use DeepSeek flash only; every other model needs the Owner's personal approval. |
| H5 | 2026-12-30 | **Home settings unchanged — dual inference listeners:** the Owner's `~/.claude/settings.json` must remain unchanged (`http://192.168.1.90:8787`, plain HTTP LAN). Production therefore serves BOTH inference schemes simultaneously: plain HTTP inference on `server.port` 8787 (home) + HTTPS inference on `server.tlsPort` 8789 for the swarm (explicit Owner-accepted R25 exception for 8787) + admin HTTPS on 8788. See the 2026-12-30 amendment below (§1.5/§7). |

## Hard rules (from handoff + #1055 constraints)

1. No Meta/Ember lane, not primary and not fallback (enforced in config + `blockedModels`).
2. Secrets only as file paths (`${NAME_FILE}`, mode 0600, read at call time), never as env values.
3. No capture by default: no prompts, bodies, headers or credentials logged.
4. TLS on every listener (explicit Owner exception 2026-12-30: the plain-HTTP
   inference listener on `server.port` 8787 is kept for the Owner's unchanged
   home `~/.claude/settings.json`; the swarm uses `server.tlsPort` 8789 over
   HTTPS — see the amendment in §1.5/§7).
5. No model IDs in `src/` (config/tests only).
6. No swarm role compiles, builds or rolls out ccpp; ccpp runs on `.90` and only there.
7. A production rollout needs the explicit approval of the Owner in every case (H4).

## Design decisions (made by the designer, not Owner decisions)

Absent `reasoning` block on external provider = `wire: "none"` with explicit
400; Bedrock keeps native stripping and rejects `ccpp_reasoning_effort`; admin
without TLS only on loopback; `cloneOf` shares pool/cooldown via
`credentialScope`; secret read-failure semantics; one telemetry/metrics owner;
raw-inbound key-limit basis vs post-optimizer provider guard; all non-2xx
statuses preserved, mid-stream errors excluded; `startListeners` seam with
runtime-generated test certificates; metadata writer job shape; doctor
`--config` flag; verified DeepSeek native id (`deepseek-flash`); log dir/file
modes 0700/0600; docs are hand-maintained (no generator).

## Non-goals / anti-goals

- No changes to the swarm itself (`chimera-swarm`), no Gitea writes.
- Do not change existing tier names/reservations (`virtual.anthropic.global.{opus-like,sonnet-like,haiku-like,fable-like}` remain addressable and listed).
- Do not keep body/prompt capture enabled in production; do not log content as part of the new metadata record.
- Do not cache secrets at load time (must be read at call time for rotation).
- No semantic response caching, no cost management.

## Architecture overview (what changes)

1. **Config & secrets** (`src/config.ts`, new `src/secrets.ts`): inbound keys
   become objects, secret refs (`${NAME_FILE}`, `keyFile`), `blockedModels`,
   per-provider `reasoning` capability, TLS config, admin config, declaration
   support, version metadata.
2. **Auth & listeners** (`src/server.ts`, `src/auth/inbound.ts`, `src/cli/*`):
   inference listener vs admin listener, separate admin credential, TLS on both,
   inference-key auth on `/v1/models` + new tier endpoint, `/status.json` admin.
3. **Effort abstraction** (new `src/effort.ts`, `src/router.ts`,
   `src/paths/passthrough.ts`, `src/paths/mantle.ts`): one ladder
   `minimal|low|medium|high|xhigh|max`, provider-type capability, documented
   mapping or explicit 400, DeepSeek `reasoning_effort` wire, precedence chain.
4. **Limits & error contract** (`src/failover.ts`, `src/errors.ts`,
   `src/paths/relay.ts`, `src/server.ts`, `src/http/upstream.ts`): per-key and
   per-provider limits, exact count near limit, status-preserving errors,
   504/502 transport split, Retry-After pinning, served-model header.
5. **Telemetry** (`src/logging/*`, `src/server.ts`): always-on lightweight
   request metadata row (independent of body capture), TTFB, estimated +
   reported tokens, JSON logs with caller key label, metrics labels, capture
   defaults off.
6. **Ops** (`deploy/`, `docs/deploy-notes.md`, `docker-compose.yml`,
   `Dockerfile`, `src/cli/*`): secret files/`*_FILE`, TLS cert files, config
   declaration in repo, doctor validation, `--version`/health version+commit.

## Detailed design

### 1. Config schema (additive; existing configs keep loading with warnings)

#### 1.1 Secrets (`src/secrets.ts`)

New module owning secret references:

```ts
export type SecretRef =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "env"; readonly envVar: string }          // legacy ${VAR}
  | { readonly kind: "file"; readonly envVar: string; readonly path?: string };
export type SecretInput = string | SecretRef;
export function parseSecretInput(raw: string): SecretRef;
export function readSecret(ref: SecretRef): { value: string | null; error?: string };
export function resolveSecretString(raw: SecretInput): string | null; // call-time
```

Rules:
- `${NAME_FILE}` in a secret position becomes `{kind:"file", envVar:"NAME_FILE"}`;
  at call time the env var holds the file path, the file is read, trailing
  `\r\n` stripped. `readSecret` refuses files with group/other permission bits
  (`mode & 0o077 !== 0`) returning an error (and a rate-limited warn). Missing
  env var/file → empty (missing-info degradation).
- `keyFile` / `credentialFile` fields accept a literal path or `${VAR}` path
  interpolation; the resolved path is read at call time under the same 0600
  rule.
- Plain `${VAR}` in a secret position remains supported for backward
  compatibility but emits a load warning `legacy_env_secret` naming the var and
  shows as a doctor warning. Literal secrets in config also produce a doctor
  warning (allowed for local dev only).
- `serializeConfig` preserves `${NAME_FILE}` / `${VAR}` refs verbatim; resolved
  values are never persisted by UI save. `GET /api/config` remains display-only
  resolved (admin-gated).
- All credential reads happen at call time: inbound auth, discovery headers,
  outbound auth resolution, Bedrock token minting. No load-time caching.
- Read-failure semantics: an unreadable/loose-mode inbound key file simply
  cannot match → request gets the normal 401 (fail closed) + warn; an
  unreadable provider credential makes that pool entry unusable (filtered like
  an empty entry; provider with no usable entry → `ProviderDisabledError`,
  never a bogus upstream call / cooldown poisoning) + warn; discovery skips
  the credential.
- Bedrock dev-mode AWS env credentials (`AWS_ACCESS_KEY_ID` /
  `AWS_SECRET_ACCESS_KEY`, SigV4 minting only) remain env-based for local dev
  and earn a doctor warning; production uses the long-term
  `BEDROCK_API_KEY_FILE` ref.
- Rollout: files under `/volume1/docker/ccpp/secrets/` are owned by the
  container's runtime UID (1002, group 10) and mode 0600; the loader accepts
  owner-only modes (0400/0600).

Apply to: `providers.<id>.credential` / `credentials[].credential` (flat +
`regions`), `providers.bedrock.credential`, `inboundAuth.keys[]`
(`key` / `keyFile`), `admin.keys[]`, and provider clone pools.

#### 1.2 Inbound keys (R11, R18, R6)

```ts
export interface InboundKeyEntry {
  readonly label: string;                    // caller identity; derived "key-<sha256:8>" for legacy strings
  readonly secret: SecretRef;                // from `key` or `keyFile`
  readonly contextWindowTokens?: number;     // positive int; input-token ceiling for this key
  readonly maxOutputTokens?: number;         // positive int; ceiling for request max_tokens
  readonly defaultEffort?: ReasoningEffort;  // R6 per-key default
}
export interface InboundAuthConfig {
  readonly keys: readonly InboundKeyEntry[]; // normalized; legacy strings accepted in raw config
  readonly ephemeralKey?: true;
}
```

- Raw `inboundAuth.keys` accepts strings (legacy: no label/limits; derived
  label; empty/placeholder filtered as today) or objects
  `{label, key|keyFile, contextWindowTokens?, maxOutputTokens?, defaultEffort?}`
  (exactly one of `key`/`keyFile`; label non-empty, unique across keys).
- `authenticateInbound(headers, keys)` resolves secrets at request time, does
  constant-time compare over all entries, and returns the matched
  `InboundKeyEntry` (throws `UnauthorizedError` otherwise). Callers thread the
  entry into request context: `callerKeyLabel = entry.label`.
- Ephemeral key (no usable key configured) becomes a labeled entry
  `{label:"ephemeral", secret:{kind:"literal", ...}}`; marker preserved.
- Serialization: legacy string entries without extras round-trip as strings;
  objects round-trip as objects with refs restored.

#### 1.3 `blockedModels` (R2)

Top-level optional `blockedModels: readonly string[]` — glob patterns (`*` any
sequence, `?` one char) matched against full canonical ids. New helper
`isBlockedCanonicalId(id, globs)` in `src/model/blocklist.ts` (compiled cache;
max pattern length 256; invalid type fails fast; empty array allowed).
Enforcement:
- `route()` / `routeCandidates()` reject a blocked candidate with
  `ModelNotFoundError("Model \"<id>\" is blocked by configuration")`.
- `virtualTierStatuses`, failover candidate expansion, `/v1/models` and
  `/v1/tiers` omit/filter blocked candidates and record a skip reason.
- Catalog discovery filters blocked models out of listings.
- Config load warns when `virtualModels` references a blocked candidate or a
  blocked pattern matches a configured provider's canonical prefix.

#### 1.4 Provider reasoning capability (R4–R7)

New `src/effort.ts`:

```ts
export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const REASONING_EFFORT_LADDER: readonly ReasoningEffort[] = ["minimal","low","medium","high","xhigh","max"];

export type ReasoningWire = "none" | "output_config" | "anthropic_reasoning_effort" | "openai_reasoning_effort";

/** Resolved capability: effortMap is complete (raw config may override a partial map; defaults fill the rest). */
export interface ProviderReasoningConfig {
  readonly wire: ReasoningWire;
  readonly effortMap: Readonly<Record<ReasoningEffort, ReasoningEffort>>;
  readonly defaultEffort?: ReasoningEffort;          // R5 provider default
  readonly thinkingDisabled: "passthrough" | "to-low" | "reject";
}
```

Raw provider field `reasoning: { wire, effortMap?, defaultEffort?, thinkingDisabled? }`
on external providers (`effortMap` raw type:
`Readonly<Partial<Record<ReasoningEffort, ReasoningEffort>>>`, validated
levels; resolved config fills the documented default map). Documented defaults
by `wire` when the block is present (`effortMap` omitted):

| Surface / provider | `wire` | effort map (canonical → wire) | `thinking` handling |
|---|---|---|---|
| DeepSeek anthropic (`api.deepseek.com/anthropic`) | `anthropic_reasoning_effort` | minimal→low, low→low, medium→high, high→high, xhigh→max, max→max | `thinking.type` (`enabled\|disabled`) passed through verbatim; `output_config` always removed; `ccpp_reasoning_effort` always removed; emits top-level `reasoning_effort` |
| z.ai openai (`zaiWire`) | `openai_reasoning_effort` | same map as DeepSeek | existing zaiWire preserved-thinking/disabled policy; emits OpenAI `reasoning_effort` |
| Meta legacy flags (blocked) | `output_config` | identity low..max; minimal→low | `thinkingDisabled:"to-low"` rewrites `thinking:{type:"disabled"}` to `output_config.effort:"low"` unless explicit effort exists; output_config kept |
| eurouter / gemini / mistral | `none` | rejects every effort | explicit effort control → 400; `output_config` format fields stripped as today |
| Bedrock (Paths C/P/M) | n/a (native) | no new mapping | existing native stripping; `ccpp_reasoning_effort` → 400 everywhere |

- `output_config`: identity map `low..max`; `minimal` maps to `low` (R7); levels
  allowed on the wire: `low|medium|high|xhigh|max`; `thinkingDisabled:"to-low"`
  maps `thinking:{type:"disabled"}` to `output_config.effort:"low"` unless an
  explicit client effort exists.
- `anthropic_reasoning_effort` (DeepSeek anthropic wire): live-probed
  2026-12-29 on `deepseek-flash`: `reasoning_effort` (`low|medium|high|max|minimal`)
  and `thinking.disabled/enabled` all returned 200; the documented map above is
  used (minimal→low, medium→high, xhigh→max).
- `openai_reasoning_effort` (z.ai `zaiWire`): same map to `reasoning_effort`
  (same as existing zaiWire mapping plus minimal→low).
- `none`: no effort wire (also the default for an external provider with no
  `reasoning` block). Explicit client effort control (`ccpp_reasoning_effort`
  or a valid-ladder `output_config.effort`) is **rejected** with 400
  `invalid_request_error` naming the provider and "reasoning effort is not
  supported"; `output_config` non-effort fields (e.g. `format`) keep existing
  stripping rules. Invalid ladder values in either client effort field are
  rejected with 400, never silently ignored.

Scope: `applyReasoningControls` runs for all **external** providers on Path P
and Path M (zaiWire included). Bedrock targets (Paths C/P/M) keep their
existing native field behavior (no new effort mapping), except that the
proxy-only extension `ccpp_reasoning_effort` is still rejected with 400 on
every target instead of being silently dropped (it can never be honored
natively).

Backward compatibility: the old flags (`passthroughOutputConfig`,
`mapThinkingDisabledToLow`, `defaultOutputConfigEffort`) map internally to the
equivalent `ProviderReasoningConfig` when `reasoning` is absent (legacy Meta
behavior unchanged); new configs should prefer `reasoning`. `zaiWire` keeps
implying `openai_reasoning_effort` unless `reasoning.wire` explicitly
overrides. An external provider with none of these and no `reasoning` block is
`wire: "none"`.

Routing/processing:
- `RouteTarget` carries the resolved `ProviderReasoningConfig` (one capability
  object from router) plus the inbound-key `defaultEffort`.
- One shared preprocessor `applyReasoningControls(body, capability, defaults, ctx)`
  used by passthrough and mantle (zaiWire) replaces the scattered per-path
  effort branches. It returns `{body, effectiveEffort?}` or throws
  `BadRequestError` for unsupported/invalid controls (400).
- Precedence: valid client `output_config.effort` > valid `ccpp_reasoning_effort`
  > inbound-key `defaultEffort` > provider `reasoning.defaultEffort` > none.
  Invalid ladder values in either client field → 400 (not silently ignored).
  `thinkingDisabled` policy applies only when no explicit effort was chosen.
- `minimal` is accepted everywhere in the client ladder; providers lacking it
  map to `low` per the documented map.
- `extractRequestTelemetry` records the requested effort (client `output_config.effort`
  or `ccpp_reasoning_effort`) and `applyReasoningControls` returns the
  `effectiveEffort` actually emitted; both ride into `request_metadata`
  (`requested_effort`, `effective_effort`) so R8 can be shown in production via
  `/api/logs/metadata` even with capture off.

#### 1.5 Server TLS + admin listener (R23, R25)

```ts
export interface TlsConfig { readonly certFile: string; readonly keyFile: string; }
// ProxyConfig:
readonly server: { host: string; port: number; tls?: TlsConfig };
readonly admin?: {
  readonly port: number;          // default 8788
  readonly host?: string;         // default: same bind resolution as server
  readonly tls?: TlsConfig;       // default: inherit server.tls
  readonly keys: readonly AdminKeyEntry[]; // {label, key|keyFile}
};
```

- Paths in `certFile`/`keyFile` may be `${ENV}` references to path env vars
  (not secret values); files read at boot (TLS cert/private-key paths are not
  secret values; private key file should be 0600 and is checked like secrets).
- Inference listener (`PORT`, default 8787) serves only:
  `POST /v1/messages`, `POST /v1/messages/count_tokens`,
  `GET /v1/models` (inference key required), `GET /v1/tiers` (inference key
  required, new), `HEAD|GET /api/hello` (public: HEAD 204; GET JSON
  `{status:"ok", version, commit}`). Everything else → 404.
- Admin listener (`ADMIN_PORT` env override, default `admin.port` = 8788) serves
  the entire management surface: HTML shells, `/status.json`,
  `/api/config*`, `/api/providers/status`, `/api/logs/*`, `/api/chat`,
  `/metrics`, `/healthz` (HEAD/GET `/api/hello` too). All management API routes
  authenticate against `admin.keys` only; inference keys are rejected.
  `/status.json` and `/v1/models` are no longer public on any listener.
  Without an `admin` block no admin listener starts and all management routes
  return 404 on every listener. Admin TLS rule (single rule): TLS is required
  on any non-loopback bind (`admin.tls` or inherited `server.tls`); when no TLS
  is configured the admin listener is allowed only on loopback
  (`127.0.0.1`/`::1`) and a non-loopback admin bind is downgraded to loopback
  with a warning (same principle as `resolveBindHost`). Local dev therefore
  keeps the Web UI on loopback; an exposed admin listener always speaks TLS.
- `ADMIN_HOST` env override mirrors `HOST`; `resolveBindHost` applies to both.
- HTTP/HTTPS: when TLS is configured the server logs `https://` and workers for
  CLI/healthcheck use HTTPS. Without server.tls (local dev) the inference
  listener stays HTTP with a load warning + doctor warning; production
  declaration always sets TLS.
- Listener topology (server host/port/tls, admin host/port/tls) is read at
  startup. Config hot-reload applies runtime fields (routing, keys, logging,
  reasoning); if a reload changes listener-topology fields it saves the config
  and logs `restart required for listener changes` while the running listeners
  stay unchanged. Admin key contents/refs reload with the runtime.
- Testability/coverage: startup is extracted into an exported
  `startListeners(opts: { config; inferenceHandler; adminHandler; env; serve?: typeof Bun.serve })`
  returning `{ inference, admin? }`, with injectable `serve` and TLS file
  readers; hermetic unit tests cover HTTP + HTTPS with certificates generated
  at test runtime (`openssl` into a temp dir, mode 0600 — no committed
  private-key fixture) plus a hermetic subprocess HTTPS smoke test on
  ephemeral ports. `main()` keeps only the process bootstrap; any truly
  unreachable branch stays on the existing coverage allowlist with the
  stale-mask self-check (no claim that `main()` needs no allowlist).
- CLI: `.env` gains `ADMIN_PORT`, `CCPP_ADMIN_URL` (optional override),
  `CCPP_TLS_CA_FILE` (CA bundle for self-signed/private CA). `status`, `ping`,
  `doctor`, `config-claude` talk to the admin listener over HTTPS with the admin
  key read at call time from `ADMIN_KEY_FILE` (file path in `.env`).
  Web UI prompt says "admin key"; storage key stays `ccpp_admin_key`.
- `setup` generates `secrets/proxy_inbound_key` and `secrets/admin_key` (0600)
  and writes `PROXY_INBOUND_KEY_FILE` / `ADMIN_KEY_FILE` to `.env`; legacy
  `PROXY_INBOUND_KEY` env continues to work with a warning. `config-claude`
  reads the effective key from file or env.
- CSRF checks remain on `POST /api/config` and `POST /api/chat` (admin
  listener).

#### 1.6 Health/version (R26)

- New `src/version.ts`: `VERSION` from `package.json` (import) and `COMMIT` from
  env `CCPP_COMMIT` or, if absent, `git rev-parse --short HEAD` at startup
  (cached; `"unknown"` in containers without build args).
- `GET /api/hello` returns `{status:"ok", version, commit}` (HEAD 204 unchanged;
  healthcheck still HEAD).
- CLI `--version` (and `ccpp version`) prints `ccpp <version> (<commit>)`.
- Dockerfile accepts build args `CCPP_VERSION`/`CCPP_COMMIT` and bakes them as
  ENV.

#### 1.7 Clone providers (H1/R5)

External provider entries may set `cloneOf: "<baseProviderId>"`. Validation: the
base must exist, be an external provider, and not itself be a clone (no chains).
A clone inherits `type`, `auth`, `baseUrl`/`hostTemplate`/`regions`, `modelsUrl`,
`countTokens`, `credential`/`credentials` (same `CredentialPoolEntry[]` object),
`zaiWire`, legacy output flags; it may override only `reasoning` and an
optional display label. A clone may not declare credentials/baseUrl/auth/type
(structural error). Routing canonical ids use the clone's provider name
(`deepseek-max.anthropic.global.deepseek-flash`). Discovery runs once per base
provider and maps the discovered models under both base and clone provider ids
(so `/v1/models` lists clone ids too). Cooldown, quota marks, `accountScoped`
benching and the serving-account key use the base `credentialScope`
(`target.credentialScope = cloneOf ?? provider`), so all clones share one
account health picture and a 429 on one clone benches the shared pool.

### 2. Limits & exact counting (R9–R12, R13)

- **Trust-boundary key limits** (in `dispatchMessages`, before routing/upstream):
  - Resolve matched inbound key entry; at least one of `authenticateInbound`
    and error rendering know `callerKeyLabel`.
  - Key limits use the raw inbound JSON byte estimate
    (`estimateInputTokensFromBytes(inbound bytes)`) **before** any token
    optimization — the key band is a caller budget and must reject before
    any work. The provider context guard keeps using the post-optimizer
    preview estimate as today. The metadata `estimated_input_tokens` is this
    raw inbound estimate (comparable to upstream input tokens when the
    optimizer is off; prod has it off).
  - `assertKeyLimits(parsed, keyEntry, estimatedInputTokens)`:
    - if `keyEntry.contextWindowTokens !== undefined && estimate > limit` →
      `PayloadTooLargeError` (413 `request_too_large`) message contains key
      label, estimate and limit, e.g.
      `Request exceeds contextWindowTokens of key "compliance" (estimated 200123 tokens, limit 200000)`.
    - if `keyEntry.maxOutputTokens !== undefined && typeof parsed.max_tokens === "number" && parsed.max_tokens > limit` → 400
      `invalid_request_error` naming label + limit.
    - if `max_tokens` is absent and `assertMaxTokens` requires it: unchanged.
- **Per-provider window guard** (existing, R9): `contextWindows` on every
  configured external provider in the live declaration (DeepSeek + clones:
  `[{"pattern":"^deepseek-","tokens":600000}]`; other providers: verified
  documented windows per provider, values recorded in AGENTS.md). Guard checks
  estimate before dispatch as today; when all candidates are skipped → 413.
- **Exact count near limit (R12)**: per candidate attempt inside
  `executeWithFailover`'s `exec`, before posting the message body, when
  `canCountTokens(target)` and the estimate is ≥ 90 % of an applicable limit
  (key `contextWindowTokens` or target `contextWindowTokens`):
  call the provider's count_tokens surface (shared helper extracted from
  `dispatchCountTokens`) once per candidate; record `exactInputTokens`; enforce
  the surviving limit:
  - exact > key limit → 413 immediately (no message call, no further candidates).
  - exact > provider window → treat candidate as context-skipped (continue);
    if all candidates skipped → 413 naming the exact count.
  - count_tokens failure (401/403/429/transport) → fail over/ignore? Per
    candidate: if the exact-count call itself fails with a transport/upstream
    error, fall back to the estimate (do not block the request) and log a
    warning; auth errors still surface through the normal message attempt.
  - Providers without countTokens never invoke it.
  Exact count only runs on the messages path (never count_tokens requests).
- **R13**: fix `config.example.jsonc` line 95 comment to `ceil(bytes / 2) × 1.1`
  (matching `estimateInputTokensFromBytes`), and scan for other `/4` mentions.

### 3. Error contract (R14–R16, R22)

- **R14**: add `tests/error-contract.test.ts` pinning:
  - upstream 402 → client HTTP 402, body `Upstream 402`;
  - upstream 429 / 500 / 502 / 503 / 504 → same status, `Upstream <status>`;
  - **every** other non-2xx upstream status (401/403/404/422/non-context 400)
    after failover exhaustion keeps its status verbatim with
    `Upstream <status>` (no normalization);
  - 400 with context-too-long wording (captured fixture) after failover
    exhausts → 413 `request_too_large` (map final `isContextTooLong` errors via
    `PayloadTooLargeError`; message preserves upstream wording);
  - guard overflow (key/provider) → 413 `request_too_large`;
  - upstream body raw is never forwarded in the client body, only logged.
  - Mid-stream failures (headers already sent) are excluded from the HTTP
    status contract: they keep the existing typed in-stream SSE error event /
    stream termination (zaiWire finish-reason mapping unchanged).
- **R15**: new typed errors in `src/errors.ts`:
  - `UpstreamTimeoutError` → status 504, type `api_error`, message
    `Upstream timeout (upstream_timeout)`.
  - `UpstreamUnreachableError` → status 502, type `api_error`, message
    `Upstream unreachable (upstream_unreachable)`.
  Classification of final `UpstreamRequestError` (walking `cause` chain):
  timeout when any cause is an abort/timeout carrying the header-timeout
  message or `TimeoutError`; unreachable for DNS/connect/TLS/refused.
  Client-disconnect abort keeps 499 handling. Failover still treats
  `UpstreamRequestError` as eligible and fails over; only the final surfaced
  error is typed. `mapErrorClass` maps both to `network`.
- **R16**: pin with tests: direct provider and virtual tier with every pool key
  in cooldown → 429 + `Retry-After` integer seconds equal to earliest
  reinstatement (ceil), both on message path and count_tokens path; behavior
  unchanged otherwise.
- **R22**: successful `/v1/messages` responses carry
  `x-ccpp-served-model: <served canonical id>` (streaming and non-streaming;
  built by copying the final `Response` with the added header, preserving body
  stream). Errors do not carry it. `/api/chat` responses carry it too.

### 4. Telemetry & logging (R17–R21)

#### 4.1 JSON logs (R19, R18)

- `src/logging/logger.ts` emits one JSON object per line:
  `{"ts":"<ISO>","level":"info","msg":"request completed", ...fields}` to
  stdout/stderr by level. API stays `logger.info(msg, fields)`.
- Request-scoped enrichment: `logger` merges context from
  `request-context.ts` (AsyncLocalStorage) when present: `requestId` and
  `callerKeyLabel` (field name `keyLabel`) are added automatically to every
  request-scoped line unless overridden; serving provider key remains `key`
  (`provider/label`) on completion/failover/error lines. Never log secrets,
  headers, bodies, prompts.
- Tests parse JSON lines and assert shape + enrichment.

#### 4.2 Always-on request metadata record (R17, R10, R20)

- New SQLite table via `CREATE TABLE IF NOT EXISTS` (no column migration):

```sql
CREATE TABLE IF NOT EXISTS request_metadata (
  request_id TEXT PRIMARY KEY,
  requested_at TEXT NOT NULL,
  responded_at TEXT,
  session_id TEXT,
  caller_key_label TEXT NOT NULL,
  serving_key_label TEXT,
  model_requested TEXT NOT NULL,
  model_served TEXT,
  provider TEXT,
  tier TEXT,                       -- virtual tier name or NULL when direct
  status INTEGER,
  error_class TEXT,
  requested_effort TEXT,
  effective_effort TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  thinking_tokens INTEGER,
  estimated_input_tokens INTEGER,
  exact_input_tokens INTEGER,
  ttfb_ms INTEGER,
  latency_ms INTEGER,
  failover_attempts INTEGER NOT NULL DEFAULT 0,
  streamed INTEGER,
  backend TEXT,
  translation_path TEXT
);
```

- One row per authenticated inference request (`POST /v1/messages` and
  `/api/chat`), success or error. The lightweight observation (usage/TTFB/
  latency/status for JSON logs + metrics) is **always active** for inference
  requests, regardless of `logging.enabled`; the SQLite row is persisted when
  `logging.enabled` is true — **independent of `logging.capture.*`** (works
  with all capture modules off). Request-id is the server `requestId`; no
  prompt/body/header content is stored. `/api/chat` uses the matched admin
  key's label as `caller_key_label`.
- Retention: `request_metadata` rows are pruned by the same
  `logging.retentionDays` window (0 = keep forever) in the writer's
  maintenance pass. The read API bounds `rows` (`limit` default 500, max 5000,
  `offset`) while `byKey` summarizes the full window.
- Recording path: when `logging.enabled`, the response is wrapped by a
  lightweight, non-buffering observer (`src/logging/request-metadata.ts`) that
  tees the response stream, extracts ONLY usage/stop_reason/first-chunk time
  (same Anthropic SSE/JSON parsing helpers as capture), and enqueues the
  metadata row through the existing writer worker (new metadata job kind,
  flushed by the same batch timer; graceful shutdown flushes). Client response
  and backpressure unchanged. When `chatTurns` capture is also enabled, the
  same tee feeds both turn capture and metadata (no double tee). On dispatch
  error, the server records a metadata row with status/error class and null
  usage/ttfb.
- Fields populated:
  - `caller_key_label` from authenticated inbound key; `serving_key_label`
    from pool identity; `model_requested` = canonical requested id;
    `model_served` = canonical served candidate; `provider`, `backend`,
    `translation_path`; `tier` = requested tier name when virtual;
  - `status` = client response status; `error_class` same mapping as failure
    turns; `failover_attempts` = attempts − 1;
  - `requested_effort` = client `output_config.effort` / `ccpp_reasoning_effort`
    (or key/provider default when client sent none? No: requested = client-sent
    value only, null when none) and `effective_effort` = the effort actually
    emitted after precedence/mapping (null when no effort field emitted); R8
    live assertion per level reads `effective_effort` from `/api/logs/metadata`;
  - usage: `input_tokens`, `output_tokens`, `cache_read_tokens`,
    `cache_creation_tokens` (new extraction from `cache_creation_input_tokens`),
    `thinking_tokens`;
  - `estimated_input_tokens`: the guard estimate (`estimateInputTokensFromBytes`
    of the guard bytes); `exact_input_tokens`: set only when R12 near-limit
    countTokens ran;
  - `ttfb_ms`: ms from request receipt (`requestedAt`) to the first response
    body chunk passed to the client (JSON body or first SSE chunk); null on
    error with no body;
  - `latency_ms`: request receipt to response completion;
  - `requested_at`/`responded_at`; `session_id`; `streamed`.
- New read API on admin listener: `GET /api/logs/metadata?days=7&key=&tier=`
  returns `{days, rows, total, byKey: [{keyLabel, tier, requests, inputTokens,
  outputTokens, cacheReadTokens, cacheCreationTokens, thinkingTokens,
  avgEstimatedInputTokens, avgInputTokens, avgTtfbMs, errors,
  requestedEffort, effectiveEffort}]}` (row list bounded by `limit`/`offset`;
  `byKey` summarizes the full window); `LogStore` exposes
  `listRequestMetadata` / `summarizeRequestMetadata`.
- Turn capture (existing `turns`/`turn_telemetry`) keeps working when
  `chatTurns` is on; add `cacheCreationTokens` extraction there too.

#### 4.3 Metrics (R18–R20)

Extend `MetricsRegistry` (in-memory, bounded):
- `ccpp_requests_total{provider,model,status,key_label,tier}` where
  `key_label` = caller key label, `tier` = virtual tier name or `direct`.
  Existing (provider, model) admission/cap stays; additionally bound distinct
  (key_label, tier) combinations per request family at 100 (overflow
  `other`/`other`) so cardinality cannot grow unboundedly.
- Token counters add `key_label` and `tier` labels (same bounded admission).
- New global TTFB pair: `ccpp_ttfb_ms_sum` / `ccpp_ttfb_ms_count` (only finite
  non-negative observations counted), plus `ccpp_request_latency_ms_sum/count`
  remains (one definition: time-to-response/completion).
- **Single metrics owner**: the request-metadata observer (success path, at
  stream/response completion) and the dispatch-error path record ALL inference
  metrics (`observeRequest` + tokens/usage + TTFB + latency + failover) exactly
  once. The server completion hook no longer observes metrics for
  `messages`/`chat` (it still emits the completion log line); update tests so
  no counter is double-counted and tokens exist even with capture off.
- `/metrics` remains admin-listener gated (admin key).

#### 4.4 Capture defaults and log-file permissions (R21)

- `DEFAULT_LOG_CAPTURE = { systemPrompts: false, chatTurns: false, upstreamErrors: false }`.
- `config.example.jsonc` capture block all false + updated comment; test
  defaults updated.
- Production declaration sets `logging.enabled: true`, capture all false.
- Log storage permissions: the logging root and session subdirectories are
  created with mode `0700`; all written files (turn bodies, index.db + WAL/SHM,
  spool, upstream-error files) are created with mode `0600` and existing files
  under the logging dir are tightened to `0600` during writer startup and the
  retention sweep (`chmod` best-effort, warn on failure). `doctor` checks and
  reports any looser directory/file modes under `logging.dir`.

### 5. Tier endpoint + models listing (R1, R2, R3)

- `/v1/models` (inference-key gated):
  - canonical model ids as today (blocked models filtered);
  - virtual entries keep `id` + `aliasOf` (current resolution, null when none)
    and gain `candidates` (config order, blocked excluded),
    `available` (routable candidates in config order), `reasons` (parallel to
    candidates for unavailable ones).
- New `GET /v1/tiers` (inference-key gated): `{ tiers: [{ name, candidates,
  available, resolution, reasons }] }` in config order for drift checks
  (R3).
- R1 pinning test: `tests/tiers-contract.test.ts` asserts the four ids
  `virtual.anthropic.global.{opus-like,sonnet-like,haiku-like,fable-like}` stay
  routable and appear in `/v1/models` (with `candidates`/`available`) and
  `/v1/tiers`.
- R2 acceptance is a **structured** check, never a text grep for `meta` (which
  would match the declaration's own `blockedModels` literal): parse the
  declaration/config and assert no tier candidate, provider list or
  `/v1/tiers` entry contains a blocked id, plus a live `/v1/tiers` check after
  rollout.
- `virtualTierStatuses` powers both; `/status.json` (admin) keeps its view.
- Tier addresses `virtual.anthropic.global.{opus-like,sonnet-like,haiku-like,fable-like}`
  remain (R1).

### 6. Ops: declaration, doctor, deploy notes, version (R26)

- **Declaration**: `deploy/config.jsonc` in the repo, secret-free (all secrets
  via `${*_FILE}` / `keyFile` path refs; non-secret URLs/paths from env refs or
  literals). `.90`'s `/volume1/docker/ccpp/config.local.jsonc` is a copy of the
  declaration (rollout copies it after backup; compose still mounts
  `config.local.jsonc`).
  Declaration contents:
  - providers: bedrock, deepseek (+ `reasoning` capability
    `anthropic_reasoning_effort`), clones `deepseek-max`/`deepseek-high`/
    `deepseek-low` via a new `cloneOf: "deepseek"` field that inherits
    type/auth/baseUrl/hostTemplate/regions/modelsUrl/countTokens and reuses the
    base provider's credential-pool object, overriding only `reasoning`
    (`defaultEffort` max/high/low) — canonical ids still use the clone name
    (`deepseek-max.anthropic.global.deepseek-flash`), discovery shares the base
    source, and credential cooldown/quota/account-scoped state is keyed by the
    base `credentialScope` (`cloneOf ?? provider`) so a 429 benches all clones
    together; eurouter, gemini, mistral (each with explicit `reasoning.wire`,
    `none` unless verified), zai (zaiWire + reasoning) *(superseded for the
    deploy declaration by the 2026-12-30 amendment below)*; **no meta provider**.
    **DeepSeek native model id (#1086):** verified with one live request on
    2026-12-29 — `deepseek-flash` is a valid native id (`POST
    api.deepseek.com/anthropic/v1/messages` with `model: "deepseek-flash"` →
    200). Before M3 finalizes tests, list `/v1/models` on DeepSeek to confirm
    the exact discovered id; use that single verified id in the declaration,
    `tests/deepseek.test.ts` (which currently pins `deepseek-v4-flash`) and all
    docs. Live probes stay on DeepSeek flash only (Owner constraint).
  - `blockedModels: ["meta.*", "*muse-ember*"]`;
  - `virtualModels`:
    - `sonnet-like`: [`deepseek.anthropic.global.deepseek-flash`]
    - `haiku-like`: [`deepseek.anthropic.global.deepseek-flash`]
    - `opus-like` / `fable-like`: [`zai.anthropic.global.glm-5.4`,
      `deepseek.anthropic.global.deepseek-flash`,
      `eurouter.openai.global.kimi-k3.1-pro`]
    - `ds-max` / `ds-high` / `ds-low`: the matching clone's
      `deepseek-*` + `deepseek-flash` canonical id
  - `contextWindows` on every external provider (DeepSeek + clones 600000;
    others with verified documented windows recorded in AGENTS.md);
  - `inboundAuth.keys`: owner key (legacy `PROXY_INBOUND_KEY_FILE`, no limits)
    + **13 role keys** (derived from the list) with labels/limits/defaultEffort:
    orchestrator 400000/high, worker-1..3 400000/high, security-review
    300000/max, code-review 300000/max, reliability 300000/high, ai-review
    256000/high, design 256000/high, improver 256000/high, compliance
    200000/high, performance 256000/low, **coordinator 300000/high** — each
    `keyFile: "${CCPP_KEY_<ROLE>_PATH}"` (path refs only; total 14 key files
    incl. owner);
  - `admin`: port 8788, owner admin key file ref, TLS inherited;
  - `server.tls`: cert/key file refs; `server.port` 8787;
  - `logging`: enabled true, capture all false, dir `./logs`.
- **Amendment 2026-12-30 (supersedes the declaration bullet above where they
  disagree):** in `deploy/config.jsonc` as shipped, **zai is on the native
  Anthropic wire** — `type: "anthropic"`, `https://api.z.ai/api/anthropic`,
  bearer, `countTokens: true`, `accountScoped: true` — with
  `reasoning: {wire: "none"}` (coordinator ruling for live parity with the
  pre-M6 production config: same canonical ids/backends, discovery and tier
  candidates unchanged). Consequences, intentional and **not** a regression
  (identical to pre-M3 live behavior): an explicit client effort control on a
  zai candidate is rejected `400` naming the provider, and a role key's
  `defaultEffort` is inert for the zai candidate — it applies only when
  failover reaches a DeepSeek candidate (whose
  `anthropic_reasoning_effort` wire carries it). The `zaiWire` OpenAI-wire
  mode (`openai_reasoning_effort`, preserved thinking — §2 above) remains an
  **opt-in capability** for a `type: "openai"` z.ai provider (commented
  alternative in `config.example.jsonc`), not used by the declaration.
- **Compose/env**: compose passes only `*_FILE` path variables (never secret
  values) + non-secret settings; mounts `./secrets:/app/secrets:ro` and
  `./tls:/app/tls:ro`; publishes inference port and admin port on `${BIND_IP}`
  + `127.0.0.1`; healthcheck probes HTTPS `/api/hello` HEAD (loopback, CA
  aware / TLS options) and remains 2xx-only. `.env.example` documents
  `*_FILE` vars, `ADMIN_PORT`, `CCPP_TLS_CA_FILE`, `CCPP_COMMIT`.
- **Doctor**: validates the effective config (existing checks) plus:
  - secret file refs: file exists, readable, mode 0600/0400, no legacy
    `${VAR}` secrets (warning), no literal secrets in the declaration
    (warning), missing env/file (warning/error);
  - TLS files present/readable when TLS configured; warning when missing;
  - admin configured with TLS and admin keys;
  - external providers without `contextWindows` (warning);
  - `blockedModels` matches in `virtualModels` → **error** (doctor refuses:
    exit non-zero; config load still warns and routes around the blocked entry);
  - log directory/file modes under `logging.dir` (0700 dirs, 0600 files) —
    error when looser;
  - `--config <path>` flag validates a specific declaration file with the
    process env (for pre-deploy checks on a laptop).
- **Deploy notes**: `docs/deploy-notes.md` with a dated entry per change
  (what changed, config/secret/TLS prerequisites, backup/rollback tag, live
  verification commands/results). Every PR in this program adds/updates an
  entry; the rollout entry records .90 backup tags and verification.
- **AGENTS.md + docs/VIRTUAL_MODELS.md**: update verified facts (DeepSeek
  effort ladder + verified native id, new config fields, TLS/admin, secrets,
  metadata, metrics labels, error classes, log modes) and remove Meta/Ember
  from example tiers. **Generated docs (#1090):** this repo has no doc
  generator; generated-layout docs (`docs/architecture.md`, `docs/components.md`,
  `docs/interfaces.md`, `docs/workflows.md`, `docs/data_models.md`,
  `docs/threat_model.md`) are hand-maintained. The plan includes the explicit
  update step for the affected docs and records the deviation ("no generator;
  hand-updated in the milestone that changes the surface") in the deploy note.

### 7. Rollout to `.90` — runbook prepared by the agent, executed by the Owner (H4)

Section 7 is a **runbook for the Owner**; the ccpp agent prepares it and does
not execute any `.90` step (Owner directive 2026-12-29: manual rollout by the
Owner). Execution requires the full green DoD on the final head, an
independent review of the implementation delta `e2ad057..<head>`, and the
swarm-side readiness (#1092 / §8). No swarm role builds, deploys or rolls out
ccpp; ccpp runs on `.90` and only there.

Preparation (may be done before the go):
1. Runbook package: exact file list with paths/owners/modes on `.90`
   (`/volume1/docker/ccpp/secrets/*` 0600 owner 1002:10, TLS files, config
   copy), backup commands, rollback commands, verification commands, deploy
   note template. No secrets in the repo, notes or logs — only paths.
2. Verify `.90` is the compose deployment and record current image tag,
   config hash/mtime, compose file, `.env` keys (values never printed);
   prepare rollback tag/backup steps.
3. Prepare certificate plan: private CA + server cert with SAN
   `IP:192.168.1.90` (issuer/custody decided with the Owner; cert/key paths
   noted for local trust and for swarm hosts).

Execution (performed by the Owner, manually — the agent does not run these):
4. Backups: tag current `.90` image as rollback tag; copy
   `config.local.jsonc`, `.env`, compose file to timestamped backups on NAS;
   backup local `~/.claude/settings.json`.
5. Migrate secrets: read current `.env` provider/inbound values on `.90`
   (never printed), write to `/volume1/docker/ccpp/secrets/*` mode 0600 owned
   by container UID 1002 / GID 10, write only `*_PATH`/`*_FILE` paths into
   `.env`, generate admin key + 13 role key files; generate/install TLS
   cert+key (private CA + server cert with SAN `IP:192.168.1.90`, optional
   DNS; CA cert + role key paths recorded in the deploy note for the
   Owner/swarm to distribute — other swarm hosts' CA trust and key delivery is
   an Owner/swarm step, not an agent step).
6. Copy `deploy/config.jsonc` → `.90:/volume1/docker/ccpp/config.local.jsonc`
   (backup existing), sync compose/Dockerfile changes, build new image with
   `CCPP_VERSION`/`CCPP_COMMIT` build args.
7. Update local `~/.claude/settings.json`: base URL `https://192.168.1.90:8787`,
   trust CA (`NODE_EXTRA_CA_CERTS=<ca path>`), keep existing token (same
   `PROXY_INBOUND_KEY_FILE` content), `ENABLE_TOOL_SEARCH=true`; backup first.
8. Restart, verify live:
   - health `/api/hello` reports version+commit over HTTPS;
   - `/v1/models` + `/v1/tiers` with inference key show tier candidate lists;
     structured check for no Meta/Ember outside `blockedModels`; unauthenticated
     `/status.json` on inference + admin rejected (401 on admin, 404/401 on
     inference);
   - 413 over 600000 estimated tokens (deepseek) and over each role-key band
     (with that key); below-limit request succeeds on deepseek;
   - metadata row present per request with capture off, incl.
     `requested_effort`/`effective_effort`; `/api/logs/metadata` shows rows;
     logs JSON with keyLabel; `/metrics` labels;
   - `x-ccpp-served-model` header present;
   - `docker inspect` environment shows only `*_PATH`/`*_FILE` names (no
     secret values);
   - DeepSeek effort levels live via `ds-high`/`ds-low`/`ds-max` clone tiers
     (check request accepted, `effective_effort` in metadata per level);
   - existing sessions (sonnet/haiku/opus/fable) work; WebSearch/WebFetch
     checked (note: with Meta/Ember removed, server-side `web_search` has no
     supporting provider unless DeepSeek supports it — verify and report
     honestly; do not re-enable Meta);
   - logs contain no prompts/bodies; log dir/file modes 0700/0600.
9. Record deploy note; rollback procedure if any check fails.

### 8. Swarm-side interface contract (#1092; not implemented in ccpp)

The swarm half must be ready before the rollout; ccpp provides and documents
the artifacts, the swarm/Owner configures the role sessions:

- **Role keys:** 13 key files on `.90` (paths in the deploy note); each swarm
  role session must use its own role key (never the owner key) so
  `caller_key_label` and per-key limits identify the role. Key delivery is an
  Owner/swarm step.
- **Trust + base URL:** every swarm host/role session needs the private CA
  trusted (`NODE_EXTRA_CA_CERTS` or OS store) and
  `ANTHROPIC_BASE_URL=https://192.168.1.90:8787` (port 8787 inference
  listener). CA distribution is not done by the ccpp agent.
- **Routing drift check:** the swarm compares each role's expected
  tier/candidates against `GET /v1/tiers` (inference key) and alerts on drift.
- **Error classes:** the swarm treats 504 `upstream_timeout`, 502
  `upstream_unreachable`, 429 `Retry-After` and 413 `request_too_large` as
  typed retry/limit classes per R15/R16/R14.
- **Metrics scrape:** Prometheus scrapes `GET https://192.168.1.90:8788/metrics`
  (admin listener) with the admin key; labels include `key_label`, `tier`,
  `provider`, `model`, `status`, plus `ccpp_ttfb_ms_*`. Admin key delivery to
  the scraper is an Owner/swarm step.
- **Metadata read:** `GET https://192.168.1.90:8788/api/logs/metadata?days=…`
  with the admin key for per-role token/effort calibration.
- **Swarm-side test/handoff:** the Owner/swarm verifies per-role key usage
  (labels in metadata), TLS trust, drift check and 502/504/429 handling before
  the first swarm turn after rollout.

## Risks / constraints to verify during build

- **DeepSeek `reasoning_effort` live behavior**: verify before finalizing
  mapping (small live probe on the anthropic surface, `DEEPSEEK_API_KEY`);
  capture fixtures for effort responses (`scripts/capture-fixtures.ts` gains a
  DeepSeek effort mode). If DeepSeek rejects a mapped value, record the real
  behavior and adjust the documented ladder (no silent drop).
- **Bun native TLS**: verify `Bun.serve({tls:{cert,key}})` and HTTPS healthcheck
  fetch options on the pinned Bun 1.4.5; ensure `HEALTHCHECK` works without
  external tools.
- **WebSearch loss**: Meta was the only verified provider for server-side
  `web_search`; after banning Meta the `haiku-like` tier routes to DeepSeek.
  Verify what DeepSeek does with `web_search`/`web_fetch` tools; if it rejects
  or cannot execute them, report the consequence (do not re-enable Meta and do
  not fake tool executions). A clean 400/typed rejection is acceptable per R4,
  but WebSearch capability may effectively be unavailable.
- **Cardinality**: metrics label additions bounded and tested.
- **Coverage gate**: every new module 100 % line/function; allowlist only for
  provably unreachable defense with stale-mask self-check.
- **Existing production logs**: `.90` has historical captured prompts/bodies
  from before R21; retention/deletion is decided by role `compliance`
  (`chimera/chimera-swarm#799`); rollout does not delete them without an
  Owner instruction (note in deploy note).

## Test plan (summary)

- Hermetic (fetch mock + captured fixtures): blocklist globs, inbound key
  objects/limits/labels, secret refs incl. 0600 rejection and call-time
  rotation, effort translation tables incl. minimal/unsupported 400/precedence,
  DeepSeek wire bodies (fixtures replayed), error contract statuses/504/502/
  413/Retry-After, metadata table rows/independent-of-capture, TTFB, JSON log
  format + keyLabel enrichment, metrics labels/bounds, tier endpoint, admin vs
  inference listener auth, TLS config validation, doctor checks, config
  serialization round-trips (`${NAME_FILE}`, key objects), version/health.
- Live (RUN_LIVE=1, gated per key; **DeepSeek flash only** — no other model
  without Owner approval): `tests/deepseek.test.ts` effort ladder per level
  (minimal/low/medium/high/xhigh/max), `thinking` enabled/disabled variant,
  + default clone behavior; existing provider suites unchanged; TLS smoke on
  `.90` during rollout.
- DoD per package: `bun run format && bun run typecheck && bun run lint &&
  bun run test:coverage` green, then independent review subagent.

## Builder-check resolutions (settled here; no owner question open)

- Absent `reasoning` block on an external provider = `wire: "none"` (explicit
  effort controls rejected 400); Bedrock keeps native behavior, only
  `ccpp_reasoning_effort` is rejected everywhere. See §1.4.
- Admin without TLS runs only on loopback (downgraded + warning); listener
  topology changes on reload save + log "restart required". See §1.5.
- Secret read failure semantics + Bedrock dev AWS env + 0600 ownership: §1.1.
- DeepSeek clones share credential pool/cooldown via `cloneOf` +
  `credentialScope`: §1.7.
- Telemetry observer/metrics single owner, always-active observation,
  retention + endpoint bounds, `/api/chat` caller label: §4.2–4.3.
- Error contract for all non-2xx statuses and exclusion of mid-stream errors:
  §3.
- Rollout CA SAN/distribution scope: §7.
- Key-limit estimate basis (raw inbound, pre-optimizer) vs provider guard
  (post-optimizer preview): §2.
- TLS/admin test seam + fixture certs + hermetic subprocess smoke: §1.5.

## Resolved implementation choices (no open decision markers)

- Writer-worker job shape for metadata: `WriterJob` becomes a union
  `{ kind: "turn"; ... } | { kind: "metadata"; record: RequestMetadataRecord }`
  in the same worker queue/batch (no second queue).
- Doctor flag: `doctor --config <path>`; CLI version: `ccpp --version` and
  `ccpp version`.
- Non-DeepSeek `contextWindows`: researched from official provider docs during
  M6 Task 6.1 with sources recorded in AGENTS.md/config comment; unknown →
  provider stays without window with a doctor warning (never invented).
- `x-ccpp-served-model` also on `/api/chat`; metadata endpoint query params:
  `days` clamp 1..90, `limit` 1..5000 default 500, `offset` ≥ 0, `key`/`tier`
  exact string filters.

---

## Amendment 2026-12-30 — dual inference listeners (H5; supersedes parts of §1.5 / §7)

**Owner decision (2026-12-30, recorded as H5 above):**

- The Owner requires `~/.claude/settings.json` to remain **unchanged**: the
  home Claude Code keeps calling `http://192.168.1.90:8787` (plain HTTP LAN,
  no CA/TLS override in settings).
- The swarm still requires TLS (hard rule R25, H3 native TLS). Therefore BOTH
  inference schemes are supported simultaneously:
  - **8787 plain HTTP inference** on `server.port` — same inference handler,
    explicitly configured for home clients; this is an **explicitly
    Owner-accepted exception to R25 for 8787**;
  - **8789 HTTPS inference** on the new `server.tlsPort` — same inference
    handler with `server.tls`, for swarm clients
    (`https://192.168.1.90:8789` + private CA trust);
  - **8788 admin HTTPS** — unchanged, inherits `server.tls`.
- **Semantics (§1.5 amendment):**
  - `server.tls` present + `server.tlsPort` absent: UNCHANGED (inference on
    `server.port` uses TLS).
  - `server.tls` present + `server.tlsPort` present (dual mode): `tlsPort`
    serves the inference surface over HTTPS with `server.tls`; `server.port`
    serves the same handler over plain HTTP with a startup warning naming the
    plain-HTTP host:port (non-loopback notes LAN plaintext). Admin remains
    `admin.tls ?? server.tls` (HTTPS).
  - `server.tlsPort` without `server.tls` → structural config error.
    `tlsPort` must be an integer 1..65535, distinct from `server.port` and
    `admin.port` (config-validation errors), is serialized/round-tripped, and
    is config-only (no env override; declaration literal `8789`; compose
    host-side mapping `TLS_INFERENCE_PORT` defaults to 8789).
  - `startListeners` returns `{ inference, inferenceTls?, admin? }`;
    `listenerTopologyKey` includes `tlsPort`/dual mode (changing it triggers
    `restart required for listener changes`); shutdown stops all three
    listeners; all listener plans resolve before any serve call (no
    half-start). Doctor emits a WARN informational dual-mode line (never an
    error; doctor still exits 0) and errors on `tlsPort` range/conflicts or
    `tlsPort` without `server.tls`.
- **Compose/Dockerfile amendment:** publish THREE ports on `${BIND_IP:?}` +
  `127.0.0.1` (8787 plain inference, 8789 HTTPS inference, 8788 admin);
  `EXPOSE 8787 8788 8789`; both healthchecks (byte-identical) probe in order
  HTTPS on 8789 (dual mode), then HTTPS on 8787 (single-listener TLS), then
  plain HTTP on 8787 (dev), each `rejectUnauthorized: false` for HTTPS and
  2xx-only `HEAD /api/hello`; compose `environment:` stays secret-free (no new
  env vars for dual mode).
- **Rollout §7 amendment:** the home client step no longer modifies
  `~/.claude/settings.json` (no `NODE_EXTRA_CA_CERTS` needed for 8787); the
  swarm handoff base URL is `https://192.168.1.90:8789` (+ CA trust); rollback
  needs no settings restore; verification covers HTTP 8787 and HTTPS 8789
  (both `/api/hello` + inference), admin HTTPS 8788 with admin key, three
  published ports, and in-container doctor exit 0 with the dual-mode warning.
- **H4 unchanged:** rollout stays Owner-manual; the agent never touches `.90`
  (the agent prepares this add-on + updated declaration/runbook only).

- **Amendment 2026-12-30b (supersedes the zai `reasoning: {wire:"none"}` ruling above):**
  during the Owner-manual image test, Claude Code sent `output_config.effort`
  and the `wire:"none"` zai mapping rejected it with `400 Provider "zai":
  reasoning effort is not supported` (same class of 400 observed for DeepSeek
  before its `anthropic_reasoning_effort` block was present on `.90`). The
  z.ai native Anthropic wire was live-probed 2026-12-30: baseline,
  `reasoning_effort:"high"`, `output_config:{effort:"high"}` and
  `thinking:{type:"disabled"}` all returned 200. The declaration and example
  therefore use `reasoning: { wire: "anthropic_reasoning_effort" }` for zai
  (top-level `reasoning_effort` via the documented DeepSeek map; `output_config`
  removed). Consequence: explicit client effort and role-key `defaultEffort`
  are now mapped on the zai candidate too (no 400); `zaiWire` remains the
  opt-in OpenAI-wire alternative. `.90`'s live config was patched with the
  same `reasoning` blocks (deepseek + zai) before the new image was re-applied.

- **Amendment 2026-12-30c (OpenAI-wire effort mapping for eurouter/gemini/mistral):**
  live `request_metadata` showed Claude Code sends `output_config.effort` on
  every request (`high`/`low`), so `wire:"none"` on the remaining OpenAI-wire
  providers would reject every Claude-Code request with 400. Live probes
  2026-12-30 (tiny `max_tokens`): Google Gemini OpenAI surface
  (`gemini-flash-latest`) accepts `reasoning_effort:"high"` -> 200 (mapped via
  `openai_reasoning_effort`); EUrouter could not be verified (account returns
  `402 Insufficient balance` for baseline and effort field) — declaration and
  example use the standard `openai_reasoning_effort` mapping with an
  UNVERIFIED note to re-probe when funded; Mistral rejects the field
  (`400 "reasoning_effort is not enabled for this model"` on
  `ministral-14b-2512`), so its declaration/example keeps `wire:"none"`
  (explicit 400 at the proxy; generic forwarding would just move the 400
  upstream). Mistral is not referenced by any virtual tier; direct Claude-Code
  traffic to Mistral remains limited until a per-model effort policy exists.
