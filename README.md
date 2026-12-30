# claude-code-provider-proxy

[![CI](https://github.com/MajorProg/claude-code-provider-proxy/actions/workflows/ci.yml/badge.svg)](https://github.com/MajorProg/claude-code-provider-proxy/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/runtime-bun-fbf0df.svg)](https://bun.sh)

An **Anthropic-Messages-mode proxy for [Claude Code](https://code.claude.com)**:
it lets Claude Code drive **any** model from **any** provider behind a single
Anthropic-compliant endpoint. Point Claude Code at the proxy once, then use
Claude, Qwen, GLM, GPT-OSS, DeepSeek, Nova, Llama, Mistral, Gemini, Kimi, and
more — served from **AWS Bedrock** (Claude *and* non-Claude models) and from
**external providers** (DeepSeek, z.ai, Gemini, Alibaba, EUrouter,
Mistral, Moonshot; the Meta/Ember lane is blocked by policy via `blockedModels`).
Bedrock and external providers are first-class peers; the proxy
translates each request to whatever wire format the chosen model needs.

- **One endpoint, any model, any provider** — Claude Code always speaks the
  Anthropic Messages API; the proxy translates outbound per model, whether the
  model lives on Bedrock or an external provider.
- **No hardcoded model catalog** — providers, regions, and models are
  discovered at runtime, so new releases show up without a code change.
- **Streaming + tool use** across every provider, verified against live
  upstreams.
- **Cross-platform Bun CLI** to set up, run (local or Docker), and inspect the
  proxy on macOS, Linux, and Windows.
- **LAN-only by default, split listeners** — inference (8787; optional dual
  HTTPS inference on `server.tlsPort` 8789) and admin (8788) are separate
  listeners with separate key pools and optional native TLS; the host-side
  publish binds only `BIND_IP` + loopback (never `0.0.0.0` host-side); secrets
  live in owner-only key files or env refs, never baked into config.

See [`docs/index.md`](docs/index.md) for a navigable code summary, and
[`AGENTS.md`](AGENTS.md) for the binding project rules and live-verified
per-provider facts.

## Table of contents

- [Why this exists](#why-this-exists)
- [Quick start](#quick-start)
- [Configure Claude Code](#configure-claude-code)
- [Canonical model IDs](#canonical-model-ids)
- [Configuration](#configuration-configlocaljsonc)
- [Local development](#local-development-without-docker)
- [Architecture](#architecture)
- [Contributing](#contributing)
- [License](#license)

---

## Why this exists

Claude Code speaks exactly one wire protocol: the **Anthropic Messages API**
(`POST /v1/messages`). That's great if you only ever use Anthropic's own models
— but the models you want may live elsewhere: on AWS Bedrock, or behind an
external provider's API, each with its own request/response format.

This proxy sits in front of Claude Code and bridges that gap. Inbound it always
speaks the Anthropic Messages format; outbound it translates each request to
whatever the chosen model needs, then streams the response back as Anthropic
SSE. Claude Code doesn't know or care where the model runs — it just sees one
Anthropic-compliant endpoint.

Under the hood the proxy picks one of three outbound paths per model, chosen by
the model's canonical id (not by guessing from its name):

- **Native Anthropic passthrough** — for Claude models (on Bedrock's Mantle
  backend) and for external Anthropic-compatible providers (e.g. DeepSeek,
  z.ai). The body is relayed almost unchanged; near-zero translation.
- **Bedrock Converse** — for any model addressed via Bedrock's `bedrock-runtime`
  Converse API (Bedrock-native schema + binary event stream).
- **OpenAI Chat Completions** — for non-Claude models on Bedrock's Mantle
  backend and for external OpenAI-compatible providers (e.g. Gemini, Mistral).

You never choose a path directly — you pick a model, and the proxy routes it.

---

## Quick start

The proxy runs two ways — pick either. A single **cross-platform Bun CLI**
(Windows, macOS, Linux) drives both:

- **Local mode** (`--local`) — runs the proxy as a bare Bun process. No Docker
  required. Fastest inner loop; great on Windows.
- **Docker mode** (`--docker`) — runs the proxy in a container via
  `docker compose`. Default when Docker is detected.

One-time, from clone to a configured Claude Code:

```bash
git clone https://github.com/MajorProg/claude-code-provider-proxy.git
cd claude-code-provider-proxy

# If Bun isn't installed yet, use the bootstrap shim (installs Bun, then the CLI):
./bootstrap.sh setup            # macOS/Linux
#   .\bootstrap.ps1 setup       # Windows (PowerShell)

# Once Bun is installed, use the CLI directly:
bun run cli setup               # deps + Claude Code + config + auth token
bun run cli up                  # start (auto-picks docker if present, else local)
```

`setup` is fully automated and does all of this:

1. Checks the runtime (Bun) and, for Docker mode, that the Docker daemon is up.
2. Bootstraps `.env` and `config.local.jsonc` from the examples if missing.
3. **Generates owner-only key files** under `secrets/` (dir 0700, files 0600):
   `secrets/proxy_inbound_key` for Claude Code's inference key and
   `secrets/admin_key` for the admin Web UI/API, writing
   `PROXY_INBOUND_KEY_FILE` / `ADMIN_KEY_FILE` to `.env` (256-bit `ccpp_…`
   tokens). Existing real keys are never overwritten (use `--rotate` to force
   new ones); the legacy inline `PROXY_INBOUND_KEY` still works with a warning.
4. **Auto-derives `BIND_IP`** (your LAN IPv4) and writes it to `.env`.
5. Installs **Claude Code** if missing (OS-aware), backing up any existing
   `~/.claude/settings.json` (timestamped) before pointing it at the proxy.

### Commands

```bash
bun run cli <command> [--local|--docker] [--rotate] [--config <path>]
```

| Command | Does |
|---|---|
| `setup` | install deps + Claude Code, bootstrap config, generate key files (`secrets/proxy_inbound_key`, `secrets/admin_key`), configure Claude Code |
| `up` / `start` | start the proxy (Docker or local process) |
| `down` / `stop` | stop the proxy |
| `restart` | stop then start |
| `status` | run status + admin UI URL (`ADMIN_PORT`/`CCPP_ADMIN_URL`; https with `CCPP_TLS_CA_FILE`) |
| `logs` | follow logs (container logs, or the local logfile) |
| `config-claude` | (re)write `~/.claude/settings.json` (backs up first) |
| `ping [sound]` | host-side watcher: poll the admin `/status.json` with `ADMIN_KEY_FILE` and play a sound when `servingAccount` changes (macOS `afplay` default `Glass.aiff`; Linux best-effort `paplay`/`ffplay`/`play`) |
| `doctor [--config <path>]` | diagnose environment (deps, `BIND_IP`, config, key files, admin endpoint; soft admin reachability probe). `--config <path>` validates a specific config file offline with the process env + root `.env` and exits non-zero on errors: secret refs readable/owner-only (literal/legacy refs → warning), TLS files, admin keys/TLS loopback rule, missing provider `contextWindows` (warning), blocked `blockedModels` matches in `virtualModels`/providers, loose `logging.dir` modes (0700 dirs / 0600 files), port conflicts, version+commit |
| `help` | list commands |

**Mode selection:** pass `--local` or `--docker`. With neither, the CLI uses
Docker if it's installed, otherwise local.

**Claude Code base URL (`--base-url` / `CLAUDE_BASE_URL`):** by default
`setup` / `config-claude` write `ANTHROPIC_BASE_URL: http://127.0.0.1:<PORT>`
(Claude Code on the same host as the proxy). If Claude Code instead talks to a
remote proxy (e.g. a NAS at `http://192.168.1.90:8787`), point it there —
persistently via `CLAUDE_BASE_URL` in `.env`, or for a single run via the flag
— so re-running `config-claude` doesn't overwrite the URL back to localhost:

```bash
bun run cli config-claude --base-url http://192.168.1.90:8787
# persistent equivalent: CLAUDE_BASE_URL=http://192.168.1.90:8787  (in .env)
```

Precedence: `--base-url` flag > `CLAUDE_BASE_URL` in `.env` > the
`http://127.0.0.1:<PORT>` default. The value must be a valid `http://` or
`https://` URL (a trailing `/` is stripped).

**Before first launch**, edit `.env`:

- `BEDROCK_API_KEY` — **optional**. Your long-term AWS Bedrock API key
  (region-agnostic bearer). Leave empty to disable Bedrock entirely and run on
  external providers only. (For local dev without a long-term key, set the
  config credential to `dev` and export `AWS_ACCESS_KEY_ID`/
  `AWS_SECRET_ACCESS_KEY`; the proxy mints short-lived per-region tokens.)
- Any external provider key you have — e.g. `ZAI_API_KEY`, `DEEPSEEK_API_KEY`.
  The shipped example config lists the external providers (z.ai, deepseek,
  alibaba, eurouter, gemini, mistral; moonshot commented) with empty
  `"${VAR:-}"` defaults, so setting the key in `.env` is all it takes to
  activate that provider. There is no `meta` provider in the shipped/example
  config — the production declaration has none and `blockedModels` blocks
  `meta.*` / `*muse-ember*`. (Docker mode is secret-free: `docker-compose.yml`
  maps only
  `*_FILE`/`*_PATH` secret-file refs — see `.env.example`'s production
  section — so inline `*_API_KEY` values apply to `--local` host mode.)
- `PROXY_INBOUND_KEY_FILE` — path to the inference key file (auto-generated by
  `setup`: `secrets/proxy_inbound_key`); legacy `PROXY_INBOUND_KEY` still works
  with a warning.
- `ADMIN_KEY_FILE` — path to the admin key file (`secrets/admin_key`), used by
  the admin listener and the CLI (`status`/`ping`/`doctor`).
- `PORT` — inference listener host port (default `8787`). In dual-listener
  mode this host port serves plain HTTP inference.
- `TLS_INFERENCE_PORT` — optional host-side port mapping for the dual-mode
  HTTPS inference listener (default `8789`; container always listens on
  `config.server.tlsPort` = 8789).
- `ADMIN_PORT` — admin listener host port (default `8788`); optional overrides
  `CCPP_ADMIN_URL` (CLI target) and `CCPP_TLS_CA_FILE` (CA bundle for a
  private/self-signed admin certificate).
- `BIND_IP` — **auto-derived** (leave blank to let `setup`/`up` pick your LAN
  IPv4). The published ports bind only on this address + `127.0.0.1`, never
  `0.0.0.0`, and never a VPN/virtual interface. Applies to Docker (host-port
  publish) and local (server bind); on managed platforms (ECS/K8s) it does not
  apply — network exposure is controlled at the platform layer instead.
- `server.tls` / `admin.tls` in `config.local.jsonc` — native HTTPS
  (`{ "certFile": "...", "keyFile": "..." }`, key file 0600/0400); the admin
  listener inherits `server.tls` and is loopback-only without TLS. A non-loopback
  admin bind requires TLS.
- `server.tlsPort` in `config.local.jsonc` — optional dual HTTP/HTTPS
  inference mode: with `server.tls` + `tlsPort` (e.g. 8789), `server.port`
  (8787) serves the same inference handler over plain HTTP (startup warning;
  explicit operator choice) while `tlsPort` serves HTTPS with `server.tls`.
  The production declaration uses this so the home client keeps
  `http://192.168.1.90:8787` (settings unchanged) while swarm clients use
  `https://192.168.1.90:8789` (+ CA trust). Without `tlsPort`, `server.tls`
  means HTTPS on `server.port` as before. `tlsPort` must be 1..65535 and
  distinct from `server.port`/`admin.port`.

### External providers only (no Bedrock)

You don't need any AWS credentials. Bedrock is optional — an empty or
placeholder `BEDROCK_API_KEY` simply disables it, and requests for
`bedrock.*` models get a clean `404 Provider "bedrock" is disabled` error
while every configured external provider keeps working:

```bash
bun run cli setup
echo "ZAI_API_KEY=your-zai-key" >> .env   # activates z.ai (already in the shipped config)
bun run cli restart
```

The admin registry UI (default `http://127.0.0.1:8788/`, loopback only without
TLS) then lists the provider's models (e.g. `zai.anthropic.global.glm-5.3`) and
`bun run cli doctor` reports the per-provider state. If **no** provider has a
usable key, the proxy still boots with an empty catalog — the config UI at
`http://127.0.0.1:8788/config` stays reachable so you can paste keys there (Save
hot-reloads, no restart).

Provider credentials in `config.local.jsonc` support bash-like defaults:
`"${ZAI_API_KEY:-}"` resolves to the env var when set (non-empty) and to the
empty default otherwise — an empty credential means "skipped until the key is
set", not a config error. A bare `"${VAR}"` reference resolves to an EMPTY
value when the env var is unset/empty **and records a load warning** (the
provider/region degrades to inactive; boot never crashes on missing info —
warnings are surfaced in `/status.json`, `/api/config/status`, and `doctor`).
Use `${VAR:-default}` when you want an explicit default. Note that env changes
need a restart (or a config-UI reload); also, a config-UI save while a
credential is empty writes `""` in place of the `"${VAR:-}"` reference, so
after such a save set keys via the UI (or re-add the reference).

### Registry page and listeners

The proxy runs two listeners (three sockets in dual-listener mode):

- **Inference** (`PORT`, default 8787): `POST /v1/messages`,
  `POST /v1/messages/count_tokens`, `GET /v1/models`, `GET /v1/tiers`
  (inference-key gated), and public `HEAD|GET /api/hello`. Claude Code points
  its `ANTHROPIC_BASE_URL` here (`https://` when `server.tls` is configured
  without `tlsPort`). With `server.tlsPort` (e.g. 8789) set alongside
  `server.tls`, the SAME inference surface is served over HTTPS on `tlsPort`
  and over plain HTTP on `PORT` — the production declaration uses 8787 plain
  HTTP for the home client whose `~/.claude/settings.json` stays
  `http://192.168.1.90:8787`, and 8789 HTTPS for swarm clients
  (`https://192.168.1.90:8789` + CA trust).
- **Admin** (`ADMIN_PORT`, default 8788; optional `admin` block in config):
  the management surface — Web UI, `/status.json`, `/api/config*`,
  `/api/providers/status`, `/api/logs/*`, `/api/chat`, `/metrics` — gated by
  its own admin key (`config.admin.keys`, never the inference key). Without
  TLS it binds loopback only; a non-loopback admin bind requires TLS
  (`admin.tls` or inherited `server.tls`). Without an `admin` block the admin
  listener does not start and management routes 404 everywhere. The shipped
  example enables the loopback admin UI.

Once running, open the admin UI at **`http://127.0.0.1:8788/`** (or
`https://…:8788/` with TLS) for a live registry view of every discovered
provider, region, backend, and model; it asks for the admin key and fetches the
machine-readable `/status.json` with it. Prometheus metrics are at `/metrics`
(admin-key gated; `key_label`/`tier` labels + `ccpp_ttfb_ms_*`), and per-day
token analytics at `/api/logs/analytics?days=7`; the always-on (capture-independent)
request metadata — requested/effective effort, token usage, TTFB per request —
is at admin `GET /api/logs/metadata`. Successful `/v1/messages` responses carry
`x-ccpp-served-model: <served canonical id>` (the Analytics tab on the
`/logs` page renders the same aggregates). Dedicated endpoints
`GET /v1/models` and `GET /v1/tiers` on the inference listener return the
inference-key-gated catalog and tier routing view (for drift checks).

---

## Configure Claude Code

Run **`bun run cli config-claude`** (or `bun run cli setup`): it writes the full
proxy env block — including the pinned alias models Claude Code resolves
(`ANTHROPIC_DEFAULT_{SONNET,HAIKU,OPUS,FABLE}_MODEL`), `ANTHROPIC_DEFAULT_MODEL`,
`CLAUDE_CODE_SUBAGENT_MODEL`, and any optional alias display metadata — into
`~/.claude/settings.json`. The authoritative variable list lives in
[`.env.example`](.env.example); the alias-to-virtual-tier mapping is described
in [`docs/VIRTUAL_MODELS.md`](docs/VIRTUAL_MODELS.md).

Minimal manual equivalent (e.g. when configuring another client):

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_AUTH_TOKEN": "<inference key from PROXY_INBOUND_KEY_FILE>",
    "ANTHROPIC_API_KEY": "",
    "ANTHROPIC_MODEL": "<canonical model id>"
  }
}
```

`<canonical model id>` is any discovered id from any provider (see
[Canonical model IDs](#canonical-model-ids)); `bun run cli status` and the
admin registry UI (`http://127.0.0.1:8788/`) list what's available. For CLI-managed setups, add the alias pins
from `.env.example` so Claude Code's model aliases (and its auto-mode classifier)
resolve to canonical ids instead of Anthropic's default names.

### Two mandatory gotchas

1. **`ANTHROPIC_API_KEY` must be empty (`""`).** If it holds any non-empty value,
   Claude Code prefers it over `ANTHROPIC_AUTH_TOKEN` and **bypasses the proxy**.
2. **`ANTHROPIC_BASE_URL` must not end in `/v1`.** Claude Code appends
   `/v1/messages` itself; a `/v1` suffix produces `/v1/v1/messages` → 404.

---

## Canonical model IDs

Models are addressed with a provider-agnostic canonical ID:

```
<provider>.<backend>.<profilePrefix>.<nativeModelId>
```

| Segment | Values | Meaning |
|---|---|---|
| `provider` | `bedrock`, or an external provider key (e.g. `deepseek`, `gemini`) | which provider serves the model (drives credential + outbound driver) |
| `backend` | `converse`, `mantle`, `anthropic`, `openai` | which wire format / translation path is used |
| `profilePrefix` | `global`, `us`, `eu` | region + inference-profile family (`global` for single-endpoint externals) |
| `nativeModelId` | provider's real model id | may contain dots/colons |

Examples:

```
bedrock.mantle.eu.anthropic.claude-sonnet-5      # Claude on Bedrock, native Anthropic passthrough
bedrock.converse.global.anthropic.claude-sonnet-5 # same Claude model, via Bedrock Converse
bedrock.mantle.us.qwen.qwen3-coder-30b-a3b-v1:0  # non-Claude on Bedrock, OpenAI-format translation
bedrock.converse.eu.amazon.nova-lite-v1:0        # Bedrock Nova, via Converse
deepseek.anthropic.global.deepseek-chat          # external provider, native Anthropic passthrough
gemini.openai.global.gemini-2.5-pro              # external provider, OpenAI-format translation
```

You pick a model id; the proxy reads its `provider` + `backend` and routes it —
you never choose a translation path by hand. In practice:

- **Claude models** are served over the **native Anthropic route** with almost
  no translation — whether that's Bedrock's Mantle backend
  (`bedrock.mantle.<region>.anthropic.*`) or an external Anthropic-compatible
  provider (`<provider>.anthropic.global.*`). The same Claude model can also be
  addressed via Bedrock **Converse** (`bedrock.converse.*.anthropic.*`) if you
  prefer that backend.
- **Non-Claude models** are translated to the format their backend expects —
  Bedrock **Converse** (`/model/{id}/converse`) or the **OpenAI Chat
  Completions** format used by Bedrock Mantle and external OpenAI-compatible
  providers (`/v1/chat/completions`).
- `global.*` resolves to the configured **primary region**; `us`/`eu` select that
  region's endpoint host and inference-profile family. External providers are
  single-endpoint, so they use `global`.

Model availability is **discovered at runtime** per region — no model list is
hardcoded. New models appear automatically once the upstream lists them.

---

## Configuration (`config.local.jsonc`)

See [`config.example.jsonc`](config.example.jsonc). Key fields:

- `regions` — region families → AWS regions (default `us` → `us-east-1`,
  `eu` → `eu-west-1`, chosen by measured model coverage).
- `primaryRegion` — where `global.*` resolves; the region with the latest models.
- `profilePreference` — `global` | `regional` | `auto`.
- `providers.bedrock.credential` — `${BEDROCK_API_KEY}` (interpolated from env).
- `providers.bedrock.hosts` — templated with `{region}`; never hardcoded per-region.
- `providers.<external>` — optional non-Bedrock providers, each with a `type`
  (`anthropic` | `openai`), `auth` style, `baseUrl` (or `hostTemplate`),
  `countTokens`, a `modelsUrl` discovery endpoint, optional `reasoning`
  (`{wire: "none" | "anthropic_reasoning_effort" | "openai_reasoning_effort" |
  "output_config", defaultEffort?}`), and `contextWindows` (`[{pattern,
  tokens}]`). `cloneOf: "<base>"` creates a provider clone inheriting transport/
  credentials/contextWindows (overriding only `reasoning`). The shipped example
  includes deepseek (+ clone examples), z.ai on the native Anthropic wire
  (`reasoning: {wire: "none"}`; the `zaiWire` OpenAI-wire mode is a commented
  opt-in alternative for `type: "openai"`), alibaba, eurouter, gemini,
  mistral, and a commented moonshot block; each is inert until its env key is
  set. The Meta/Ember lane is blocked via `blockedModels`.
- `blockedModels` — top-level canonical-id glob blocklist (`meta.*`,
  `*muse-ember*` in the shipped example/declaration); blocked ids never route
  and are filtered from discovery, `/v1/models` and `/v1/tiers`.
- `inboundAuth.keys` — legacy strings or objects `{label, key|keyFile,
  contextWindowTokens?, maxOutputTokens?, defaultEffort?}` (caller identity +
  per-key limits/effort; production declaration carries owner + 13 role keys).
- `server.tls` / `server.tlsPort` / `admin` — native TLS (`certFile`/`keyFile`
  owner-only key), optional dual HTTP/HTTPS inference listeners (`tlsPort`,
  e.g. 8789 HTTPS while `port` 8787 serves plain HTTP), and the split admin
  listener (port 8788, own key pool; inherits `server.tls` = HTTPS).
- `virtualModels` / `experiments` / `stickySessions` — tier aliases (the four
  R1 tiers plus DeepSeek effort-clone tiers `ds-max`/`ds-high`/`ds-low`), A/B
  arms (HMAC-keyed; set `CCPP_EXPERIMENT_ARM_SALT` for a shared multi-instance
  salt), and session affinity. See [`docs/VIRTUAL_MODELS.md`](docs/VIRTUAL_MODELS.md).
- `logging` — off by default in the shipped example; when enabled, records the
  always-on request-metadata row (`GET /api/logs/metadata`) while the capture
  modules (`systemPrompts`, `chatTurns`, `upstreamErrors`) are explicit opt-ins,
  all off by default. Log directories are created 0700 and files 0600.

Secrets are interpolated via `${ENV_VAR}` at load time and restored to `${ENV}`
form when saved via the Config UI — never committed as resolved values. The
preferred production form is file refs: `${NAME_FILE}` in a credential position
(env var holds an owner-only 0400/0600 file path, read at call time) and
`keyFile`/`credentialFile` path fields. The secret-free production declaration
is checked in at [`deploy/config.jsonc`](deploy/config.jsonc) (all provider
credentials `*_FILE`, inbound/admin key files and TLS paths `*_PATH`, no
secrets); `.env.example` documents every variable it references. Production
rollout to `.90` is performed manually by the Owner (H4).

---

## Local development (without Docker)

```bash
bun install
bun run typecheck       # strict TypeScript (src + tests + scripts), zero errors
bun run lint            # biome on src + scripts, zero warnings
bun run test:unit       # hermetic test suite (no network)
bun run test:coverage   # hermetic suite + 100% line/function coverage gate (merge gate)
bun run dev             # watch-mode server
```

Definition of done for any change: `bun run format && bun run typecheck &&
bun run lint && bun run test:coverage` — all zero errors/warnings. `format`
rewrites `src/`, `tests/`, and `scripts/`; `scripts/` is typechecked and linted
too.

### Testing: two lanes

Tests run in two complementary lanes:

- **Hermetic lane** — `bun run test:unit` (also plain `bun test`). The merge
  gate. It mocks **only** the outbound `fetch` boundary and replays **real
  upstream responses** captured once from live endpoints (`tests/fixtures/`), so
  the full translation/streaming/routing code runs against authentic data with
  no network and no provider cost.
- **Live lane** — `bun run test:live` (`RUN_LIVE=1 bun test`). Hits real AWS
  Bedrock + external-provider endpoints; the ultimate source of truth. Requires
  credentials in the environment:

  ```bash
  export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_SESSION_TOKEN=...
  bun run test:live
  ```

  Short-lived Bedrock tokens are region-scoped; the discovery client mints one
  per region. A production long-term key is region-agnostic. With `RUN_LIVE=1`
  but AWS credentials missing, Bedrock live suites FAIL loudly instead of
  silently skipping; `RUN_LIVE` unset keeps the hermetic skip behavior. Provider
  live suites still skip individually when their own API key is unset.

Re-capture the hermetic fixtures when an upstream contract changes:
`bun run test:capture` (needs live credentials).

---

## Architecture

Claude Code sends Anthropic Messages to the proxy; the proxy authenticates the
request, resolves the canonical model id to a provider + backend, translates (or
passes through) to that upstream, and streams the reply back as Anthropic SSE.
Bedrock and external providers are handled the same way — the only difference is
which credential and wire format each target needs.

```mermaid
graph LR
    CC["Claude Code<br/>(Anthropic Messages)"]
    P["PROXY<br/>1. authenticate inbound<br/>2. parse canonical model id<br/>3. route: provider/backend<br/>4. translate or passthrough<br/>5. stream Anthropic SSE back"]
    BR["bedrock-runtime<br/>(Converse + /anthropic)"]
    BM["bedrock-mantle<br/>(OpenAI + /anthropic)"]
    EXT["External providers"]
    CC -->|Authorization: Bearer proxy key| P
    P -->|real Bedrock API key| BR
    P -->|real Bedrock API key| BM
    P -->|provider API key| EXT
```

Full contracts, translation tables, streaming grammar, and per-provider verified
facts are in [`AGENTS.md`](AGENTS.md). A navigable code summary is in
[`docs/`](docs/index.md).

---

## Contributing

Contributions are welcome. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for
development setup, coding standards, testing, and the contribution workflow;
[`AGENTS.md`](AGENTS.md) has agent-oriented and per-provider guidance.

---

## License

[MIT](LICENSE) © 2026 Felix Willig. Free to use, modify, and distribute;
attribution (keeping the copyright notice) is required.
