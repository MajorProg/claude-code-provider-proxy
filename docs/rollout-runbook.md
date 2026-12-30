# Rollout runbook — Milestone 6 production declaration (Task 6.5 preparation)

> **Prepared by the ccpp agent 2026-12-30; executed manually by the Owner. The
> agent must not run any step on `.90` without a fresh explicit instruction.**
>
> (H4 directive 2026-12-29: no agent builds, copies, or changes anything on
> `.90`. This file is the complete, ordered, copy-pasteable runbook the Owner
> executes by hand. Secrets are referenced by env-var / file-path **name only**
> — never print a secret value in a terminal scrollback, note, or commit.)

All commands below run **on `.90`** unless marked `local:`. Work in
`/volume1/docker/ccpp` (compose dir). `<head-sha>` = the exact deployed commit
(fill in at rollout time — the DoD gate in step 0 runs against that exact head).

---

## 0. Preconditions / gates (all must be green before touching `.90`)

### 0.1 Code gate — green DoD on the exact head

`local:` from a clean checkout of `<head-sha>` on `feat/m6-declaration`:

```bash
git rev-parse --short HEAD          # must print <head-sha>
bun run format && bun run typecheck && bun run lint && bun run test:coverage
# expected: all exit 0, zero errors/warnings; coverage gate 100% lines/functions
```

Record the output tail in the deploy note. If any step is red, stop — do not roll out.

### 0.2 Swarm-side readiness checklist (every swarm host / role session)

- [ ] **Per-role inference key used by every role session** — each of the 13
  role sessions presents its own role key (files created in step 3; labels:
  `orchestrator`, `worker-1`, `worker-2`, `worker-3`, `security-review`,
  `code-review`, `reliability`, `ai-review`, `design`, `improver`,
  `compliance`, `performance`, `coordinator`). The local Owner session keeps
  using the **owner** inference key (same value as today, step 3.2) so existing
  local clients keep working.
- [ ] **CA trust + base URL on every swarm host**: CA cert distributed (step 4)
  and trusted (`NODE_EXTRA_CA_CERTS` or the OS trust store), and every role
  session's `ANTHROPIC_BASE_URL` = `https://192.168.1.90:8787`.
- [ ] **Drift check**: `GET /v1/tiers` with any inference key returns the tiers
  in config order (`sonnet-like`, `haiku-like`, `opus-like`, `fable-like`,
  `ds-max`, `ds-high`, `ds-low`) with `candidates`/`available`/`resolution`/
  `reasons`; no blocked id (`meta.*`, `*muse-ember*`) appears anywhere
  (structured check in step 7.2 — never grep).
- [ ] **502/504/429 handling understood by clients**: final transport timeout
  → `504 api_error`, unreachable → `502 api_error`; every tier pool cooled →
  `429 rate_limit_error` + `Retry-After` (real remaining window). Clients must
  surface these, not retry-loop the same key.
- [ ] **`/metrics` scrape** configured with the **admin key** on the admin
  listener (`https://192.168.1.90:8788/metrics`): labels are observed-traffic
  only (`provider`, `model`, `status`, `key_label`, `tier`).
- [ ] **Metadata read** available to the Owner: admin
  `GET /api/logs/metadata` (step 7.5) works with capture off — verify each
  role's `callerKeyLabel` appears there after its first post-rollout request.

---

## 1. Backup (before anything changes)

```bash
cd /volume1/docker/ccpp
TS=$(date +%Y%m%d-%H%M%S)
mkdir -p "backups/$TS"
chmod 700 "backups/$TS"   # the backup holds the OLD .env with inline secret values — owner-only
cp -p config.local.jsonc .env docker-compose.yml "backups/$TS/" 2>/dev/null
# also back up Dockerfile + logs index/cooldown state if present:
cp -p Dockerfile "backups/$TS/" 2>/dev/null
cp -p logs/cooldown-state.json "backups/$TS/" 2>/dev/null
ls -l "backups/$TS"          # verify the copies exist; never cat secret files
echo "BACKUP_DIR=/volume1/docker/ccpp/backups/$TS"
```

Tag the current (rollback) image **before** rebuilding:

