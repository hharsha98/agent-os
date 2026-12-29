#!/bin/sh
# Starts the Agent OS plug-in program (agent-os-mcp.mjs, next to this file) with a Node that is 22 or newer.
# Why a script: the AI program that starts the plug-in often has no Node on its PATH (a Mac app opened from the Dock).
#
# 1. It looks for a Node >= 22: the PATH first, then the usual places (Homebrew, /usr/local, nvm, volta, fnm,
#    ~/.agent-os/node, ~/.hermes/node, the Node inside an installed Agent OS app) and runs the program with it (exec).
# 2. With no such Node it still answers MCP, just enough to say so in plain words: initialize, ping, tools/list (one tool,
#    agent_os_status) and tools/call. It never starts anything else.
# Rules: plain POSIX sh, paths with spaces work, and NOTHING but JSON lines ever goes to standard output.
# AGENT_OS_START_ONLY_HOME_PLACES=1 skips the system places (/opt, /usr, /Applications); the tests use it to test "no Node".
unset CDPATH
HERE=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
PROGRAM="$HERE/agent-os-mcp.mjs"
NEED=22

good_node() {
  [ -n "$1" ] && [ -f "$1" ] && [ -x "$1" ] || return 1
  "$1" -e "process.exit(parseInt(process.versions.node,10)>=$NEED?0:1)" >/dev/null 2>&1
}

find_node() {
  FOUND=""
  c=$(command -v node 2>/dev/null)
  if good_node "$c"; then FOUND="$c"; return 0; fi
  H="${HOME:-}"
  if [ "${AGENT_OS_START_ONLY_HOME_PLACES:-}" != "1" ]; then
    for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node /opt/homebrew/opt/node*/bin/node /usr/local/opt/node*/bin/node \
      "/Applications/Agent OS.app/Contents/Resources/resources/node/bin/node" "/Applications/Agent OS.app/Contents/Resources/node/bin/node" \
      "$H/Applications/Agent OS.app/Contents/Resources/resources/node/bin/node"; do
      if good_node "$c"; then FOUND="$c"; return 0; fi
    done
  fi
  [ -n "$H" ] || return 1
  # Version managers: the last (newest-looking) folder that works wins.
  for c in "$H/.agent-os/node/bin/node" "$H/.hermes/node/bin/node" "$H/.volta/bin/node"; do
    if good_node "$c"; then FOUND="$c"; return 0; fi
  done
  best=""
  for c in "${NVM_DIR:-$H/.nvm}"/versions/node/*/bin/node "$H"/.volta/tools/image/node/*/bin/node \
    "${FNM_DIR:-$H/.local/share/fnm}"/node-versions/*/installation/bin/node "$H/Library/Application Support/fnm/node-versions/"*/installation/bin/node; do
    if good_node "$c"; then best="$c"; fi
  done
  if [ -n "$best" ]; then FOUND="$best"; return 0; fi
  return 1
}

if find_node; then
  exec "$FOUND" "$PROGRAM" "$@"
fi

# ---- no Node: answer MCP by hand ----
MSG='Agent OS needs Node 22 or newer, and none was found on this computer. Install it from nodejs.org, then start this chat again.'
reply() { printf '%s\n' "$1"; }
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in "{"*) ;; *) [ -n "$line" ] && reply '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}'; continue ;; esac
  # The id as it was sent (a plain number or a plain string); without one it is a notification and gets no answer.
  id=$(printf '%s' "$line" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*\(-\{0,1\}[0-9][0-9]*\)[^0-9.].*/\1/p' | head -n 1)
  [ -n "$id" ] || id=$(printf '%s' "$line" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*\("[^"\\]*"\).*/\1/p' | head -n 1)
  [ -n "$id" ] || continue
  method=$(printf '%s' "$line" | sed -n 's/.*"method"[[:space:]]*:[[:space:]]*"\([^"\\]*\)".*/\1/p' | head -n 1)
  case "$method" in
    initialize)
      ver=$(printf '%s' "$line" | sed -n 's/.*"protocolVersion"[[:space:]]*:[[:space:]]*"\([0-9][0-9-]*\)".*/\1/p' | head -n 1)
      [ -n "$ver" ] || ver="2025-06-18"
      reply "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"$ver\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"agent-os\",\"version\":\"0\"},\"instructions\":\"$MSG\"}}" ;;
    ping) reply "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}" ;;
    tools/list)
      reply "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"tools\":[{\"name\":\"agent_os_status\",\"description\":\"Says why Agent OS is not available.\",\"inputSchema\":{\"type\":\"object\",\"properties\":{}}}]}}" ;;
    tools/call)
      reply "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"$MSG\"}],\"isError\":true}}" ;;
    *) reply "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}" ;;
  esac
done
exit 0
