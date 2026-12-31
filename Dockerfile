# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Build stage: install all dependencies, compile TypeScript, drop devDependencies
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS build

WORKDIR /app

# better-sqlite3 ships prebuilt binaries for common platforms; the toolchain is
# installed so the native module can still be compiled from source when a
# prebuild is unavailable for the target architecture.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---------------------------------------------------------------------------
# Runtime stage: minimal image, non-root user, production mode
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

# NODE_ENV=production makes the application reject the mock data provider, the
# development OTP provider, and the development email provider at startup.
# PostgreSQL is selected at runtime with DATABASE_CLIENT=postgres plus DATABASE_URL.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    SQLITE_PATH=/app/data/callerintel.db \
    SHUTDOWN_GRACE_MS=10000

WORKDIR /app

RUN mkdir -p /app/data && chown -R node:node /app

COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node scripts ./scripts

USER node

EXPOSE 3000
VOLUME ["/app/data"]

STOPSIGNAL SIGTERM

# Liveness probe uses Node's built-in fetch so no extra packages (curl/wget)
# are needed in the image. Liveness only reports that the process is running;
# use GET /api/v1/health/ready as the orchestrator readiness probe, which also
# checks the database and that a caller_name provider is not circuit-open.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/v1/health/live').then((res) => process.exit(res.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/api/server.js"]