```bash
docker images claude-code-provider-proxy --format '{{.Repository}}:{{.Tag}} {{.ID}}'
docker tag claude-code-provider-proxy:local claude-code-provider-proxy:rollback-pre-m6-$TS
docker images claude-code-provider-proxy
```

---

## 2. Sync the new declaration + compose/Dockerfile from the repo

`local:` (from the repo checkout at `<head-sha>`), copy the secret-free files
to `.90` (however you normally sync; the content is secret-free):

```
deploy/config.jsonc   -> /volume1/docker/ccpp/config.local.jsonc   (step 5, after backup)
docker-compose.yml    -> /volume1/docker/ccpp/docker-compose.yml
Dockerfile            -> /volume1/docker/ccpp/Dockerfile
.env.example          -> reference only (do not copy secrets from it)
```

On `.90`, verify the synced compose has **no** `CCPP_COMMIT`/`CCPP_VERSION` in
its `environment:` block (build args only — see step 5):

```bash
grep -n "CCPP_COMMIT" /volume1/docker/ccpp/docker-compose.yml
# expected: only the `build.args` entry (+ the explanatory comment), no environment: entry
```

---

## 3. Secret migration — value files under `secrets/` (never print values)

Target layout (host dir `/volume1/docker/ccpp/secrets`, mounted read-only at
`/app/secrets` in the container). Every file: **mode 0600, owner 1002:10**.
Create the dirs first:

```bash
cd /volume1/docker/ccpp
mkdir -p secrets/keys tls logs
chown 1002:10 secrets secrets/keys tls logs
chmod 700 secrets secrets/keys tls logs
```

### 3.1 Provider credential files — from the *current* `.env` values, on `.90`, unread

Read each value out of the existing `.env` **into the file** (the value never
prints). Current `.env` names in parentheses; adjust the left-hand name if the
live `.env` uses a variant:

```bash
cd /volume1/docker/ccpp
umask 077   # secret files are created 0600 from the first write (chmod in §3.4 is belt-and-braces)
# extract strips one pair of surrounding single/double quotes if the old .env quoted the value
extract() { sed -n "s/^$1=//p" .env | head -1 | tr -d '\r\n' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" > "$2"; }
extract BEDROCK_API_KEY          secrets/bedrock_api_key
extract DEEPSEEK_API_KEY         secrets/deepseek_api_key
extract ZAI_API_KEY              secrets/zai_api_key_primary
extract ZAI_API_KEY_SECONDARY    secrets/zai_api_key_secondary
extract EUROUTER_API_KEY         secrets/eurouter_api_key
extract GEMINI_API_KEY           secrets/gemini_api_key
extract MISTRAL_API_KEY          secrets/mistral_api_key
# optional future z.ai pool entries — only if those keys exist in .env:
# extract ZAI_API_KEY_TERTIARY   secrets/zai_api_key_tertiary
# extract ZAI_API_KEY_QUATERNARY secrets/zai_api_key_quaternary
# extract ZAI_API_KEY_QUINARY    secrets/zai_api_key_quinary
wc -c secrets/bedrock_api_key secrets/deepseek_api_key secrets/zai_api_key_primary \
      secrets/zai_api_key_secondary secrets/eurouter_api_key secrets/gemini_api_key \
      secrets/mistral_api_key        # byte counts > 0 expected (bedrock may be 0 = disabled)
```

### 3.2 Owner inference key — **same value as today** (existing clients keep working)

```bash
extract PROXY_INBOUND_KEY secrets/proxy_inbound_key
# if the current key already lives in a file (PROXY_INBOUND_KEY_FILE), copy that file instead:
# cp -p "$(sed -n 's/^PROXY_INBOUND_KEY_FILE=//p' .env | head -1)" secrets/proxy_inbound_key
wc -c secrets/proxy_inbound_key
```

### 3.3 Admin key + 13 role keys (fresh values, generated here)

```bash
gen() { printf 'ccpp_%s\n' "$(openssl rand -hex 32)" > "$1"; }
gen secrets/admin_key
gen secrets/keys/orchestrator
gen secrets/keys/worker-1
gen secrets/keys/worker-2
gen secrets/keys/worker-3
gen secrets/keys/security-review
gen secrets/keys/code-review
gen secrets/keys/reliability
gen secrets/keys/ai-review
gen secrets/keys/design
gen secrets/keys/improver
gen secrets/keys/compliance
gen secrets/keys/performance
gen secrets/keys/coordinator
```

