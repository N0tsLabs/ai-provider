# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && npm ci
COPY tsconfig.json ./
COPY src ./src
COPY admin ./admin
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    CONFIG_FILE=/config/config.yaml \
    GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=8787 \
    GATEWAY_DATA_DIR=/data
WORKDIR /app

# better-sqlite3 is a native module; it is already compiled for this Node ABI in
# the build stage and copied with the production node_modules.
RUN groupadd --system --gid 10001 gateway \
    && useradd --system --uid 10001 --gid gateway --home-dir /app --shell /usr/sbin/nologin gateway \
    && mkdir -p /data /config \
    && chown -R gateway:gateway /data /config /app

COPY --from=build --chown=gateway:gateway /app/node_modules ./node_modules
COPY --from=build --chown=gateway:gateway /app/dist ./dist
COPY --from=build --chown=gateway:gateway /app/dist-admin ./dist-admin
COPY --chown=gateway:gateway package.json ./
# The first start of an empty named /config volume is populated with this file.
COPY --chown=gateway:gateway config.example.yaml /config/config.yaml
COPY --chown=gateway:gateway README.md ./

USER gateway
VOLUME ["/config", "/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
