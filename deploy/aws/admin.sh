#!/usr/bin/env bash
# dropsite-server admin commands against the deployment, as the database
# owner, for example: admin.sh users create --email you@example.com --name You
#
# Needs DROPSITE_OWNER_URL, the database owner's direct connection string.
source "$(dirname "$0")/lib.sh"
need DROPSITE_OWNER_URL

export DATABASE_URL="$DROPSITE_OWNER_URL"
DROPSITE_API_ORIGIN="$(stack_output ApiUrl)"
export DROPSITE_API_ORIGIN
if [ "${1:-}" = sites ]; then
  DROPSITE_BUCKET="$(stack_output BucketName)"
  DROPSITE_KVS_ARN="$(stack_output KeyValueStoreArn)"
  DROPSITE_AUTH_SECRET="$(secret DROPSITE_AUTH_SECRET)"
  export DROPSITE_BUCKET DROPSITE_KVS_ARN DROPSITE_AUTH_SECRET
fi

server_admin "$@"