### 3.4 Permissions + check (no values printed)

```bash
chown 1002:10 secrets/* secrets/keys/*
chmod 600 secrets/* secrets/keys/*
find secrets -type f -exec stat -c '%a %u:%g %s %n' {} + | sort   # expect 600 1002:10, size > 0
```

### 3.5 Rewrite `.env` — path variables only (no secret values anywhere)

Replace `/volume1/docker/ccpp/.env` with exactly these path/non-secret vars
(container-absolute defaults matching `docker-compose.yml`; relative
`secrets/…` host paths also work because compose defaults point at the same
mounted files — prefer the container-absolute form so `docker inspect` shows
only path names):

```bash
cat > .env <<'EOF'
# --- ccpp production .env (M6): PATHS ONLY, never secret values ---
BIND_IP=192.168.1.90
PORT=8787
ADMIN_PORT=8788
ADMIN_HOST=0.0.0.0
HOST_UID=1002
HOST_GID=10
PROXY_INBOUND_KEY_FILE=/app/secrets/proxy_inbound_key
PROXY_INBOUND_KEY_PATH=/app/secrets/proxy_inbound_key
ADMIN_KEY_FILE=/app/secrets/admin_key
CCPP_ADMIN_KEY_PATH=/app/secrets/admin_key
TLS_CERT_PATH=/app/tls/server.crt
TLS_KEY_PATH=/app/tls/server.key
CCPP_TLS_CA_PATH=/app/tls/ca.crt
CCPP_KEY_ORCHESTRATOR_PATH=/app/secrets/keys/orchestrator
CCPP_KEY_WORKER_1_PATH=/app/secrets/keys/worker-1
CCPP_KEY_WORKER_2_PATH=/app/secrets/keys/worker-2
CCPP_KEY_WORKER_3_PATH=/app/secrets/keys/worker-3
CCPP_KEY_SECURITY_REVIEW_PATH=/app/secrets/keys/security-review
CCPP_KEY_CODE_REVIEW_PATH=/app/secrets/keys/code-review
CCPP_KEY_RELIABILITY_PATH=/app/secrets/keys/reliability
CCPP_KEY_AI_REVIEW_PATH=/app/secrets/keys/ai-review
CCPP_KEY_DESIGN_PATH=/app/secrets/keys/design
CCPP_KEY_IMPROVER_PATH=/app/secrets/keys/improver
CCPP_KEY_COMPLIANCE_PATH=/app/secrets/keys/compliance
CCPP_KEY_PERFORMANCE_PATH=/app/secrets/keys/performance
CCPP_KEY_COORDINATOR_PATH=/app/secrets/keys/coordinator
BEDROCK_API_KEY_FILE=/app/secrets/bedrock_api_key
DEEPSEEK_API_KEY_FILE=/app/secrets/deepseek_api_key
ZAI_API_KEY_FILE=/app/secrets/zai_api_key_primary
ZAI_API_KEY_SECONDARY_FILE=/app/secrets/zai_api_key_secondary
ZAI_API_KEY_TERTIARY_FILE=
ZAI_API_KEY_QUATERNARY_FILE=
ZAI_API_KEY_QUINARY_FILE=
EUROUTER_API_KEY_FILE=/app/secrets/eurouter_api_key
GEMINI_API_KEY_FILE=/app/secrets/gemini_api_key
MISTRAL_API_KEY_FILE=/app/secrets/mistral_api_key
# Build identity is passed ONLY as compose build args (step 5) — never here.
EOF
chmod 600 .env
grep -c "=" .env   # sanity count only; do not cat the old .env or any secret file
```

Notes: `ADMIN_HOST=0.0.0.0` is **container-internal only** (so Docker publishing
reaches the admin listener); host-side exposure stays `BIND_IP` + loopback.
`CCPP_TLS_CA_PATH` is the deploy-tooling/host-side twin name for the CA bundle
path (the CLI reads `CCPP_TLS_CA_FILE`); it is not a secret and compose does not
need it. If a provider key above is intentionally unused, leave its file empty
(provider degrades inactive with a warning — never a boot crash) or remove the
provider from the declaration copy in step 5.

