# Threat Model

> **Scope.** This document describes the security model of the proxy: its trust
> boundaries, the assets it protects, the controls in place, and the risks that
> are **accepted by design**. The binding, hand-maintained source of truth for
> the two accepted exposures is the root
> [`AGENTS.md`](../AGENTS.md) "Threat model (operator-trust boundary)" and
> "Security & configuration" sections; this file expands on them for reviewers.
> If the two ever disagree, `AGENTS.md` wins.

---

## Trust model in one line

The proxy has **two credential scopes**: inference keys gate the inference
listener only, while admin keys gate the management surface on the separate
admin listener; an authenticated **operator** (holder of an admin key) is
trusted, an inference client is trusted only to run inference within its key
limits, and everyone else is untrusted. The network layer (LAN-only bind +
admin TLS off-loopback) reduces who can reach each surface; the split key pools
keep inference credentials from authorizing management; CSRF + CSP protect the
browser-driven admin surface.

---

## Trust boundaries

```mermaid
flowchart LR
    subgraph Untrusted["Untrusted network (LAN)"]
        CC["Claude Code /<br/>API client"]
        BROWSER["Operator browser<br/>(config / logs / chat UI)"]
    end

    subgraph Proxy["Proxy (trusted process)"]
        AUTH["authenticateInbound<br/>(constant-time key check)<br/>inference listener :8787"]
        ADMIN_AUTH["authenticateAdmin<br/>(constant-time key check)<br/>admin listener :8788"]
        CSRF["assertCsrf<br/>(x-ccpp-csrf + same-origin Origin)"]
        INFER["Inference routes<br/>/v1/messages, count_tokens,<br/>/v1/models, /v1/tiers"]
        MGMT["Management routes<br/>/status.json, /api/config*, /api/logs/*,<br/>/api/chat, /api/providers/status, /metrics"]
        SECRETS["Resolved secrets<br/>(Bedrock + provider keys, keys)"]
    end

    subgraph Upstream["Upstream (trusted credentials)"]
        BR["AWS Bedrock<br/>runtime + mantle + control-plane"]
        EXT["External providers"]
    end

    CC -->|Bearer inference key| AUTH
    AUTH --> INFER
    BROWSER -->|Bearer admin key + CSRF| ADMIN_AUTH
    ADMIN_AUTH --> CSRF --> MGMT
    MGMT --> SECRETS
    INFER -->|real Bedrock credential| BR
    INFER -->|provider API key| EXT
    MGMT -.->|config-write can point discovery at any HTTPS host| EXT
```

The **LAN-only bind** is a network-layer control that sits in front of all of
this: the published host ports are bound only on `${BIND_IP}` (a private
RFC-1918 IPv4) + `127.0.0.1`, never `0.0.0.0` and never a VPN/virtual interface.
The inference listener (`PORT`, default 8787) and admin listener (`ADMIN_PORT`,
default 8788) are separate surfaces with separate key pools. The admin listener
requires TLS on any non-loopback bind (`server.tls` / `admin.tls`); without TLS
it is allowed only on loopback and a non-loopback admin bind is downgraded to
`127.0.0.1` with a warning. The network bind reduces reachability but is **not**
a substitute for the key gates.

---

## Assets

