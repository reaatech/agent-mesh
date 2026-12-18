# Multi-stage build for agent-mesh orchestrator
FROM node:26-alpine AS builder

WORKDIR /app
RUN npm install --global pnpm@12.29.0

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json turbo.json tsconfig.json ./
COPY .npmrc ./
COPY packages/ ./packages/
COPY examples/ ./examples/
COPY agents/ ./agents/

RUN pnpm install --frozen-lockfile
RUN pnpm build
RUN pnpm --filter @reaatech/agent-mesh-orchestrator --prod deploy --frozen-lockfile /prod/agent-mesh

FROM node:26-alpine AS production

RUN apk upgrade --no-cache && \
    apk add --no-cache dumb-init && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx && \
    addgroup -g 10001 -S nodejs && \
    adduser -S -G nodejs -u 10001 nodejs

WORKDIR /app
COPY --from=builder --chown=nodejs:nodejs /prod/agent-mesh ./
COPY --from=builder --chown=nodejs:nodejs /app/agents ./agents

USER nodejs
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/index.js"]
