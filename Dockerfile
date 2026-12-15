# syntax=docker/dockerfile:1

# ---------------------------------------------------------------- builder
FROM node:26-trixie-slim AS builder

WORKDIR /app

# Manifests first so the install layer caches independently of source changes.
COPY package.json package-lock.json ./
COPY shared/package.json shared/package.json
COPY server/package.json server/package.json
COPY web/package.json web/package.json
COPY e2e/package.json e2e/package.json

RUN npm ci

COPY tsconfig.base.json ./
COPY shared shared
COPY server server
COPY web web

ARG AMBER_VERSION=0.1.0
ENV AMBER_VERSION=${AMBER_VERSION}

RUN npm run build -w shared \
  && npm run build -w server \
  && npm run build -w web

# Drop dev dependencies but keep the workspace symlinks intact.
RUN npm prune --omit=dev

# ---------------------------------------------------------------- runtime
FROM node:26-trixie-slim AS runtime

# git and git-lfs do the backups, 7zip backs the 7z export, curl is the
# healthcheck, tini is PID 1 (see ENTRYPOINT).
#
# The Debian release is what decides the git version, and that matters: the
# tests run against whatever git the developer or CI machine has, which is
# always newer than a stable Debian's. bookworm shipped 2.39, which silently
# ignores options the repository browser relies on (GIT_ATTR_SOURCE needs
# 2.41). trixie ships 2.47.
RUN apt-get update \
  && apt-get install --no-install-recommends -y \
    ca-certificates \
    curl \
    git \
    git-lfs \
    7zip \
    tini \
  && git lfs install --system \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/shared/package.json ./shared/package.json
COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/server/package.json ./server/package.json
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

ARG AMBER_VERSION=0.1.0

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080 \
    AMBER_VERSION=${AMBER_VERSION}

# The data volume is created and owned by the host. Everything under /app is
# world readable, so the container runs fine as any uid the compose file picks.
VOLUME ["/data"]

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1

# tini runs as PID 1 and reaps orphans. git leaves grandchildren behind
# (remote helpers, auto gc) that the kernel reparents to PID 1; with node as
# PID 1 nothing ever waited on them, and a deployment piled up ~250k zombie
# processes in two weeks, on the way to the host's thread limit.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/dist/index.js"]
