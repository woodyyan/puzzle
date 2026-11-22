#!/bin/zsh
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MANAGED_NODE="$HOME/.workbuddy/binaries/node/versions/22.22.2-6/bin/node"
if [[ -x "$MANAGED_NODE" ]]; then
  NODE="$MANAGED_NODE"
else
  NODE="$(command -v node)"
fi
"$NODE" "$SCRIPT_DIR/sync-all.js"
"$NODE" "$SCRIPT_DIR/check-miniprogram.js"
exec "$NODE" "$SCRIPT_DIR/resource-server.js"