| Asset | Where it lives | Protection |
|---|---|---|
| **Admin key(s)** (`ADMIN_KEY_FILE` / `config.admin.keys`) | owner-only file (0600/0400) read at call time | Constant-time compare via `authenticateAdmin`; gates the entire management surface on the admin listener only. Highest-value credential (can reveal provider secrets via `/api/config`). |
| **Inference key(s)** (`PROXY_INBOUND_KEY_FILE` / legacy `PROXY_INBOUND_KEY` / `config.inboundAuth.keys`) | owner-only file or legacy `.env` | Constant-time compare via `authenticateInbound`; gates the inference listener only (never management); per-key limits/defaultEffort apply. |
| **Bedrock credential** | Production: owner-only secret file via `${BEDROCK_API_KEY_FILE}` (`credentialFile` also supported); local dev may use a legacy `${VAR}` env ref | Never logged; sent only to Bedrock hosts. Long-term key region-agnostic; dev tokens are short-lived, region-scoped, minted on demand. Secret refs are restored on UI save, never baked into `config.local.jsonc`. |
| **External-provider API keys** | Production: owner-only secret files via `${*_FILE}` refs / `credentialFile`; local dev may use legacy `${VAR}` refs | Never logged; sent only to the configured provider host with its declared auth style. |
| **Per-key limits / effort** (`contextWindowTokens`, `maxOutputTokens`, `defaultEffort` on an inbound key entry) | `config.inboundAuth.keys` | Over-band requests are rejected 413 `request_too_large` naming the key label + limit (raw inbound estimate, before routing); a key's band never grants management rights. |
| **Minted SigV4 dev token** | in-memory (per-region cache) | Never returned by any endpoint — `describeAuth` exposes metadata only. Regenerable. |
| **Captured turn logs** | `logs/` (config-gated, git-ignored) | Dirs `0o700`, files `0o600`; session ids sanitized against path traversal. Turn capture is opt-in (all modules off by default); the always-on `request_metadata` rows (labels/ids/status/efforts/tokens/TTFB only — no prompts, bodies, headers, or key values) are written whenever `logging.enabled` and read via admin-only `GET /api/logs/metadata`. |

---

## Controls in place

| Control | Mechanism |
|---|---|
| **Split authentication** | `authenticateInbound` (constant-time, `config.inboundAuth.keys`) gates inference routes on the inference listener; `authenticateAdmin` (constant-time, `config.admin.keys` only) gates the management surface on the admin listener. Inference keys never authorize management and admin keys never authorize inference. `/status.json` and `/v1/models` are no longer public on any listener. |
| **Listener split & admin TLS** | Inference listener (`PORT` 8787) serves only `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, `/v1/tiers`, `/api/hello`; admin listener (`ADMIN_PORT` 8788, optional, no `admin` block → management 404 everywhere) serves the management surface. Native `server.tls`/`admin.tls`; admin binds loopback-only unless TLS is configured (non-loopback without TLS downgraded with a warning). |
| **CSRF protection** | `assertCsrf` requires the `x-ccpp-csrf` header **and** a same-origin `Origin` on `POST /api/config` and `POST /api/chat` (admin listener). |
| **Browser hardening** | HTML pages carry `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. HTML interpolation is escaped (`escapeHtml` / `jsonForScript` / `window.esc`). The Tailwind/Alpine CDN scripts are version-pinned with SHA-384 SRI + `crossorigin="anonymous"`. CSP still allows `'unsafe-inline'`/`'unsafe-eval'` for inline page scripts and the Tailwind Play CDN (accepted residual, compensated by the escaping audit). |
| **Network exposure** | LAN-only publish (`${BIND_IP}` + `127.0.0.1`), never `0.0.0.0`/VPN. |
| **Secret persistence** | `${ENV}`, `${NAME_FILE}`, and `keyFile`/`credentialFile` references are restored on UI save, so resolved secrets are never written back into `config.local.jsonc`; in production the file holds only path refs and secret values live solely in owner-only (0600) files. `docker inspect` on the production compose shows only `*_PATH`/`*_FILE` names (+ `CCPP_COMMIT`/`CCPP_VERSION` are build args baked into the image ENV, never `environment:` entries). |
| **Secret redaction** | Minted dev token never leaves the process; logs reference secrets by env-var name, never value. Resolved `/api/config` secrets require a valid admin key. |
| **Public HTML shells** | Admin HTML pages carry no embedded secret or live snapshot: `/` seeds an empty snapshot and refreshes `/status.json` via the admin-authenticated `window.adminFetch`; chat loads its model list from admin `/status.json`. |
| **Path-traversal defense** | `LogStore.safeSessionId` rejects `.`/`..` and enforces a containment check; the session route allow-lists the segment (incl. dotted ids). |
| **Transport for external discovery** | `isSecureExternalUrl` enforces `https://` (localhost/loopback dev exception) and `assertSafeExternalOrigin` rejects literal private/link-local/loopback/metadata hosts at config validation, route time, and discovery (localhost/127.0.0.1/::1 allowed for dev; DNS-rebinding out of scope). Upstream redirects are refused (never followed). |
| **Trust-boundary parsing** | Untrusted JSON (inbound bodies + upstream responses) goes through `parseJsonObject` / `parseUpstreamJson`, never a bare `JSON.parse(...) as T`. |
| **Resource bounds** | Upstream fetches have per-attempt time-to-headers timeouts + idle/body caps + client-abort propagation (retry/backoff sleeps abortable); log capture cancels on disconnect/end + capture timeout; ZIP export enforces entry/size limits; capture/writer enforce byte/queue budgets; inbound request-shape `limits` and bounded body reads. |

