# Dependencies

External dependencies, upstream services, and the toolchain.

---

## Runtime dependencies

| Package | Version | Used by | Purpose |
|---|---|---|---|
| `aws4fetch` | 1.0.20 | `src/auth/bedrock-token.ts` | SigV4-presign a `CallWithBearerToken` request to mint short-lived **dev** Bedrock tokens. The **only** production runtime dependency. |

Everything else (HTTP server, streaming, crypto hashing, file I/O, testing)
relies on the **Bun** runtime and Node-compatible built-ins:

| API | Used by | Purpose |
|---|---|---|
| `Bun.serve` | `server.ts` | HTTP server. |
| `Bun.env` | `server.ts`, `config.ts`, `token-provider.ts` | Environment access. |
| `bun:test` | `tests/*` | Test runner. |
| `node:crypto` (`createHash`, `createHmac`, `randomBytes`) | `logging/prompt-surface.ts`, `session-affinity.ts` | sha256 prompt-surface hashing; keyed-HMAC experiment-arm buckets + per-process salt. |
| `node:fs/promises`, `node:path` | `logging/log-store.ts`, `writer.ts`, `index-db.ts` | Log persistence, atomic writes. |
| `bun:sqlite` | `logging/index-db.ts` | Turn index + prompt-version tables + analytics SQL. |
| `Worker` threads | `logging/writer.ts` / `writer-worker.ts` | Off-main-thread body compression + index commits (inline fallback). |
| `crypto.randomUUID` | `server.ts` | Anonymous session ids. |
| Web streams (`ReadableStream`, `TextEncoder/Decoder`) | `stream/*`, `logging/capture.ts` | SSE emission, eventstream decode, tee. |

The ZIP export (`http/zip.ts`) is a **dependency-free** implementation (custom
CRC32 + DOS datetime) — no archiver library.

---

## Development dependencies

| Package | Version | Purpose |
|---|---|---|
| `@biomejs/biome` | 2.5.14 | Lint + format (`src`, `tests`, `scripts`). |
| `typescript` | 7.0.2 | `tsc --noEmit` type checking (`src`, `tests`, `scripts`). |
| `@types/bun` | 1.4.2 | Bun type definitions. |

### Test infrastructure

