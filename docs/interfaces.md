# Interfaces

APIs, internal interfaces (DI seams), and external integration points.

---

## HTTP API (inbound)

The proxy runs **two listeners** (three sockets in dual-listener mode) via
`startListeners` in `src/server.ts`, each with its own
`createFetchHandler(getRuntime, reloadRuntime, surface)` and declarative route
table:

- **Inference listener** (`PORT`, default 8787; native HTTPS when `server.tls`
  is configured without `tlsPort`): serves only `POST /v1/messages`,
  `POST /v1/messages/count_tokens`, `GET /v1/models`, `GET /v1/tiers` (all
  inference-key gated) and the public `HEAD|GET /api/hello`. Everything else →
  `404`. **Dual-listener mode** (`server.tls` + `server.tlsPort`, e.g. 8789):
  an additional HTTPS inference listener serves the SAME handler on `tlsPort`
  with `server.tls`, while `PORT` serves plain HTTP (startup warning naming
  host:port; explicit operator/Owner choice, e.g. 8787 plain for unchanged home
  settings + 8789 HTTPS for swarm clients).
- **Admin listener** (`ADMIN_PORT`, default 8788; `admin.tls ?? server.tls`,
  optional `admin` block): serves the management/observability surface. Without
  an `admin` block no admin listener starts and every admin route returns `404`
  (on every listener). Without TLS the admin listener is allowed only on
  loopback; a non-loopback admin bind is downgraded to `127.0.0.1` with a
  warning. All management **API** routes authenticate against `config.admin.keys`
  ONLY (`authenticateAdmin`) — inference keys never authorize management.
  `/status.json` and `/v1/models` are no longer public on any listener.

The **Auth** column below names the key pool: *inference key*
(`config.inboundAuth.keys`, `authenticateInbound`) vs *admin key*
(`config.admin.keys`, `authenticateAdmin`). `POST /v1/messages` and
`count_tokens` self-authenticate inside their dispatchers; the other inference
routes are gated by the route table.

### Inference listener routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/v1/messages` | inference key (self, in dispatcher) | Core inference. Body is an Anthropic Messages request; `model` is a canonical id. Returns Anthropic JSON or SSE stream. |
| `POST` | `/v1/messages/count_tokens` | inference key (self, in dispatcher) | Token counting. Supported only for Claude passthrough (Path P) with a `countTokensPath`; otherwise `400`. |
| `GET` | `/v1/models` | inference key | Canonical model ids (+ virtual tiers with `aliasOf`, `candidates`, `available`, `reasons` — blocked candidates excluded) as `{ data: [...] }`, sorted. |
| `GET` | `/v1/tiers` | inference key | Configured virtual tiers in config order: `{ tiers: [{ name, candidates, available, resolution, reasons }] }` (blocked candidates excluded; R3 drift check). |
| `HEAD` | `/api/hello` | none | Connection-warming probe → `204` (unlogged). Also on the admin listener. |
| `GET` | `/api/hello` | none | Health/version JSON: `{ status: "ok", version, commit }` (unlogged; version/commit from `src/version.ts` — package version + `CCPP_COMMIT` build-arg/git/unknown). |

