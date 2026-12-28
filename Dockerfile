#
# Personal Workbench V3.0 — production single-container image (WP3.2)
# - Runtime artifacts are pre-bundled by `npm run build` (apps/api/dist/server.mjs + apps/web/dist),
#   so the image build needs ZERO apt/npm network access and runs without Python (built-in news
#   collection is bundled inside server.mjs).
# - Offline-friendly: build with `--build-arg BASE_IMAGE=workdashboard-api:local` when Docker Hub
#   is unreachable and a compatible Node 22 image is already cached locally.
# - Designed for the 480 MB memory cap (NODE_OPTIONS=--max-old-space-size=320) and read-only rootfs.
#   No host source tree needs to be mounted: /app/legacy is baked in below.
ARG BASE_IMAGE=node:22-slim
FROM ${BASE_IMAGE}

ENV NODE_ENV=production
ENV TZ=Asia/Shanghai
ENV WB_HOST=0.0.0.0
ENV WB_PORT=8080
ENV WB_EDITION=personal
ENV WB_DB_PATH=/data/workbench-v3.sqlite
ENV WB_STATIC_DIR=/app/web
ENV WB_BACKUP_DIR=/snapshots
ENV NEWS_DIR=/news
ENV WB_LEGACY_APP_DIR=/app/legacy
ENV WB_SKILLS_DIR=/app/skills/agent-workbench
ENV NODE_OPTIONS=--max-old-space-size=320

WORKDIR /app

# Ensure non-root UID/GID 1000 is available (node:22-slim ships with `node` = 1000:1000)
# and prepare writable volume mount points. No apt/npm packages are installed.
RUN if ! grep -q ':1000:' /etc/group 2>/dev/null; then \
      (groupadd --gid 1000 workbench || addgroup -g 1000 workbench || true); \
    fi \
 && if ! grep -q ':1000:' /etc/passwd 2>/dev/null; then \
      (useradd --uid 1000 --gid 1000 --create-home --shell /bin/sh workbench || adduser -D -u 1000 -G workbench workbench || true); \
    fi \
 && mkdir -p /app /app/web /app/cli /app/legacy /data /news /snapshots \
 && chown -R 1000:1000 /app /data /news /snapshots \
 && chmod 700 /snapshots

# Copy ONLY runtime artifacts (schema.sql is read next to server.mjs by the bundled DB client).
COPY --chown=1000:1000 apps/api/dist/server.mjs /app/server.mjs
COPY --chown=1000:1000 apps/api/dist/schema.sql /app/schema.sql
COPY --chown=1000:1000 apps/web/dist /app/web
COPY --chown=1000:1000 cli/wb.mjs /app/cli/wb.mjs
COPY --chown=1000:1000 skills/agent-workbench /app/skills/agent-workbench
COPY --chown=1000:1000 plugins/mcp-bridge/wb-mcp.mjs /app/plugins/mcp-bridge/wb-mcp.mjs
# Image-baked legacy adapter modules; Compose must not bind-mount host source over /app/legacy.
COPY --chown=1000:1000 app/connectors.mjs app/http-adapters.mjs /app/legacy/
# Optional independent relay agent worker (Node 22 built-ins only; outbound HTTP, no ports).
COPY --chown=1000:1000 channels/agent-worker /app/channels/agent-worker
RUN chmod 755 /app/channels/agent-worker/worker.mjs

USER 1000:1000
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.WB_PORT || '8080') + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "/app/server.mjs"]
