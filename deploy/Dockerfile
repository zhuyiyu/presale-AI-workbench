FROM node:22-slim

RUN mkdir -p /app /data /snapshots && chown -R 1000:1000 /app /data /snapshots && chmod 700 /snapshots
WORKDIR /app

COPY LICENSE NOTICE ./
COPY --chown=1000:1000 app/ ./app/
COPY --chown=1000:1000 plugins/news-reader/news.mjs plugins/news-reader/news-worker.mjs ./plugins/news-reader/
COPY --chown=1000:1000 cli/ ./cli/
COPY --chown=1000:1000 deploy/docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data \
    WB_BACKUP_DIR=/snapshots \
    WB_MODE=production \
    WB_ENABLE_NEWS=false \
    WB_ALLOWED_HOSTS=localhost,127.0.0.1

USER 1000:1000
EXPOSE 8080 8081

HEALTHCHECK --interval=30s --timeout=5s --start-period=8s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["./docker-entrypoint.sh"]
