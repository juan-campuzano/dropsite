#!/usr/bin/env bash
# Dumps the database to the current folder. Neon's Free plan restores only the
# last 6 hours, so run it before every upgrade.
#
# Needs DROPSITE_OWNER_URL and pg_dump of the database's major version.
source "$(dirname "$0")/lib.sh"
need DROPSITE_OWNER_URL

file="dropsite-$(date +%Y%m%d-%H%M%S).dump"
umask 077
pg_dump --format=custom --file="$file" "$DROPSITE_OWNER_URL"
echo "Wrote $file"
