#!/bin/sh
# Runs dropsite_client's tests against the Docker setup: makes a publisher
# account with a token, and a small zip, then runs `dart test`. Run with the
# stack up (deploy/docker) and `dart pub get` done.
set -eu

package=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$package/../.." && pwd)
compose="docker compose --project-directory $repo/deploy/docker -f $repo/deploy/docker/compose.yaml"
admin() { $compose exec -T server dropsite-server "$@"; }

email="dart-$(date +%s)@example.com"
printf 'dart-%s\n' "$(date +%s%N)" | admin users create --email "$email" --name Dart --password-stdin >/dev/null
admin users verify-email --email "$email" >/dev/null
admin users allow-publish --email "$email" >/dev/null
token=$(admin tokens create --email "$email" --label dart-test)

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/site/css"
printf '<h1>dart</h1>' >"$work/site/index.html"
printf 'h1{}' >"$work/site/css/a.css"
(cd "$work" && zip -qr site.zip site)

DROPSITE_TEST_URL="${DROPSITE_TEST_URL:-http://api.localhost:8080}" \
	DROPSITE_TEST_TOKEN="$token" \
	DROPSITE_TEST_ZIP="$work/site.zip" \
	sh -c "cd '$package' && dart test"
