# syntax=docker/dockerfile:1.10
# The agentnomad API. It listens on PORT (3000) and applies missing database migrations when it
# starts. Settings: DATABASE_URL and SERVER_SECRET (packages/server/.env.example).
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo
COPY . .
# Only the server and what it depends on (contracts), as they are locked.
RUN pnpm install --frozen-lockfile --filter @agentnomad/server... \
  && pnpm exec tsc --build packages/server \
  && pnpm --filter @agentnomad/server deploy --prod /api

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
ENV NODE_ENV=production PORT=3000 OTEL_SERVICE_NAME=agentnomad-api
WORKDIR /app
RUN groupadd --gid 10001 api && useradd --uid 10001 --gid api --no-create-home --shell /usr/sbin/nologin api
COPY --from=build /api .
USER api
EXPOSE 3000
CMD ["node", "dist/src/main.js"]
