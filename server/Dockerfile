# Single proxy image. Build from the repository root:
#   docker build -f server/Dockerfile -t subscription-router .

FROM node:22-slim AS build
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runtime
ARG CLAUDE_CODE_VERSION=2.1.322
# Official Claude CLI driven by the claude provider (Agent SDK worker). Pinned; revalidate on change.
RUN npm install --global @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && claude --version \
    && mkdir -p /data /home/node/.claude && chown -R node:node /data /home/node/.claude && chmod 700 /home/node/.claude
WORKDIR /app
COPY server/worker/claude/package.json server/worker/claude/package-lock.json ./server/worker/claude/
RUN npm ci --prefix ./server/worker/claude --omit=dev
COPY server/worker/claude/*.mjs ./server/worker/claude/
COPY --from=build /app/server/node_modules ./server/node_modules
COPY --from=build /app/server/dist ./server/dist
COPY server/package.json ./server/
COPY server/assets ./server/assets
COPY registry/models.toml ./registry/models.toml

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data \
    REGISTRY_PATH=/app/registry/models.toml \
    CLAUDE_CONFIG_DIR=/home/node/.claude \
    CLAUDE_CLI_EXECUTABLE=/usr/local/bin/claude \
    CLAUDE_CLI_RUNTIME_DIR=/tmp/claude-cli \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
USER node
WORKDIR /app/server
EXPOSE 8080
VOLUME ["/data", "/home/node/.claude"]
CMD ["node", "dist/index.js"]
