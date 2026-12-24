#!/bin/sh
# Fix ownership of bind-mounted /data (e.g. Home Assistant OS mounts /data and /data/options.json as root:root),
# then drop to user `node` (1000:1000) in place so node stays PID 1 (SIGTERM) and matches gatekeeper GK_ALLOW_UID=1000.
set -eu

if [ "$(id -u)" = "0" ]; then
  DATA_DIR="${AGENT_DATA:-/data}"
  mkdir -p "$DATA_DIR" "$DATA_DIR/bin" "$DATA_DIR/npm" "$DATA_DIR/claude" "$DATA_DIR/home"
  chown node:node "$DATA_DIR" "$DATA_DIR/bin" "$DATA_DIR/npm" "$DATA_DIR/claude" "$DATA_DIR/home"
  chmod 0700 "$DATA_DIR" "$DATA_DIR/claude" "$DATA_DIR/home"
  if [ -f "$DATA_DIR/options.json" ]; then
    chown node:node "$DATA_DIR/options.json"
    chmod 0600 "$DATA_DIR/options.json"
  fi
  for sub in "$DATA_DIR"/*; do
    [ -e "$sub" ] || continue
    chown -R node:node "$sub" 2>/dev/null || true
  done
  if [ -d /sessions ]; then
    chown node:node /sessions 2>/dev/null || true
  fi
  # CLI state written to $HOME (~/.claude.json, ~/.config) persists in /data/home across container upgrades.
  export HOME="$DATA_DIR/home"
  if setpriv --reuid=1000 --regid=1000 --init-groups true 2>/dev/null; then
    exec setpriv --reuid=1000 --regid=1000 --init-groups "$@"
  fi
fi

exec "$@"
