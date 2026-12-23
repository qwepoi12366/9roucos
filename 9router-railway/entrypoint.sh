#!/bin/sh
# 9router container entrypoint.
#
# Goals:
#   - keep 9router's own data on the mounted volume (/data) via DATA_DIR
#   - keep the strip-thinking addon discoverable (APPDATA=/data -> /data/9router/strip-thinking.js)
#   - never let the container try to spawn a tunnel: tunnelEnabled=false on every boot
#     (the Quick-Tunnel code in 9router only starts when the dashboard toggles it, but the
#      settings row from a restored DB could carry tunnelEnabled=true — force it off here)
#   - run the same launcher the user runs locally (cli.js), which supervises and restarts the server

set -eu

echo "[entrypoint] DATA_DIR=${DATA_DIR:-unset}  APPDATA=${APPDATA:-unset}  PORT=${PORT:-unset}"

# The addon must exist where custom-server.js looks for it: $APPDATA/9router/strip-thinking.js.
ADDON_DIR="${APPDATA:-/data}/9router"
mkdir -p "$ADDON_DIR"
if [ ! -f "$ADDON_DIR/strip-thinking.js" ]; then
  echo "[entrypoint] installing strip-thinking addon into $ADDON_DIR"
  cp /opt/9router/node_modules/9router/addons/strip-thinking.js "$ADDON_DIR/strip-thinking.js" 2>/dev/null || true
fi

# Force the tunnel off in the settings DB (idempotent; the DB is created by 9router if missing).
# Wait for the DB to exist (9router creates it on first boot), then flip the flag.
(
  for i in $(seq 1 30); do
    DB="${DATA_DIR:-/data}/db/data.sqlite"
    if [ -f "$DB" ]; then
      sqlite3 "$DB" "UPDATE settings SET data = json_set(data, '$.tunnelEnabled', 0, '$.tunnelUrl', '') WHERE id = 1;" 2>/dev/null || true
      exit 0
    fi
    sleep 2
  done
) &

# Run the standard launcher. --skip-update pins the version in a container; -t keeps cli.js
# in its background/tray mode so it supervises the server without needing a TTY.
exec node /opt/9router/node_modules/9router/cli.js -t --skip-update --no-browser --log
