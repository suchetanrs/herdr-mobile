#!/usr/bin/env bash
# Stops, disables and removes the herdr-mobile systemd --user service. Idempotent. Keeps the token
# (~/.config/herdr-mobile) and leaves linger as it is.
set -euo pipefail
UNIT_NAME=herdr-mobile.service
target="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT_NAME"
systemctl --user disable --now "$UNIT_NAME" >/dev/null 2>&1 || true
if [[ -f "$target" ]]; then
  rm -f "$target"
  echo "removed $target"
else
  echo "not installed"
fi
# herdr-core.service: disable only (never stop: stopping it is harmless, but the core keeps running either way).
core="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/herdr-core.service"
if [[ -f "$core" ]]; then
  systemctl --user disable herdr-core.service >/dev/null 2>&1 || true
  rm -f "$core"
  echo "removed $core (herdr-core itself keeps running)"
fi
systemctl --user daemon-reload
systemctl --user reset-failed "$UNIT_NAME" >/dev/null 2>&1 || true
