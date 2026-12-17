# syntax=docker/dockerfile:1
# One image for all Node services (app, site-server, worker, migrate);
# docker-compose.yml picks the entrypoint per service.

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /work

# Workspace manifests only, so dependency layers stay cached across code changes.
FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/app/package.json apps/app/
COPY apps/editor/package.json apps/editor/
COPY apps/site-server/package.json apps/site-server/
COPY apps/worker/package.json apps/worker/
COPY packages/core/package.json packages/core/
COPY packages/agent/package.json packages/agent/
COPY packages/shared/package.json packages/shared/

FROM manifests AS build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM manifests AS prod-deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
# git versions every site workspace (history, undo, publish snapshots);
# Chromium renders publish thumbnails in the worker (LAND-6).
RUN apt-get update \
    && apt-get install -y --no-install-recommends git chromium fonts-dejavu-core fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown node:node /data
WORKDIR /app
COPY --from=prod-deps /work ./
COPY --from=build /work/apps/app/dist apps/app/dist
COPY --from=build /work/apps/editor/dist apps/editor/dist
COPY --from=build /work/apps/site-server/dist apps/site-server/dist
COPY --from=build /work/apps/worker/dist apps/worker/dist
COPY --from=build /work/packages/core/drizzle packages/core/drizzle
COPY profiles profiles
COPY presets presets
COPY prompts prompts
COPY quick-actions quick-actions
COPY legal legal
COPY services services
USER node
EXPOSE 3000
CMD ["node", "--enable-source-maps", "apps/app/dist/index.js"]
