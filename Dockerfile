# Foreman in one container: the server, the built web app and the Copilot runtime's native binary.
# Built and deployed by .github/workflows/deploy-azure.yml; see docs/azure.md.
# Same official image from a mirror if Docker Hub rate-limits: --build-arg BASE_IMAGE=public.ecr.aws/docker/library/node:22-bookworm-slim
ARG BASE_IMAGE=node:22-bookworm-slim
FROM ${BASE_IMAGE}

# git: agents on the Copilot runtime may be given git; ca-certificates: outbound HTTPS to Jira, Power Platform, flows.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# Manifests first, so dependency layers are cached between code changes.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/runtime-copilot/package.json packages/runtime-copilot/
COPY packages/town/package.json packages/town/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
# tsx and TypeScript are needed at run time: the server runs its TypeScript directly.
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

ENV NODE_ENV=production \
    FOREMAN_HOST=0.0.0.0 \
    FOREMAN_PORT=4517 \
    FOREMAN_DATA_DIR=/data \
    FOREMAN_WORK_DIR=/work
RUN mkdir -p /data /work && chown node:node /data /work
USER node
EXPOSE 4517
# tsx passes SIGTERM on to the server, which closes cleanly and releases its lock on /data.
CMD ["node_modules/.bin/tsx", "apps/server/src/main.ts"]
