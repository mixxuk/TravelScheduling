# syntax=docker/dockerfile:1
# Load test server image (load/compose.yaml): the production Next build (`next build`) served by `next start`.
# The build context is the repository root; Dockerfile.dockerignore next to this file keeps the context small.
# The image holds no keys and no Google double settings: compose passes them at run time.
FROM node:24-bookworm-slim

ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /repo

# Install from the lockfile, only the server workspace (with the shared packages it links) and the root dev tools
# (TypeScript for the build, tsx for migrations). Every workspace manifest is copied so npm ci sees the whole lockfile.
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/mobile/package.json apps/mobile/
COPY packages/core/package.json packages/core/
COPY packages/design-tokens/package.json packages/design-tokens/
RUN npm ci --workspace @travel/server --include-workspace-root --no-audit --no-fund

COPY packages/core packages/core
COPY packages/design-tokens packages/design-tokens
COPY apps/server apps/server
RUN npm run build --workspace @travel/server && chown -R node:node apps/server/.next

ENV NODE_ENV=production
USER node
WORKDIR /repo/apps/server
EXPOSE 3000
CMD ["node", "/repo/node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0", "--port", "3000"]
