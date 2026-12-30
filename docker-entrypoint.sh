#!/bin/sh
# Runs the web as an unprivileged user. 99:100 is nobody:users, the usual owner in Unraid.
set -e

PUID="${PUID:-99}"
PGID="${PGID:-100}"

mkdir -p "$DATA_DIR"
chown -R "$PUID:$PGID" "$DATA_DIR"
exec setpriv --no-new-privs --reuid="$PUID" --regid="$PGID" --clear-groups "$@"
