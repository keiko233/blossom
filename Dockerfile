# syntax=docker/dockerfile:1
FROM node:26-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN npm install --global pnpm@12.23.0

FROM base AS builder
WORKDIR /repo
# Fetch packages from the lockfile alone so version bumps or package.json
# metadata changes do not trigger network downloads.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm fetch --store-dir=/pnpm/store
COPY package.json ./
COPY app/package.json app/
COPY packages/domain/package.json packages/domain/
COPY packages/contracts/package.json packages/contracts/
COPY packages/database/package.json packages/database/
# Husky's `prepare` script installs git hooks, but .git is excluded by
# .dockerignore. Setting HUSKY=0 makes husky a no-op while still allowing
# dependency build scripts (e.g. @parcel/watcher, esbuild, sharp) to run.
ENV HUSKY=0
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --offline --store-dir=/pnpm/store
COPY packages/ packages/
COPY app/ app/
ARG VITE_APP_NAME
ENV VITE_APP_NAME=${VITE_APP_NAME:-Blossom}
RUN pnpm --filter @blossom/app build

# Prepare runtime layers separated by change frequency so incremental pulls
# reuse unchanged dependency and migration layers:
# - Bundle pg + drizzle-orm migrator (~210 KB) instead of installing full
#   drizzle-orm (~27 MB) into runner node_modules.
# - Copy only migration.sql files (skip drizzle-kit snapshot.json metadata).
# - Split Nitro server output into node_modules, _libs, public, and server
#   so each lands in its own layer without duplication.
RUN pnpm --filter @blossom/app exec node --input-type=module -e ' \
      import { build } from "vite"; \
      import { builtinModules } from "node:module"; \
      import fs from "node:fs"; \
      import path from "node:path"; \
      const outDir = "/repo/out/scripts"; \
      fs.mkdirSync(outDir, { recursive: true }); \
      const entry = path.resolve(".docker-migrate-entry.mjs"); \
      fs.writeFileSync(entry, [ \
        "export { Client } from \"pg\";", \
        "export { drizzle } from \"drizzle-orm/node-postgres\";", \
        "export { migrate } from \"drizzle-orm/node-postgres/migrator\";", \
      ].join("\n")); \
      try { \
        await build({ \
          configFile: false, \
          logLevel: "warn", \
          ssr: { noExternal: true }, \
          build: { \
            ssr: entry, \
            outDir, \
            emptyOutDir: true, \
            copyPublicDir: false, \
            minify: true, \
            target: "node26", \
            rolldownOptions: { \
              external: ["pg-native", /^node:/, ...builtinModules], \
              output: { entryFileNames: "docker-migrate-deps.mjs" }, \
            }, \
          }, \
        }); \
      } finally { \
        fs.rmSync(entry, { force: true }); \
      } \
    ' \
    && cp /repo/app/scripts/docker-entrypoint.mjs /repo/out/scripts/docker-entrypoint.mjs \
    && mkdir -p /repo/out/drizzle /repo/out/server-node-modules /repo/out/server-libs /repo/out/server-rest \
    && for f in /repo/app/drizzle/*/migration.sql; do \
         [ -f "$f" ] || continue; \
         d="/repo/out/drizzle/$(basename "$(dirname "$f")")"; \
         mkdir -p "$d" && cp "$f" "$d/migration.sql"; \
       done \
    && if [ -d /repo/app/.output/server/node_modules ]; then \
         mv /repo/app/.output/server/node_modules /repo/out/server-node-modules/node_modules; \
       fi \
    && if [ -d /repo/app/.output/server/_libs ]; then \
         mv /repo/app/.output/server/_libs /repo/out/server-libs/_libs; \
       fi \
    && mv /repo/app/.output/server /repo/out/server-rest/server

FROM node:26-alpine AS runner
ENV NODE_ENV=production
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app
# Ordered from least frequently changed to most frequently changed for faster pulls.
COPY --from=builder --chown=app:app /repo/out/scripts ./scripts
COPY --from=builder --chown=app:app /repo/out/drizzle ./drizzle
COPY --from=builder --chown=app:app /repo/out/server-node-modules ./.output/server
COPY --from=builder --chown=app:app /repo/out/server-libs ./.output/server
COPY --from=builder --chown=app:app /repo/app/.output/public ./.output/public
COPY --from=builder --chown=app:app /repo/out/server-rest/server ./.output/server
USER app
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "scripts/docker-entrypoint.mjs"]