### Admin listener — management surface

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/` or `/status` | none (HTML shell) | Registry HTML page (public markup; seeds an empty snapshot and refreshes `/status.json` via the admin-authenticated `window.adminFetch`). |
| `GET` | `/status.json` | admin key | Registry snapshot JSON (includes `sources`, ephemeral-key marker, `servingAccount`, warnings). |
| `GET` | `/config` | none (HTML shell) | Config editor HTML page (browser attaches the admin key on each fetch). |
| `GET` | `/providers` | none (HTML shell) | Providers serving-state HTML page (discovery + per-key cooldown/quota view). |
| `GET` | `/logs` | none (HTML shell) | Log viewer HTML page (public markup). |
| `GET` | `/chat` | none (HTML shell) | Chat test page (only when `chatPage.enabled`); loads models from admin `/status.json`. |
| `GET` | `/api/config` | admin key | Config as stored on disk (serialized). |
| `GET` | `/api/config/status` | admin key | Per-region and per-external-provider model counts + active flags + warnings. |
| `GET` | `/api/config/auth` | admin key | Effective outbound credential per provider (mints a dev SigV4 token when in dev mode). |
| `POST` | `/api/config` | admin key **+ CSRF** | Validate + persist + hot-reload a new config. Requires the `x-ccpp-csrf` header and same-origin `Origin`. |
| `GET` | `/api/providers/status` | admin key | Per-provider discovery + key-cooldown/quota state. |
| `GET` | `/metrics` | admin key | Prometheus text exposition of in-memory counters: `ccpp_requests_total{provider,model,status,key_label,tier}`, token families incl. `ccpp_tokens_thinking_total` (distinct `(key_label,tier)` admission capped at 100 pairs/family, overflow `other`), global `ccpp_ttfb_ms_sum`/`ccpp_ttfb_ms_count`, latency sum/count, failover attempts, `ccpp_cooldown_keys` gauge. |
| `POST` | `/api/chat` | admin key **+ CSRF** | Server-side chat inference reusing the routing/translation machinery and the server-side credential — no credential in the browser. Requires the `x-ccpp-csrf` header and same-origin `Origin`; also enforces `chatPage.enabled`. |
| `GET` | `/api/logs/system` | admin key | List stored (deduplicated) system prompts. |
| `GET` | `/api/logs/system/{hash}` | admin key | A single system prompt record. |
| `GET` | `/api/logs/sessions` | admin key | List captured sessions. |
| `GET` | `/api/logs/sessions/{session}` | admin key | List turns in a session. |
| `GET` | `/api/logs/sessions/{session}/{turn}` | admin key | A single turn record. |
| `GET` | `/api/logs/analytics?days=7` | admin key | Day × tier × provider token/latency/error aggregates over the last `days` days (default 7, clamped 1..90), plus an additive `optimizer` A/B readout (`{ arms: [...] }`, one row per token-optimizer arm present). |
| `GET` | `/api/logs/metadata?days=7&key=&tier=&limit=500&offset=0` | admin key | Always-on request-metadata rows (one per authenticated inference request; no prompt content). `days` clamped 1..90 (default 7), `limit` 1..5000 (default 500), `offset` >= 0, `key`/`tier` exact filters. Returns `{ days, limit, offset, rows, total, byKey }`; rows include requested/effective effort, token usage, estimate/exact input tokens, TTFB/latency and status; `byKey` summarizes the full filtered window grouped by (key_label, tier). |
| `GET` | `/api/logs/export/system` | admin key | ZIP of all system prompts. |
| `GET` | `/api/logs/export/sessions?range=all\|today\|1h` | admin key | ZIP of session turns for the range. |
| `HEAD`/`GET` | `/api/hello` | none | Same public probe / health JSON as the inference listener. |

Unknown routes return a `404` Anthropic-style error body.

> **HTML response headers.** Every served HTML page (`/`, `/status`, `/config`,
> `/providers`, `/logs`, `/chat`) is returned with a hardening header set: a
> `Content-Security-Policy` (`default-src 'self'`; scripts/styles allow
> `'unsafe-inline'`/`'unsafe-eval'` + the Tailwind/Alpine CDNs; `connect-src
> 'self'`; `img-src 'self' data:`; `object-src`/`base-uri`/`frame-ancestors`
> `'none'`; `form-action 'self'`), `X-Content-Type-Options: nosniff`, and
> `Referrer-Policy: no-referrer`. The two CDN scripts (Tailwind 3.4.17, Alpine
> 3.14.1) are exact-version pinned with SHA-384 SRI + `crossorigin="anonymous"`.
> `'unsafe-inline'`/`'unsafe-eval'` remain because the Tailwind Play CDN
> compiles classes with eval and pages carry inline scripts (accepted residual;
> untrusted values are escaped via `escapeHtml`/`window.esc`).

---

## Inbound authentication contract

Claude Code presents an inference key as either `Authorization: Bearer <key>`
or `x-api-key: <key>`. `authenticateInbound` extracts and validates it
(constant-time) against `config.inboundAuth.keys` (owner-only key files read at
call time via `${PROXY_INBOUND_KEY_FILE}`/`keyFile`; legacy `${PROXY_INBOUND_KEY}`
still works with a warning). The key entry returned carries labels/limits.

The admin listener uses a separate credential pool: `authenticateAdmin(req,
config)` validates the presented credential (same header forms, constant-time,
call-time file reads) against `config.admin.keys` ONLY and returns the matched
`AdminKeyEntry`. An inference key is rejected on admin routes; an admin key is
rejected on inference routes. Without an admin block there are no admin keys,
so admin routes 404 (no listener starts).

> **Client gotcha:** `ANTHROPIC_API_KEY` must be empty on the client, or Claude
> Code prefers it over `ANTHROPIC_AUTH_TOKEN` and bypasses the proxy.
> `ANTHROPIC_BASE_URL` must **not** end in `/v1` (Claude Code appends
> `/v1/messages`).

### CSRF contract (state-changing management POSTs)

`POST /api/config` and `POST /api/chat` (admin listener) additionally require a
CSRF check (`assertCsrf`) on top of the admin key: the request must carry the
`x-ccpp-csrf` header (a custom header only same-origin script can set without a
CORS preflight the server never approves), and if the browser sends an `Origin`
it must match the server's origin. Failure throws `UnauthorizedError` → `401`.

---

## Routing internals (`server.ts`)

`createFetchHandler(getRuntime, reloadRuntime, surface)` builds a handler for one
listener surface (`Surface = "inference" | "admin"`), matching requests against
`INFERENCE_ROUTES` or `ADMIN_ROUTES`. Each listener has its own handler and
credential gate (`authenticateInbound` on inference, `authenticateAdmin` on
admin). `startListeners(opts)` binds the inference listener, an additional
HTTPS inference listener (only in dual-listener mode: `server.tls` +
`server.tlsPort`) and the admin listener (only when `config.admin` is set),
returning `{ inference, inferenceTls?, admin? }`; it
accepts an injectable `serve` seam for tests and loads TLS material from
`server.tls` / `admin.tls`. `listenerTopologyKey(config, env)` detects listener
changes (incl. `tlsPort` / dual mode) on hot-reload (the reload saves + logs
`restart required for listener changes` while existing listeners keep serving).

### `Route`
```ts
interface Route {
  method: string;
  name: string;                       // human-readable label (diagnostics)
  match: (pathname: string) => string[] | null; // captured params, or null to skip
  requiresAuth: boolean;              // gate behind the surface's key pool
  requiresCsrf?: boolean;             // POSTs: also require x-ccpp-csrf + Origin check
  handler: (ctx: RouteContext) => Response | Promise<Response>;
}
```
Matchers: `exact(...paths)` matches one of several equivalent exact pathnames
(returns `[]`); `prefix(base)` matches a prefix and captures the remaining path
as `/`-split, non-empty, `decodeURIComponent`'d segments (used by the log
system-hash / session routes). The chat page's shell route is registered only
when `chatPage.enabled` (admin surface only). Without an admin block every admin
route 404s (except the public `/api/hello` probe).

### `RouteContext`
The per-request bundle passed to every handler: `req`, `method`, `params`
(captured path segments), the live runtime references (`config`, `tokenProvider`,
`catalogManager`, `logStore`, `cooldownStore`, `sessionAffinityStore`),
`reloadRuntime`, and a **structural** `url` view
```ts
url: { searchParams: { get(name: string): string | null } }
```
(a minimal structural type, not the DOM/Bun `URL`, to avoid the lib collision
noted in `AGENTS.md`).

### Gates & helpers
- Inference surface `requiresAuth` — validates the inference key via
  `authenticateInbound(req.headers, config.inboundAuth.keys)`.
- `authenticateManagement(req, config)` — admin surface `requiresAuth` gate; wraps
  `authenticateAdmin(req, config)` (`config.admin.keys` only).
- `assertCsrf(req, url)` — runs before a `requiresCsrf` handler (see the CSRF
  contract above).
- `resolvePort()` / `parsePortOverride()` — parse `PORT` (default 8787) and
  `ADMIN_PORT` (default `admin.port` 8788) with integer `(0, 65536)` guards;
  invalid values throw (fail fast).

---

### Listener seams (`server.ts`)
```ts
type Surface = "inference" | "admin";
interface ServeOptions { hostname: string; port: number; fetch: ListenerHandler;
                         idleTimeout: number; tls?: TlsMaterial }
