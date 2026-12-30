# syntax=docker/dockerfile:1

# Bun runtime image for the claude-code-provider-proxy.
# Pinned to an explicit version + digest (docker-content-digest of the
# multi-arch index for oven/bun:1.4.5-alpine, resolved from Docker Hub's
# registry API on 2026-12-27) for reproducible builds. To refresh:
#   docker buildx imagetools inspect oven/bun:<version>-alpine
FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS base
WORKDIR /app

# Install dependencies first (better layer caching).
FROM base AS deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Final runtime image.
FROM base AS runtime
# Build metadata (pass with --build-arg CCPP_VERSION=... --build-arg
# CCPP_COMMIT=...); baked into the runtime env. CCPP_COMMIT drives the commit
# reported by /api/hello and `--version` (empty => git lookup / "unknown").
ARG CCPP_VERSION=
ARG CCPP_COMMIT=
ENV NODE_ENV=production \
    CCPP_VERSION=${CCPP_VERSION} \
    CCPP_COMMIT=${CCPP_COMMIT}

# Copy files and make them readable by any UID. The NAS deployment overrides
# the runtime user via `user: "1002:10"` in docker-compose.yml, which differs
# from the image's bun user (UID 1000). World-readable files (644/755) let any
# non-root UID the host injects read the app without needing a matching owner.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY config.example.jsonc ./
COPY src ./src
RUN chmod -R a+rX /app

# Config is mounted at runtime (see docker-compose.yml); not baked into the image.
# config.example.jsonc IS shipped as the bootstrap fallback for a missing config
# (loadConfigResilient: real file -> copy example -> example in memory).

EXPOSE 8787 8788 8789
USER bun

# Fail health when the proxy is not serving a 2xx probe (HEAD /api/hello -> 204).
# Probes in order: HTTPS on the dual-listener TLS port 8789, then HTTPS on 8787
# (single-listener TLS), then plain HTTP on 8787 (dev configs without server.tls);
# self-signed certs accepted on loopback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const h=(u,t)=>fetch(u,{method: 'HEAD',...(t?{tls:{rejectUnauthorized: false}}:{})}); let ok=false; try{ok=(await h('https://127.0.0.1:8789/api/hello',true)).ok}catch{} try{if(!ok)ok=(await h('https://127.0.0.1:8787/api/hello',true)).ok}catch{} try{if(!ok)ok=(await h('http://127.0.0.1:8787/api/hello',false)).ok}catch{} process.exit(ok ? 0 : 1)"]

# The proxy reads CONFIG_PATH (default ./config.local.jsonc) and PORT/HOST.
CMD ["bun", "run", "src/server.ts"]
