#!/usr/bin/env bash
# Creates what the deployment needs before the stacks: the secrets in SSM
# Parameter Store, the migrated database and the API's database role. Safe to
# run again; existing secrets are kept.
#
# Needs DROPSITE_OWNER_URL, the database owner's direct connection string.
source "$(dirname "$0")/lib.sh"
need DROPSITE_OWNER_URL

random() { openssl rand -hex 32; }

keep_secret DROPSITE_AUTH_SECRET "$(random)"
keep_secret DROPSITE_UPLOAD_SECRET "$(random)"
keep_secret DROPSITE_ORIGIN_SECRET "$(random)"

# The API connects as dropsite_app through Neon's pooled endpoint.
if ! has_secret DATABASE_URL; then
  pooled="$(APP_PASSWORD="$(random)" node -e '
    const url = new URL(process.env.DROPSITE_OWNER_URL);
    const [first, ...rest] = url.hostname.split(".");
    const pooler = first.endsWith("-pooler") ? first : `${first}-pooler`;
    url.hostname = [pooler, ...rest].join(".");
    url.username = "dropsite_app";
    url.password = process.env.APP_PASSWORD;
    url.searchParams.set("sslmode", "verify-full");
    process.stdout.write(url.toString());
  ')"
  keep_secret DATABASE_URL "$pooled"
fi

password="$(DATABASE_URL="$(secret DATABASE_URL)" node -e '
  process.stdout.write(decodeURIComponent(new URL(process.env.DATABASE_URL).password));
')"
DATABASE_URL="$DROPSITE_OWNER_URL" server_admin migrate
DATABASE_URL="$DROPSITE_OWNER_URL" DROPSITE_APP_PASSWORD="$password" \
  server_admin setup-role