interface StartListenersOptions { config: ProxyConfig; inferenceHandler: ListenerHandler;
                                  adminHandler: ListenerHandler;
                                  env?: Readonly<Record<string, string | undefined>>;
                                  serve?: ServeFn | typeof Bun.serve }
interface StartedListeners {
  inference: ListenerServer;
  inferenceTls?: ListenerServer;   // dual mode: HTTPS on server.tlsPort
  admin?: ListenerServer;
}
```
`createFetchHandler(getRuntime, reloadRuntime, surface)` returns the per-surface
handler; `startListeners` binds them (`env.HOST`/`PORT` for inference,
`env.ADMIN_HOST`/`ADMIN_PORT` for admin, `admin.tls ?? server.tls`); in dual
mode (`server.tls` + `server.tlsPort`) `PORT` is plain HTTP and `inferenceTls`
serves HTTPS on `server.tlsPort` (same handler; a startup warning names the
plain-HTTP host:port; `tlsPort` must not collide with the inference/admin
ports, and all listener plans are resolved before any serve call); a
non-loopback admin bind without effective TLS is downgraded to `127.0.0.1`
with a warning, and an explicit `ADMIN_HOST` env wins over the all-interfaces
downgrade. `shutdownGracefully`/`installShutdownHandlers` stop all three
servers. `doctorConfigDiagnostics` emits a WARN informational line in dual mode
(plain HTTP explicitly enabled; never an error) and errors on `tlsPort`
range/conflict/`tlsPort` without `server.tls`.
`CCPP_VERSION`/`CCPP_COMMIT` (reported by `/api/hello`) are build
args baked into the image ENV — compose never maps them in `environment:`.

## Internal interfaces (dependency-injection seams)

These structural interfaces decouple the code and enable real test doubles.

### `HeaderReader` (`auth/inbound.ts`, `http/upstream.ts`)
```ts
interface HeaderReader { get(name: string): string | null }
```
Avoids depending on the global `Headers` type (which resolves ambiguously
between Bun and `undici-types` in tests).

### `DiscoveryClient` (`model/catalog.ts`)
```ts
interface DiscoveryClient {
  listFoundationModels(awsRegion: string): Promise<FoundationModelSummary[]>;
  listInferenceProfiles(awsRegion: string): Promise<InferenceProfileSummary[]>;
  listMantleModels(awsRegion: string): Promise<MantleModel[]>;
}
```
`createHttpDiscoveryClient` is the live implementation.

### `RegionTokenProvider` (`model/catalog.ts`)
```ts
type RegionTokenProvider = (awsRegion: string) => Promise<string> | string;
```
Returns a region-agnostic long-term key, or a per-region minted dev token.

### `RouteTarget` (`router.ts`)
The resolved outbound target for a single request: `provider`, `backend`,
`translationPath`, `awsRegion`, `origin`, `path`, `streamPath`,
`countTokensPath`, `invocationId`, `isAnthropic`, `credentialScope`
(`cloneOf ?? provider` for external targets — a clone shares its base pool's
cooldown/quota/serving state — and `"bedrock"` for Bedrock), plus optional
capability / routing fields: `strictTools` (OpenAI strict function calling),
`sanitizeUnsupportedServerTools` (Path P server-tool sanitization),
`externalAnthropic`, `zaiWire`, `reasoning` (the resolved
`ProviderReasoningConfig` — `wire`, mapped `effortMap`, `defaultEffort`,
`thinkingDisabled` — set for external targets only; absent for Bedrock, which
keeps native effort-field behavior), `credentials` (external credential pool in
failover order), and `contextWindowTokens` (smallest matching `contextWindows`
guard).

---

## Outbound integration points

```mermaid
graph LR
    subgraph Bedrock
        CTRL["control: bedrock.{region}.amazonaws.com<br/>/foundation-models, /inference-profiles"]
        CONV["converse: bedrock-runtime.{region}.amazonaws.com<br/>/model/{id}/converse[-stream]"]
        MAN["mantle: bedrock-mantle.{region}.api.aws<br/>/v1/chat/completions, /anthropic/v1/messages"]
    end
    subgraph External
        ANT["type=anthropic: {baseUrl}/v1/messages"]
        OAI["type=openai: {baseUrl}/chat/completions"]
        DISC["modelsUrl: OpenAI-style /models (discovery, bearer)"]
    end
    PROXY["proxy"] --> CTRL & CONV & MAN & ANT & OAI & DISC
