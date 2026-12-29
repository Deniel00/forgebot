#!/usr/bin/env bash
set -euo pipefail

UID_TARGET="${FORGEBOT_UID:-1500}"
GID_TARGET="${FORGEBOT_GID:-1500}"
SHARED_MOUNT="${FORGEBOT_SHARED_MOUNT:-}"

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

mkdir -p /opt/forgebot /var/lib/forgebot/mirrors /var/lib/forgebot/worktrees /var/lib/forgebot/runs /var/lib/forgebot/locks /etc/forgebot/profiles
chown -R "${UID_TARGET}:${GID_TARGET}" /opt/forgebot /var/lib/forgebot /etc/forgebot

if [ -n "$SHARED_MOUNT" ]; then
  mkdir -p "$SHARED_MOUNT"
  chown "${UID_TARGET}:${GID_TARGET}" "$SHARED_MOUNT"
fi

echo "forgebot user ready with UID=${UID_TARGET} GID=${GID_TARGET}"
