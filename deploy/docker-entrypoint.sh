#!/usr/bin/env sh
set -eu

DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR"

# Auto-initialize login password if none provided for non-loopback/production container mode
if [ -z "${WB_PASSWORD_FILE:-}" ] && [ -z "${WB_PASSWORD:-}" ]; then
  AUTO_PW_FILE="$DATA_DIR/.wb-login"
  if [ ! -f "$AUTO_PW_FILE" ]; then
    node -e "const fs=require('node:fs'),c=require('node:crypto');fs.writeFileSync(process.argv[1],c.randomBytes(24).toString('base64url'),{mode:0o600,flag:'wx'});" "$AUTO_PW_FILE"
    echo 'Retrieve login with docker compose exec workbench cat /data/.wb-login'
  fi
  export WB_PASSWORD_FILE="$AUTO_PW_FILE"
fi

if [ -n "${WB_RELAY_DIR:-}" ] && [ -f "${WB_RELAY_DIR}/agent" ] && [ -f "${WB_RELAY_DIR}/app" ]; then
  exec node --import ./app/relay.mjs ./app/server.mjs
fi

exec node ./app/server.mjs
