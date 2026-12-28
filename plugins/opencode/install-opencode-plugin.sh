#!/usr/bin/env bash
set -euo pipefail

TARGET_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills/agent-workbench"
COMMANDS_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/commands"

usage() {
  cat <<'EOF'
Usage: install-opencode-plugin.sh [options]

Options:
  --target-dir <dir>    Install skill files to <dir>
                        (default: ${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills/agent-workbench)
  --commands-dir <dir>  Install slash commands to <dir>
                        (default: ${XDG_CONFIG_HOME:-$HOME/.config}/opencode/commands)
  -h, --help            Show this help

No admin rights required. Token must be provided via WB_TOKEN or --token-file.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target-dir)
      if [ "$#" -lt 2 ]; then
        echo "error: --target-dir requires a value" >&2
        exit 2
      fi
      TARGET_DIR="$2"
      shift 2
      ;;
    --target-dir=*)
      TARGET_DIR="${1#*=}"
      shift
      ;;
    --commands-dir)
      if [ "$#" -lt 2 ]; then
        echo "error: --commands-dir requires a value" >&2
        exit 2
      fi
      COMMANDS_DIR="$2"
      shift 2
      ;;
    --commands-dir=*)
      COMMANDS_DIR="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SKILL_DIR="$REPO_ROOT/skills/agent-workbench"
COMMANDS_SRC="$SCRIPT_DIR/commands"

if [ ! -f "$SKILL_DIR/SKILL.md" ]; then
  echo "error: cannot find skill source at $SKILL_DIR/SKILL.md" >&2
  exit 1
fi

MCP_SOURCE=""
for candidate in \
  "$REPO_ROOT/plugins/mcp-bridge/wb-mcp.mjs" \
  "$REPO_ROOT/plugins/wb-mcp.mjs" \
  "$SCRIPT_DIR/../mcp-bridge/wb-mcp.mjs" \
  "$SCRIPT_DIR/../wb-mcp.mjs" \
  "$SKILL_DIR/plugins/wb-mcp.mjs"; do
  if [ -f "$candidate" ]; then
    MCP_SOURCE="$candidate"
    break
  fi
done
if [ -z "$MCP_SOURCE" ]; then
  echo "error: missing wb-mcp.mjs source (expected at plugins/mcp-bridge/wb-mcp.mjs)" >&2
  exit 1
fi

mkdir -p "$TARGET_DIR/scripts" "$TARGET_DIR/references" "$TARGET_DIR/plugins" "$COMMANDS_DIR"

cp "$SKILL_DIR/SKILL.md" "$TARGET_DIR/SKILL.md"
cp "$SKILL_DIR/README.md" "$TARGET_DIR/README.md"
cp "$SKILL_DIR/icon.png" "$TARGET_DIR/icon.png"
cp "$SKILL_DIR/scripts/wb.mjs" "$TARGET_DIR/scripts/wb.mjs"
chmod +x "$TARGET_DIR/scripts/wb.mjs"

if [ -d "$SKILL_DIR/references" ]; then
  cp -R "$SKILL_DIR/references/." "$TARGET_DIR/references/"
fi

cp "$MCP_SOURCE" "$TARGET_DIR/plugins/wb-mcp.mjs"
chmod +x "$TARGET_DIR/plugins/wb-mcp.mjs"

for cmd in "$COMMANDS_SRC"/*.md; do
  if [ -f "$cmd" ]; then
    cp "$cmd" "$COMMANDS_DIR/$(basename "$cmd")"
  fi
done

echo "Installed agent-workbench skill to: $TARGET_DIR"
echo "Installed OpenCode commands to: $COMMANDS_DIR"
echo ""
echo "Next steps:"
echo "  export WB_TOKEN=\"...\""
echo "  node \"$TARGET_DIR/scripts/wb.mjs\" status --human"
echo "  # Standalone desktop: no WB_URL needed (auto-discovers ~/.workbench/runtime.json)"
echo "  # Cloud edition: export WB_URL=\"https://your-workbench.example.com\""
echo "  # Optional MCP bridge: $TARGET_DIR/plugins/wb-mcp.mjs"