The two test lanes (see [`workflows.md`](workflows.md#12-testing-lanes)) rely on
`bun:test` plus in-repo helpers and captured fixtures — no external test
libraries:

| Path | Role |
|---|---|
| `scripts/capture-fixtures.ts` | One-off, run manually with live creds (`bun run test:capture`). Drives the real handlers against live Bedrock while wrapping `globalThis.fetch` to record raw pre-translation upstream bodies into `tests/fixtures/` (Converse/Mantle/native Anthropic + reasoning). Deterministic model selection; `CAPTURE_META_ONLY=1` captures Meta fixtures (retained; production-blocked); `CAPTURE_ZAI_ERRORS_ONLY=1` captures minimal z.ai error bodies. |
| `scripts/coverage-gate.ts` | Merge-gate coverage script (`bun run test:coverage`): runs the hermetic suite with lcov, enforces 100% line/function coverage per `src/` file, and fails on stale allowlist masks. |
| `tests/helpers/fetch-mock.ts` | Hermetic-lane `globalThis.fetch` mock that replays `tests/fixtures/*` (`.json`/`.sse`/`.b64`) and records outgoing requests for assertions. Stubs **only** the network edge. |
| `tests/helpers/live.ts` | Live-lane gating: `describeLive` (skips when `RUN_LIVE` unset; FAILS loudly if `RUN_LIVE=1` lacks AWS creds), `awsCreds()`, `providerKeyPresent()`, `providerLiveEnabled()` (per-provider key gate; skips individually if that key is absent). |
| `tests/fixtures/*` | Real upstream responses captured once from live endpoints; replayed by the hermetic lane. Includes Meta passthrough/error fixtures (retained captures; production Meta blocked), reasoning fixtures, and z.ai error bodies. Model output/error bodies only (no secrets), safe to commit. |

---

## Upstream service dependencies

```mermaid
graph TB
    PROXY["proxy"]
    subgraph AWS["AWS Bedrock"]
        CTRL["Control plane<br/>bedrock.{region}.amazonaws.com"]
        RT["bedrock-runtime.{region}.amazonaws.com<br/>(Converse)"]
        MT["bedrock-mantle.{region}.api.aws<br/>(OpenAI + native Anthropic)"]
    end
    subgraph EXT["External providers (optional, config-driven)"]
        DS["DeepSeek (anthropic, x-api-key)"]
        ZAI["z.ai / GLM (anthropic, bearer)"]
        GEM["Gemini (openai, bearer)"]
        ALI["Alibaba / Qwen (anthropic, x-api-key, host-templated EU)"]
        EUR["EUrouter (openai, bearer)"]
        META["Meta (BLOCKED in production<br/>via blockedModels)"]
        MIS["Mistral (openai, bearer)"]
        MOON["Moonshot / Kimi (anthropic, bearer)"]
    end
    PROXY --> CTRL & RT & MT
    PROXY -.optional.-> DS & ZAI & GEM & ALI & EUR & META & MIS & MOON
```

### Bedrock

- **Regions** chosen by measured coverage: `us-east-1` (richest) and
  `eu-west-1` (richest EU with both backends).
- **One bearer token** authenticates control-plane discovery *and* inference on
  both backends. Short-lived tokens are region-scoped; a long-term key is
  region-agnostic.

### External providers

Each is optional and enabled via `config.providers.external`. Model ids are
discovered at runtime from each provider's `modelsUrl` — **no model ids are
hardcoded** in source or config. Per-provider verified specifics are documented
in the root `AGENTS.md` ("Custom Instructions" → "Verified facts").

| Provider | `type` | Auth | Notes |
|---|---|---|---|
| DeepSeek | anthropic | x-api-key | `count_tokens` supported; `reasoning.wire: anthropic_reasoning_effort` (top-level `reasoning_effort`); effort clones via `cloneOf` (`ds-max`/`ds-high`/`ds-low`). |
| z.ai / GLM | anthropic | bearer | Single global endpoint. |
| Gemini | openai | bearer | Discovery strips `models/` id prefix. |
| Alibaba / Qwen | anthropic | x-api-key | Host-templated (EU Frankfurt); discovery uses bearer. |
| EUrouter | openai | bearer | EU data-residency router (not openrouter.ai). |
| Meta (Model API) | anthropic | x-api-key | **Blocked in production**: no `meta` provider in `deploy/config.jsonc`/example config and `blockedModels: ["meta.*", "*muse-ember*"]` refuses it at every surface. Row retained for reference when an operator self-configures it: `api.meta.ai` Anthropic-compatible passthrough; `count_tokens`; reasoning `output_config` wire (legacy `passthroughOutputConfig`/`mapThinkingDisabledToLow` map onto it); models are `muse-*`. |
| Mistral | openai | bearer | OpenAI-compatible. |
| Moonshot / Kimi | anthropic | bearer | No `count_tokens`; returns `thinking` blocks. |

> **Discovery always uses bearer**, even for `x-api-key` message providers,
> because the OpenAI `/models` convention is bearer (Alibaba's `/models` rejects
> `x-api-key`).

---

## Deployment dependencies

| Dependency | Used by |
|---|---|
| Docker + Docker Compose | `Dockerfile`, `docker-compose.yml`, `src/cli/` (`--docker` mode) |
| `oven/bun` (Alpine) base image | `Dockerfile` — `oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b` (multi-arch index digest) |
| Bun (host) | `bootstrap.sh`/`.ps1` install it if missing; `--local` mode runs the proxy as a bare Bun process |

The container publishes its port only on `${BIND_IP}` (LAN) + `127.0.0.1`,
never `0.0.0.0` (see [`architecture.md`](architecture.md#security-boundaries)).

---

## Dependency policy (from project rules)

- **No hardcoded model catalogs** — model/region specifics are discovered at
  runtime or read from config.
- **Mocks limited to the outbound `fetch` boundary; fixtures are real captured
  data** — the hermetic lane stubs only `globalThis.fetch` and replays authentic
  upstream responses captured from live endpoints (`tests/fixtures/`, via
  `scripts/capture-fixtures.ts`); all translation/routing/streaming code under
  test is the real implementation, never fabricated logic or hand-invented
  payloads. Provider-specific error bodies replayed through the fetch mock are
  captured fixtures (`zai-error-*.json`); documented provider wordings that
  cannot be triggered on demand are used only as marked classifier inputs. The
  live lane (`RUN_LIVE=1 bun test`) hits real endpoints with credentials from
  the environment and is the source of truth; `RUN_LIVE=1` without AWS creds
  fails loudly instead of skipping.
- **Never commit secrets** — `.env`, `config.local.jsonc`, and AWS credentials
  are git-ignored; referenced by env-var name only.