---

## 4. TLS — private CA + server cert (SAN `IP:192.168.1.90`)

On `.90` (key material never leaves the box except the public CA cert):

```bash
cd /volume1/docker/ccpp
# CA (keep ca.key on .90 only; distribute ca.crt to swarm hosts/clients)
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout tls/ca.key -out tls/ca.crt -days 3650 \
  -subj "/CN=ccpp-ca-192.168.1.90"
# Server key + CSR
openssl req -newkey rsa:2048 -nodes \
  -keyout tls/server.key -out tls/server.csr \
  -subj "/CN=192.168.1.90"
printf 'subjectAltName=IP:192.168.1.90\n' > tls/san.cnf
# Server cert signed by the CA, SAN IP:192.168.1.90
openssl x509 -req -in tls/server.csr -CA tls/ca.crt -CAkey tls/ca.key \
  -CAcreateserial -out tls/server.crt -days 825 -sha256 -extfile tls/san.cnf
chmod 600 tls/server.key tls/ca.key
chmod 644 tls/server.crt tls/ca.crt
chown 1002:10 tls/server.key tls/server.crt tls/ca.crt
openssl x509 -in tls/server.crt -noout -ext subjectAltName   # expect IP Address:192.168.1.90
rm -f tls/server.csr tls/san.cnf tls/ca.srl
```

- Distribute **only `tls/ca.crt`** (public) to every swarm host / client trust
  store (step 8). Never distribute `ca.key` or `server.key`.
- **Renewal**: re-run the server-cert block before expiry (825 days), replace
  `tls/server.crt`/`server.key`, then recreate the container (step 5 —
  `docker compose up -d`; TLS material is read at boot). Re-distribute the CA
  cert only if the CA itself is reissued. Check expiry any time with
  `openssl x509 -in tls/server.crt -noout -dates`.

---

## 5. Deploy

Copy the declaration into place (the step-1 backup already preserves the old
config), then build + start:

```bash
cd /volume1/docker/ccpp
cp -p deploy/config.jsonc config.local.jsonc   # if the repo checkout is present here;
# otherwise: the file synced in step 2 -> ./config.local.jsonc (overwrite AFTER backup)
export CCPP_VERSION=$(jq -r .version package.json)          # from the synced checkout
export CCPP_COMMIT=$(git rev-parse --short HEAD)            # = <head-sha>
docker compose build        # build args CCPP_VERSION/CCPP_COMMIT are baked into image ENV
docker compose up -d --build
docker compose ps           # wait until the container reports (healthy)
```

Wait healthy (HTTPS `HEAD /api/hello` → 204; `--cacert` once the CA is trusted,
`-k` only for this first loopback probe):

```bash
curl -skI https://127.0.0.1:8787/api/hello | head -1     # expect: HTTP/… 204
curl -sk https://127.0.0.1:8787/api/hello                # expect: {"status":"ok","version":…,"commit":"<head-sha>"}
```

Then run doctor **inside the container** — never on the NAS host: the host may
have no Bun, and the rewritten `.env` holds container-absolute
`/app/secrets|tls/...` paths that only exist inside the image. (The CLI ships
in the image at `src/cli/` — `bun run cli` = `bun run src/cli/index.ts`;
doctor's `checkDocker` is warn-only, `--config` mode skips the admin probe,
and file-mode checks run as the container runtime UID):

```bash
docker compose exec proxy bun run cli doctor --config /app/config.local.jsonc
echo "doctor exit: $?"   # expect 0 (warnings allowed; any ERROR line exits 1)
```

---

## 6. Local client (`~/.claude/settings.json` on the Owner's machine)

`local:` back up first, then point Claude Code at the HTTPS inference listener
with the CA trusted; keep the existing token (the owner inference key value did
not change in step 3.2):