---

## Accepted risks (by design)

These are **not defects** — they follow from the "authenticated operator is
trusted" model and are documented so they aren't mistaken for bugs. See
[`AGENTS.md`](../AGENTS.md) for the authoritative wording.

### 1. `GET /api/config` returns resolved secrets to any valid ADMIN-key holder

The authenticated config response includes the resolved Bedrock credential,
external-provider API keys, and the inbound/admin keys in cleartext —
intentional, so the operator can view/edit the keys they manage
(reveal-on-demand in the UI). **Blast radius:** a single leaked admin key
exposes *every* configured secret. Rotate the keys (`bun run cli setup
--rotate`) if exposure is suspected. A leaked inference key does NOT grant
management access (it cannot read `/api/config`); its blast radius is inference
usage subject to the key's limits. *If operators are not trusted*, mask secrets
(last-4) in the GET response — deliberately not done today.

### 2. Authenticated config-write can send a provider credential to a chosen public HTTPS host

An authenticated **admin-key** operator can set an external provider's
`modelsUrl`/`baseUrl` to an arbitrary host; discovery then fetches it **with a
Bearer credential**, and message handlers fetch derived paths. (An inference key
cannot perform config writes.) `isSecureExternalUrl` enforces `https://`
(local dev loopback exception), and `assertSafeExternalOrigin` blocks literal
private/link-local/loopback/metadata hosts (RFC-1918, `169.254.169.254`, IPv6
link-local/ULA, IPv4-mapped IPv6) at config validation, route time, and
discovery; `localhost`/`127.0.0.1`/`::1` literals remain allowed for local dev.
DNS-based rebinding to an internal address is out of scope for the config-time
check. Pointing at a public host with the credential remains inherent to a
*configurable* proxy and admin-gated. *If operators are untrusted*, add an egress
allow/deny list + resolved-IP checks for discovery + message fetches —
deliberately not done today; the LAN bind limits reachability.

---

## Out of scope / non-goals

- **Multi-tenant isolation.** The proxy is single-operator; there is no
  per-user authorization within the admin-key tier (inference keys carry
  per-key limits/labels but never management rights).
- **Rate limiting / quota enforcement.** Not implemented at the inbound edge
  (credential-pool 429 cooldowns protect upstream quotas, not the proxy); the LAN
  bind + trusted operator model is the mitigation. A public deployment would need
  a gateway in front.
- **Gateway-side response caching.** Intentionally omitted (leakage risk, low
  hit rate for coding); provider-native prompt caching is forwarded verbatim.
- **Secrets management / rotation automation.** Secrets live in owner-only key
  files (or `.env`/config); rotation is manual (`setup --rotate`).

---

## If you are deploying to an untrusted network

The defaults assume a trusted operator on a LAN. To harden for a hostile
environment, in priority order:

1. Put an authenticating reverse proxy / API gateway in front (TLS, rate limits,
   per-user auth).
2. Mask secrets (last-4) in `GET /api/config` instead of returning resolved
   values.
3. Add an egress allow/deny list for discovery + message fetches (block
   link-local / RFC-1918 / cloud-metadata IPs).
4. Rotate the admin and inference keys regularly and treat the admin key as a
   high-value credential; keep the admin listener on loopback or behind TLS.
