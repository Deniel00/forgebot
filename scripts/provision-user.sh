#!/usr/bin/env bash
set -euo pipefail

UID_TARGET="${FORGEBOT_UID:-1500}"
GID_TARGET="${FORGEBOT_GID:-1500}"
MCP_UID_TARGET="${FORGEBOT_MCP_UID:-1501}"
SHARED_MOUNT="${FORGEBOT_SHARED_MOUNT:-}"
AGENT_UID_TARGET="${FORGEBOT_AGENT_UID:-1502}"
WORKER_GID_TARGET="${FORGEBOT_WORKER_GID:-1503}"

if getent group forgebot >/dev/null 2>&1; then
  CURRENT_GID="$(getent group forgebot | cut -d: -f3)"
  if [ "$CURRENT_GID" != "$GID_TARGET" ]; then
    groupmod -g "$GID_TARGET" forgebot
  fi
else
  groupadd -g "$GID_TARGET" forgebot
fi

if id -u forgebot >/dev/null 2>&1; then
  CURRENT_UID="$(id -u forgebot)"
  if [ "$CURRENT_UID" != "$UID_TARGET" ]; then
    usermod -u "$UID_TARGET" -g "$GID_TARGET" forgebot
  fi
else
  useradd -r -u "$UID_TARGET" -g "$GID_TARGET" -s /usr/sbin/nologin -d /var/lib/forgebot -m forgebot
fi

# Dedicated unprivileged identity for the MCP gateway (not shared with the worker/agent).
if id -u forgebot-mcp >/dev/null 2>&1; then
  CURRENT_MCP_UID="$(id -u forgebot-mcp)"
  if [ "$CURRENT_MCP_UID" != "$MCP_UID_TARGET" ]; then
    usermod -u "$MCP_UID_TARGET" -g "$GID_TARGET" forgebot-mcp
  fi
else
  useradd -r -u "$MCP_UID_TARGET" -g "$GID_TARGET" -s /usr/sbin/nologin \
    -d /var/lib/forgebot-mcp-gateway -m forgebot-mcp
fi
usermod -g "$GID_TARGET" forgebot-mcp

# Dedicated group for the worker<->gateway control socket. The agent identity
# must not be a member of this group, so it cannot reach the control socket.
if getent group forgebot-worker >/dev/null 2>&1; then
  CURRENT_WGID="$(getent group forgebot-worker | cut -d: -f3)"
  if [ "$CURRENT_WGID" != "$WORKER_GID_TARGET" ]; then
    groupmod -g "$WORKER_GID_TARGET" forgebot-worker
  fi
else
  groupadd -g "$WORKER_GID_TARGET" forgebot-worker
fi
usermod -aG forgebot-worker forgebot
usermod -aG forgebot-worker forgebot-mcp

# Restricted identity for spawned AI agents (no control token, no control socket access).
if id -u forgebot-agent >/dev/null 2>&1; then
  CURRENT_AGENT_UID="$(id -u forgebot-agent)"
  if [ "$CURRENT_AGENT_UID" != "$AGENT_UID_TARGET" ]; then
    usermod -u "$AGENT_UID_TARGET" -g "$GID_TARGET" forgebot-agent
  fi
else
  useradd -r -u "$AGENT_UID_TARGET" -g "$GID_TARGET" -s /usr/sbin/nologin \
    -d /var/lib/forgebot/profiles/agent -m forgebot-agent
fi
usermod -g "$GID_TARGET" forgebot-agent

mkdir -p /opt/forgebot \
  /var/lib/forgebot/mirrors \
  /var/lib/forgebot/worktrees \
  /var/lib/forgebot/runs \
  /var/lib/forgebot/locks \
  /etc/forgebot/profiles \
  /etc/forgebot/mcp-gateway \
  /var/lib/forgebot-mcp-gateway \
  /run/forgebot-mcp-gateway
chown -R "${UID_TARGET}:${GID_TARGET}" /opt/forgebot /var/lib/forgebot /etc/forgebot
chown -R "${MCP_UID_TARGET}:${GID_TARGET}" /var/lib/forgebot-mcp-gateway
chmod 0700 /var/lib/forgebot-mcp-gateway
chown "${MCP_UID_TARGET}:${GID_TARGET}" /run/forgebot-mcp-gateway
chmod 0750 /run/forgebot-mcp-gateway
chown -R "${MCP_UID_TARGET}:${GID_TARGET}" /etc/forgebot/mcp-gateway
chmod 0750 /etc/forgebot/mcp-gateway

# Gatewaynek (forgebot-mcp) írási/olvasási hozzáférés kell a workspace-ekhez
# az artifact pull/push miatt; a munkamenetek és az audit a saját state dirjében vannak.
chgrp -R "${GID_TARGET}" /var/lib/forgebot/worktrees /var/lib/forgebot/profiles 2>/dev/null || true
chmod -R g+rwX /var/lib/forgebot/worktrees /var/lib/forgebot/profiles 2>/dev/null || true

if [ -n "$SHARED_MOUNT" ]; then
  mkdir -p "$SHARED_MOUNT"
  chown "${UID_TARGET}:${GID_TARGET}" "$SHARED_MOUNT"
fi

echo "forgebot user ready with UID=${UID_TARGET} GID=${GID_TARGET}; forgebot-mcp UID=${MCP_UID_TARGET}; forgebot-agent UID=${AGENT_UID_TARGET}"