```bash
SETTINGS_BAK=~/.claude/settings.json.bak-$(date +%Y%m%d-%H%M%S)
cp -p ~/.claude/settings.json "$SETTINGS_BAK"
echo "settings backup: $SETTINGS_BAK"   # note this path — rollback (§9) restores it
# edit ~/.claude/settings.json env block:
#   "ANTHROPIC_BASE_URL": "https://192.168.1.90:8787",
#   "ANTHROPIC_AUTH_TOKEN": "<unchanged owner inference key>",
#   "ANTHROPIC_API_KEY": "",
#   plus env: "NODE_EXTRA_CA_CERTS": "<path to the distributed ca.crt on this machine>"
```

(Or `bun run cli config-claude --base-url https://192.168.1.90:8787` from a repo
checkout, then add `NODE_EXTRA_CA_CERTS` by hand.)

---

## 7. Verification checklist (exact commands + expected results)

Set shell vars **without echoing values** (read from the secret files):

```bash
export OWNER_KEY=$(cat /volume1/docker/ccpp/secrets/proxy_inbound_key)
export ADMIN_KEY=$(cat /volume1/docker/ccpp/secrets/admin_key)
export BASE=https://192.168.1.90:8787 ADMIN=https://192.168.1.90:8788
# trust the CA for 192.168.1.90 (or append --cacert tls/ca.crt to each curl below)
```

### 7.1 Health, version/commit over HTTPS

```bash
curl -s $BASE/api/hello | jq .          # expect status ok, version = package.json, commit = <head-sha>
curl -sI $BASE/api/hello | head -1      # expect 204
```

### 7.2 `/v1/models` + `/v1/tiers` with the owner inference key (structured, not grep)

```bash
curl -s -H "Authorization: Bearer $OWNER_KEY" $BASE/v1/tiers | jq -e '
  (.tiers | map(.name)) as $names
  | ($names | index("ds-max") and index("ds-high") and index("ds-low")
     and index("sonnet-like") and index("haiku-like") and index("opus-like") and index("fable-like"))'
curl -s -H "Authorization: Bearer $OWNER_KEY" $BASE/v1/tiers | jq '
  [.tiers[].candidates[] | select(test("meta|muse-ember"))] | length'   # expect 0
curl -s -H "Authorization: Bearer $OWNER_KEY" $BASE/v1/models | jq '
  [.data[].id | select(test("meta|muse-ember"))] | length'              # expect 0
curl -s -H "Authorization: Bearer $OWNER_KEY" $BASE/v1/tiers | jq -r '
  .tiers[] | "\(.name): \(.candidates | join(", "))"'                    # expect ds-* candidates = matching clone ids
```

### 7.3 Auth separation (unauthenticated / cross-pool rejections)

```bash
curl -s -o /dev/null -w '%{http_code}\n' $BASE/status.json
# expect 404 (inference surface has no /status.json)
curl -s -o /dev/null -w '%{http_code}\n' $ADMIN/status.json
# expect 401 (admin without key)
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $OWNER_KEY" $ADMIN/status.json
# expect 401 (inference key cannot call admin APIs)
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'content-type: application/json' -d '{"model":"virtual.anthropic.global.sonnet-like","max_tokens":4,"messages":[{"role":"user","content":"x"}]}' \
  $BASE/v1/messages
# expect 401 (admin key cannot call /v1/messages)
```

### 7.4 Container env shows only path names

```bash
docker inspect claude-code-provider-proxy --format '{{range .Config.Env}}{{println .}}{{end}}' \
  | grep -vE '^(PATH|HOSTNAME|NODE_ENV|BUN_VERSION)=' | sort
# expect: only *_FILE/*_PATH path refs + HOST/PORT/ADMIN_HOST/ADMIN_PORT/
# CONFIG_PATH + baked CCPP_VERSION/CCPP_COMMIT (non-empty commit = <head-sha>).
# NO *_API_KEY values, NO PROXY_INBOUND_KEY/ADMIN_KEY values, NO AWS_*.
```

### 7.5 413 limits — over the DeepSeek 600000 window and over a role-key band

Two enforcement layers can fire, and the probes are sized for both:

- **Byte estimate** (`ceil(bytes/2) × 1.1`, pre-routing): a per-key
  `contextWindowTokens` breach is rejected 413 `request_too_large` naming the
  key label + limit **before any upstream call** — deterministic, no billing.
