#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [[ -f "$SCRIPT_DIR/app/server.mjs" ]]; then
  ROOT="$SCRIPT_DIR"
fi

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [[ -z "$NODE_BIN" && -x "$HOME/.local/bin/node" ]]; then
  NODE_BIN="$HOME/.local/bin/node"
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "[ERROR] Node.js 22+ is required. Download from https://nodejs.org/" >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "[ERROR] Node.js 22+ is required (found: $("$NODE_BIN" -v))" >&2
  exit 1
fi

export HOST="${HOST:-127.0.0.1}"
export PORT="${PORT:-8080}"
export DATA_DIR="${DATA_DIR:-$ROOT/data}"
export WB_BACKUP_DIR="${WB_BACKUP_DIR:-$ROOT/backups}"
export WB_ENABLE_NEWS="${WB_ENABLE_NEWS:-false}"

mkdir -p "$DATA_DIR" "$WB_BACKUP_DIR"

if [[ ! -f "$ROOT/app/public/apps.js" && -f "$ROOT/app/public/apps.example.js" ]]; then
  cp "$ROOT/app/public/apps.example.js" "$ROOT/app/public/apps.js"
fi

echo "[presale-AI-workbench] Starting on http://${HOST}:${PORT}/"
echo "[presale-AI-workbench] Data dir: $DATA_DIR"
exec "$NODE_BIN" "$ROOT/app/server.mjs"
