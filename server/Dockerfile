# Public image: contains only this project's code and its open-source npm dependencies.
# Third-party CLIs (Claude Code, Claude Agent SDK, Antigravity agy) are NOT redistributed here;
# scripts/bootstrap.mjs fetches them from their official sources into the /tools volume on first start.
#
#   docker build -f server/Dockerfile -t submock .

FROM node:22-slim AS build
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runtime
RUN mkdir -p /data /tools /home/node/.claude /home/node/.gemini \
    && chown -R node:node /data /tools /home/node/.claude /home/node/.gemini \
    && chmod 700 /home/node/.claude /home/node/.gemini
WORKDIR /app
# Worker sources and lockfile only; its dependencies are installed into /tools at first start.
COPY server/worker/claude/package.json server/worker/claude/package-lock.json server/worker/claude/*.mjs ./server/worker/claude/
COPY --from=build /app/server/node_modules ./server/node_modules
COPY --from=build /app/server/dist ./server/dist
COPY server/package.json ./server/
COPY server/assets ./server/assets
COPY server/scripts/bootstrap.mjs server/scripts/fetch-agy.mjs ./server/scripts/
COPY registry/models.toml ./registry/models.toml

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data \
    TOOLS_DIR=/tools \
    REGISTRY_PATH=/app/registry/models.toml \
    CLAUDE_CODE_VERSION=2.1.322 \
    CLAUDE_CONFIG_DIR=/home/node/.claude \
    CLAUDE_CLI_RUNTIME_DIR=/tmp/claude-cli \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
USER node
WORKDIR /app/server
EXPOSE 8080
VOLUME ["/data", "/tools", "/home/node/.claude", "/home/node/.gemini"]
ENTRYPOINT ["node", "/app/server/scripts/bootstrap.mjs"]