- **R12 exact count** (DeepSeek `countTokens`): at ≥90% of a limit/window the
  proxy calls `count_tokens` once; exact > key limit → 413 naming the label,
  exact > candidate window → candidate skipped (all skipped → 413). Repeated
  `"xxxx…"` filler tokenizes far below its byte estimate and can slip under
  the exact count and be forwarded as a real (billed) generation — so the
  filler is natural English sized to exceed the band in **real** tokens, and
  probe A first previews the exact count via `count_tokens` (no generation).

Assumes `python3` on `.90` for JSON assembly (fallback: build the same bodies
with `jq -Rs` from the filler files). ~103 chars / ~24 tokens per sentence
line (~4.3 chars/token): 30000 lines ≈ 3.1 MB ≈ 720k real tokens (> 600000
window); 10000 lines ≈ 1.0 MB ≈ 240k real tokens (> 200000 compliance band).

```bash
SENT='The quick brown fox jumps over the lazy dog while the morning sun rises over the quiet river valley.'
yes "$SENT" | head -n 30000 > /tmp/ccpp-filler-big.txt     # 600k-window probe body
yes "$SENT" | head -n 10000 > /tmp/ccpp-filler-role.txt    # 200k-band probe body
python3 - <<'PYEOF'
import json
for src, dst in [("/tmp/ccpp-filler-big.txt", "/tmp/ccpp-big.json"),
                 ("/tmp/ccpp-filler-role.txt", "/tmp/ccpp-role.json")]:
    body = {"model": "deepseek.anthropic.global.deepseek-flash", "max_tokens": 8,
            "messages": [{"role": "user", "content": open(src).read()}]}
    open(dst, "w").write(json.dumps(body))
PYEOF
```

Probe A — exact count first (no generation), then the message probe:

```bash
curl -s -H "Authorization: Bearer $OWNER_KEY" -H 'content-type: application/json' \
  --data @/tmp/ccpp-big.json $BASE/v1/messages/count_tokens | jq .
# expect: input_tokens > 600000 (if not, the filler under-tokenized — enlarge
# it and re-count; do NOT send the message probe until the count exceeds)

CODE=$(curl -s -o /tmp/ccpp-resp.json -w '%{http_code}' -H "Authorization: Bearer $OWNER_KEY" \
  -H 'content-type: application/json' --data @/tmp/ccpp-big.json $BASE/v1/messages)
jq . /tmp/ccpp-resp.json; echo "HTTP $CODE"
# expect: HTTP 413 + request_too_large body (exact count exceeds the 600000 window)
```

Probe B — role-key band (byte-estimate layer, fires before routing):

```bash
ROLE_KEY=$(cat /volume1/docker/ccpp/secrets/keys/compliance)   # band 200000
CODE=$(curl -s -o /tmp/ccpp-resp.json -w '%{http_code}' -H "Authorization: Bearer $ROLE_KEY" \
  -H 'content-type: application/json' --data @/tmp/ccpp-role.json $BASE/v1/messages)
jq . /tmp/ccpp-resp.json; echo "HTTP $CODE"
# expect: HTTP 413 request_too_large, message naming key "compliance" and
# limit 200000, e.g. `Request exceeds contextWindowTokens of key "compliance"
# (estimated NNN tokens, limit 200000)`
```

**Interpreting a 200:** if probe A answers 200 instead of 413, the exact count
came in **under** the band — that is the guard working as designed (estimate
over-triggered, exact count cleared it), **not** a guard failure. Confirm via
the metadata row (`exactInputTokens`, §7.6), enlarge the filler, and re-probe
until the count exceeds 600000; only then is the 413 proven. Never accept a
200 on the oversized body as a pass.

### 7.6 Metadata rows (capture off) incl. requested/effective effort per DeepSeek level

Make one tiny request per effort tier (clone defaults) + one direct call with
an explicit effort, then read metadata:

```bash
for T in ds-max ds-high ds-low; do
  curl -s -o /dev/null -H "Authorization: Bearer $OWNER_KEY" -H 'content-type: application/json' \
    -d "{\"model\":\"virtual.anthropic.global.$T\",\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}" \
    $BASE/v1/messages