```

### Outbound header styles

| Route | Header | Notes |
|---|---|---|
| Converse (Path C) | `Authorization: Bearer` | **Rejects `x-api-key` (403).** |
| Mantle OpenAI (Path M) | `Authorization: Bearer` | Accepts either; proxy uses bearer. |
| Anthropic passthrough (Path P) | `x-api-key` **or** `Authorization: Bearer` | Per provider `auth` style; forwards `anthropic-version`/`anthropic-beta`. |
| External discovery (`modelsUrl`) | `Authorization: Bearer` | Always bearer by OpenAI `/models` convention, regardless of message-path auth. |

---

## Error taxonomy

All errors are rendered as an Anthropic-style body:
`{ "type": "error", "error": { "type": "<type>", "message": "<message>" } }`.

`ProxyError` is the base: it carries `status` + `type`, accepts an
`options.cause` threaded into `Error.cause` (so a rethrow preserves the
root-cause chain for the top-level logger), and renders the body via
`toAnthropicBody()`.

| Class | HTTP | `type` | Meaning |
|---|---|---|---|
| `UnauthorizedError` | 401 | `authentication_error` | Inbound credential (or CSRF header/origin) missing/invalid. |
| `BadModelIdError` | 400 | `invalid_request_error` | Canonical model id unparseable. |
| `BadRequestError` | 400 | `invalid_request_error` | Body invalid/unsupported. |
| `PayloadTooLargeError` | 413 | `request_too_large` | Request exceeds inbound caps, a per-key `contextWindowTokens` limit (raw inbound estimate), every candidate's context-window guard, the exact near-limit count, or a final upstream context-too-long error (cause keeps the original `UpstreamError`). |
| `ModelNotFoundError` | 404 | `not_found_error` | Model absent from catalog for target region/backend. |
| `UnsupportedProviderError` | 404 | `not_found_error` | Named provider not configured (distinct from "known provider, unknown model"). |
| `ProviderDisabledError` | 404 | `not_found_error` | Configured provider currently disabled (no usable credential/env ref empty). |
| `ProviderCooldownError` | 429 | `rate_limit_error` | Every usable key of every routable candidate is in 429 cooldown; carries `Retry-After` (real remaining window). |
| `UpstreamError` | upstream status (or 502) | `api_error` | Upstream returned an untranslatable error / non-JSON body; raw body preserved (`upstreamErrorClass` for known rejection classes). Non-2xx statuses (402/429/5xx/401/403/404/422/non-context 400) reach the client unchanged with message `Upstream <status>`. |
| `UpstreamTimeoutError` | 504 | `api_error` | Final transport failure classified as timeout (`Upstream timeout (upstream_timeout)`); client aborts stay 499. |
| `UpstreamUnreachableError` | 502 | `api_error` | Final transport failure classified as unreachable (DNS/connect/TLS/refused; `Upstream unreachable (upstream_unreachable)`). |
| `ConfigError` | 500 | `config_error` | Misconfiguration at startup/request time. |
| `UpstreamRedirectError` | 502 | `api_error` | Upstream returned a 3xx (redirects are refused, never followed — SSRF defense); never retried. |

`UpstreamError` carries the upstream `status`, an `upstreamBody` (the raw
upstream body, preserved unmodified — Claude Code's retry logic matches on
upstream error wording), and a `context` map (route/model identifiers surfaced
in logs only, never in the client body). `ConfigError` also accepts an
`options.cause`.

Successful `/v1/messages` and `/api/chat` responses carry
`x-ccpp-served-model: <served canonical id>` (the candidate that actually
served after failover; added to the final response after any capture tee,
preserving status/headers/streaming body; never set on error responses).
`withServedModel(response, servedModel)` in `src/server.ts` performs this.

`assertNever(value, context?)` is the exhaustiveness guard used at
discriminated-union switch defaults: it is a compile error if a case is
unhandled, and throws with the offending value at runtime for an unexpected
on-the-wire enum the types did not anticipate.
