# syntax=docker/dockerfile:1
FROM node:26-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN npm install --global pnpm@12.21.0

FROM base AS builder
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY app/package.json app/
COPY packages/domain/package.json packages/domain/
COPY packages/contracts/package.json packages/contracts/
COPY packages/database/package.json packages/database/
# Husky's `prepare` script installs git hooks, but .git is excluded by
# .dockerignore. Setting HUSKY=0 makes husky a no-op while still allowing
# dependency build scripts (e.g. @parcel/watcher, esbuild, sharp) to run.
ENV HUSKY=0
RUN --mount=type=cache,target=/pnpm/store \
    pnpm install --frozen-lockfile
COPY app/ app/
COPY packages/ packages/
ARG VITE_APP_NAME
ENV VITE_APP_NAME=${VITE_APP_NAME:-Blossom}
RUN pnpm --filter @blossom/app build

# The Nitro bundle inlines pg and drizzle-orm, but scripts/docker-entrypoint.mjs
# imports them at runtime for AUTO_MIGRATE. Install just those two packages,
# at the versions app/package.json declares, so the entrypoint can resolve them.
FROM base AS migrate-deps
WORKDIR /migrate-deps
COPY app/package.json /tmp/app-package.json
RUN node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync("/tmp/app-package.json")).dependencies;fs.writeFileSync("package.json",JSON.stringify({private:true,dependencies:{pg:d.pg,"drizzle-orm":d["drizzle-orm"]}}))' \
    && npm install --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:26-alpine AS runner
ENV NODE_ENV=production
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app
# nitro node-server output is self-contained; bundle drizzle migrations + entrypoint (and its pg/drizzle-orm) for AUTO_MIGRATE=true
COPY --from=builder --chown=app:app /repo/app/.output ./.output
COPY --from=builder --chown=app:app /repo/app/drizzle ./drizzle
COPY --from=builder --chown=app:app /repo/app/scripts/docker-entrypoint.mjs ./scripts/docker-entrypoint.mjs
COPY --from=migrate-deps --chown=app:app /migrate-deps/node_modules ./node_modules
USER app
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "scripts/docker-entrypoint.mjs"]
