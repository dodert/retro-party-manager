# Pinned so that Dependabot proposes each update of the base image, with its security fixes.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

WORKDIR /app
COPY package.json package-lock.json ./
# better-sqlite3 and sharp ship prebuilt binaries. Without --ignore-scripts npm would
# run node-gyp for better-sqlite3, which needs Python and does nothing useful here.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY . .

ARG APP_VERSION=dev
ENV NODE_ENV=production DATA_DIR=/data PORT=3000 APP_VERSION=$APP_VERSION
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
