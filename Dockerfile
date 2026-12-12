# Build stage: compile + bundle to a single file
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run bundle

# Runtime: just node + one file
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PR_ALERTS_HTTP=1 PORT=8787 PR_ALERTS_STATE_DIR=/data/state
COPY --from=build /app/dist/pr-alerts-mcp.mjs ./pr-alerts-mcp.mjs
RUN mkdir -p /data/state && chown -R node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1
CMD ["node", "pr-alerts-mcp.mjs"]
