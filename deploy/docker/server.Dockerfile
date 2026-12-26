# dropsite-server: the API with db-postgres and storage-fs, plus the admin
# commands. Build from the repository root:
#   docker build -f deploy/docker/server.Dockerfile -t dropsite-server .

FROM node:22-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile --filter @dropsite/server-node...
RUN pnpm --filter @dropsite/server-node build

FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=3000 \
    DROPSITE_SITES_DIR=/srv/sites
WORKDIR /app
COPY --from=build /repo/packages/server-node/dist/main.js /repo/packages/server-node/dist/sdk.js /app/
RUN printf '#!/bin/sh\nexec node /app/main.js "$@"\n' > /usr/local/bin/dropsite-server \
    && chmod +x /usr/local/bin/dropsite-server \
    && mkdir -p /srv/sites \
    && chown node:node /srv/sites
USER node
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=6 \
    CMD wget -qO- http://127.0.0.1:3000/healthz >/dev/null || exit 1
ENTRYPOINT ["dropsite-server"]
CMD ["serve"]
