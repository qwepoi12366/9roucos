# 9router v0.6.3 with the user's local patches, for Railway / any Docker host.
#
# What this image does:
#   1. installs the exact published 9router@0.6.3 (npm layout: package + app/ standalone)
#   2. overlays the patched files from ./patched (strip-thinking wiring, dashboard tab,
#      upstream max_tokens floor, tunnel --protocol passthrough)
#   3. drops the addon (strip-thinking.js) into /data/9router where custom-server.js looks for it
#
# The server itself is untouched upstream code except for the overlay below, so behaviour matches
# the user's Windows install one-to-one. No tunnel runs inside the container: Railway exposes the
# service directly. tunnelEnabled is forced off on every boot (entrypoint).
#
# ENV (all optional):
#   DATA_DIR=/data          9router's own data dir env (db, settings, backups) — mounted as a volume
#   APPDATA=/data           custom-server.js resolves the strip-thinking addon via APPDATA\9router
#   PORT=20128              container-internal port (Railway injects PORT; entrypoint honours it)
#   HOSTNAME=0.0.0.0        bind address (Railway needs 0.0.0.0)

FROM node:24-bookworm-slim

#sqlite3 CLI for quick health checks; nothing else needed
RUN apt-get update \
 && apt-get install -y --no-install-recommends sqlite3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/9router

# Install the pinned published package. The npm layout is:
#   /opt/9router/node_modules/9router/{cli.js, app/{custom-server.js, server.js, .next-cli-build/...}}
RUN npm install --omit=dev --no-audit --no-fund 9router@0.6.3

# Overlay the patched files (paths inside ./patched mirror the npm layout).
COPY patched/ /opt/9router/node_modules/9router/

# The strip-thinking addon lives in $APPDATA/9router on Windows; in the container
# APPDATA points at /data so it lands on the persistent volume (survives redeploy).
RUN mkdir -p /data/9router
COPY patched/addons/strip-thinking.js /data/9router/strip-thinking.js

COPY entrypoint.sh /opt/9router/entrypoint.sh
RUN chmod +x /opt/9router/entrypoint.sh

ENV NODE_ENV=production \
    DATA_DIR=/data \
    APPDATA=/data \
    HOSTNAME=0.0.0.0 \
    PORT=20128

EXPOSE 20128

HEALTHCHECK --interval=30s --timeout=6s --start-period=40s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||20128)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/opt/9router/entrypoint.sh"]