done
curl -s -o /dev/null -H "Authorization: Bearer $OWNER_KEY" -H 'content-type: application/json' \
  -d '{"model":"deepseek.anthropic.global.deepseek-flash","max_tokens":8,"ccpp_reasoning_effort":"high","messages":[{"role":"user","content":"hi"}]}' \
  $BASE/v1/messages
curl -s -H "Authorization: Bearer $ADMIN_KEY" "$ADMIN/api/logs/metadata?days=1&limit=20" | jq '
  .rows[] | select(.modelRequested | test("deepseek|ds-")) |
  {callerKeyLabel, modelRequested, requestedEffort, effectiveEffort, tier, status, ttfbMs}'
# expect: ds-max rows effectiveEffort "max", ds-high "high", ds-low "low";
# direct row requestedEffort "high" effectiveEffort "high"; capture modules are
# all off yet rows exist (always-on request_metadata).
```

### 7.7 JSON logs, `/metrics` labels + TTFB, served-model header

```bash
docker compose logs --since 2m claude-code-provider-proxy | tail -5
# expect: one JSON object per line, fields include keyLabel; NO prompt/body text
curl -s -H "Authorization: Bearer $ADMIN_KEY" $ADMIN/metrics \
  | grep -E '^ccpp_(requests_total|ttfb_ms)' | head -8
# expect: ccpp_requests_total{...key_label="owner",tier="ds-max"...} style labels
#         and ccpp_ttfb_ms_sum / ccpp_ttfb_ms_count lines present
curl -si -H "Authorization: Bearer $OWNER_KEY" -H 'content-type: application/json' \
  -d '{"model":"virtual.anthropic.global.ds-low","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}' \
  $BASE/v1/messages | grep -i '^x-ccpp-served-model:'
# expect: x-ccpp-served-model: deepseek-low.anthropic.global.deepseek-flash (or the serving candidate)
```

### 7.8 Existing sessions 200; thinking variants; honest WebSearch/WebFetch check

```bash
for T in sonnet-like haiku-like opus-like fable-like; do
  curl -s -o /dev/null -w "$T %{http_code}\n" -H "Authorization: Bearer $OWNER_KEY" \
    -H 'content-type: application/json' \
    -d "{\"model\":\"virtual.anthropic.global.$T\",\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}" \
    $BASE/v1/messages
done     # expect 200 for each tier (existing sessions keep working)
# thinking disabled/enabled/adaptive variants against a direct DeepSeek id:
for THINK in '"thinking":{"type":"disabled"}' '"thinking":{"type":"enabled","budget_tokens":1024}' '"thinking":{"type":"adaptive"}'; do
  curl -s -o /dev/null -w "$THINK %{http_code}\n" -H "Authorization: Bearer $OWNER_KEY" \
    -H 'content-type: application/json' \
    -d "{\"model\":\"deepseek.anthropic.global.deepseek-flash\",\"max_tokens\":16,$THINK,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}" \
    $BASE/v1/messages
done     # record actual codes in the deploy note (200 expected; wire none-400 only where documented)
# Server web_search tool: there is NO Meta provider after this rollout
# (blockedModels) — record the ACTUAL behavior, do NOT re-enable Meta:
curl -s -H "Authorization: Bearer $OWNER_KEY" -H 'content-type: application/json' \
  -d '{"model":"deepseek.anthropic.global.deepseek-flash","max_tokens":64,"tools":[{"type":"web_search_20250305","name":"web_search"}],"messages":[{"role":"user","content":"search the web for today"}]}' \
  $BASE/v1/messages | head -c 400; echo
