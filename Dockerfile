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

FROM gcr.io/distroless/nodejs26-debian13:nonroot AS production

WORKDIR /app
COPY --from=builder --chown=nonroot:nonroot /prod/agent-mesh ./
COPY --from=builder --chown=nonroot:nonroot /app/agents ./agents

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://localhost:8080/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"]

CMD ["dist/index.js"]