# expect (honest result): no server_tool_use from Meta; the upstream/provider
# response (likely an error or plain text) is recorded verbatim in the deploy
# note. Client-side WebFetch (a custom tool executed by Claude Code) is unaffected.
```

### 7.9 Log modes + doctor exit 0 (in-container)

```bash
stat -c '%a %n' /volume1/docker/ccpp/logs          # expect 700
find /volume1/docker/ccpp/logs -type f ! -perm 600 | head   # expect no output
# doctor runs INSIDE the container (host has no Bun; .env paths are
# container-absolute /app/... and only resolve there):
docker compose exec proxy bun run cli doctor --config /app/config.local.jsonc
echo "doctor exit: $?"   # expect 0 (warnings allowed; any ERROR line exits 1)
```

If every check passes, record the verification results (no secret values) in
`docs/deploy-notes.md` M6 entry and tell the swarm hosts to proceed (step 8).

---

## 8. Swarm-side handoff checklist

- [ ] Distribute **`tls/ca.crt` only** (public) to every swarm host; trust it
  (OS store or `NODE_EXTRA_CA_CERTS` pointing at it) and set every role
  session's `ANTHROPIC_BASE_URL=https://192.168.1.90:8787`.
- [ ] Hand each role its key **by file path name** (values never travel through
  notes/tickets): `/volume1/docker/ccpp/secrets/keys/<role>` (0600, 1002:10) —
  orchestrator, worker-1..3, security-review, code-review, reliability,
  ai-review, design, improver, compliance, performance, coordinator. The
  Owner/local session keeps the unchanged owner key
  (`secrets/proxy_inbound_key`).
- [ ] After each role's first post-rollout request, verify its label appears:
  `GET /api/logs/metadata?days=1&key=<role>` (admin key) returns rows with
  `callerKeyLabel` = that role.
- [ ] Drift-check schedule: run the step-7.2 structured `/v1/tiers` +
  `/v1/models` no-blocked-ids check after every config change and on a weekly
  cadence; a tier reporting `available:false` with reasons is the signal to
  act, not a silent surprise.
- [ ] Scrape admin `/metrics` (admin key, port 8788) and alert on
  `ccpp_requests_total{status=~"5.."}` growth / `ccpp_ttfb_ms` drift.

---

## 9. Rollback

**First restore the local client** (`local:`, the machine whose
`~/.claude/settings.json` step 6 rewrote to HTTPS). If it is left pointing at
`https://192.168.1.90:8787` with `NODE_EXTRA_CA_CERTS`, Claude Code will keep
trying HTTPS against the restored old (HTTP) container:

```bash
SETTINGS_BAK=$(ls -t ~/.claude/settings.json.bak-* | head -1)   # the §6 backup
cp -p "$SETTINGS_BAK" ~/.claude/settings.json
jq -r '.env.ANTHROPIC_BASE_URL, .env.NODE_EXTRA_CA_CERTS' ~/.claude/settings.json
# expect: the OLD base URL (pre-rollout value) and NODE_EXTRA_CA_CERTS absent/null.
# Restoring the pre-edit backup removes the §6 NODE_EXTRA_CA_CERTS entry; if you
# had added NODE_EXTRA_CA_CERTS outside that backup, remove it from the env block
# (or unset it in the shell env) by hand and restart Claude Code.
```

Then roll back the server:

```bash
cd /volume1/docker/ccpp
TS=<the timestamp recorded in step 1>
docker compose down
cp -p "backups/$TS/config.local.jsonc" "backups/$TS/.env" "backups/$TS/docker-compose.yml" .
cp -p "backups/$TS/Dockerfile" . 2>/dev/null
docker tag claude-code-provider-proxy:rollback-pre-m6-$TS claude-code-provider-proxy:local
docker compose up -d        # old image + restored config/.env/compose
curl -skI https://127.0.0.1:8787/api/hello | head -1   # old behavior may be HTTP if old config had no TLS
```

- The restored `.env` carries the legacy inline values again — remove the new
  `*_PATH`/`CCPP_TLS_CA_PATH` lines from it (the backup copy already excludes
  them; do not hand-edit values into notes).
- The old image/code resumes legacy behavior. If the `./logs` volume is kept,
  the `request_metadata` table in `index.db` is simply ignored by the old code
  (no column migration was ever applied to existing tables).
- Secret files under `secrets/`/`tls/` are inert after rollback (old compose
  does not mount them); delete `secrets/keys/*` role files only deliberately —
  they are the only copy of the generated role keys.
- Local client: verify Claude Code starts against the restored settings (old
  base URL, no `NODE_EXTRA_CA_CERTS` requirement) before declaring rollback done.
