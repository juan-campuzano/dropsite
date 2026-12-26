#!/bin/sh
# End-to-end check of the Docker setup (M1-DOCKER-001 to 005, M2-DOCKER-004
# and 006). Run from the
# repository root after `pnpm install`, with deploy/docker/.env in place:
#   sh deploy/docker/smoke-test.sh
# Needs docker compose, curl and node. *.localhost names must resolve to
# 127.0.0.1 (browsers and curl do this; on some systems Node needs /etc/hosts).
set -eu

repo=$(cd "$(dirname "$0")/../.." && pwd)
compose="docker compose --project-directory $repo/deploy/docker -f $repo/deploy/docker/compose.yaml"
api="http://api.localhost:8080"
cli="node $repo/packages/cli/dist/bin.js"
export XDG_CONFIG_HOME="$(mktemp -d)"
site="smoke-$(date +%s)"
private_site="smoke-private-$(date +%s)"

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; $compose logs --tail 50 >&2 || true; exit 1; }

wait_healthy() {
	i=0
	while [ "$i" -lt "$1" ]; do
		code=$(curl -s -o /dev/null -w '%{http_code}' "$api/healthz" || true)
		[ "$code" = "200" ] && return 0
		i=$((i + 1))
		sleep 1
	done
	return 1
}

[ -f "$repo/packages/cli/dist/bin.js" ] || (cd "$repo" && pnpm --filter dropsite build)

step "M1-DOCKER-001 docker compose up, then /healthz answers 200 within 60 seconds"
$compose up -d --wait --wait-timeout 120 postgres
start=$(date +%s)
$compose up -d
wait_healthy 60 || fail "/healthz did not answer 200 within 60 seconds"
echo "healthy after $(($(date +%s) - start)) seconds"

step "M1-DOCKER-002 first run: user, token, login, deploy, then the site is served"
$compose exec -T server dropsite-server users create --email smoke@example.com --name Smoke >/dev/null 2>&1 || true
token=$($compose exec -T server dropsite-server tokens create --email smoke@example.com --label smoke 2>/dev/null | tr -d '\r')
echo "$token" | grep -Eq '^ds_pat_[A-Za-z0-9_-]{43}$' || fail "tokens create printed no token"
echo "$token" | $cli login --with-token --api-url "$api/v1"
folder=$(mktemp -d)
printf '<h1>%s</h1>\n' "$site" > "$folder/index.html"
url=$($cli deploy "$folder" --site "$site")
[ "$url" = "http://$site.apps.localhost:8080/" ] || fail "deploy printed '$url'"
# New sites are private (milestone 2); this one is checked as a public site.
curl -sf -X PATCH -H "Authorization: Bearer $token" -H "Content-Type: application/json" \
	-d '{"visibility":"public"}' "$api/v1/sites/$site" >/dev/null || fail "could not make $site public"
body=$(curl -s "$url")
[ "$body" = "<h1>$site</h1>" ] || fail "the site served '$body'"
echo "served $url"

step "A private site redirects visitors without a session to sign in"
private_url=$($cli deploy "$folder" --site "$private_site")
code=$(curl -s -o /dev/null -w '%{http_code}' "$private_url")
[ "$code" = "302" ] || fail "the private site answered $code without a session"
location=$(curl -s -o /dev/null -w '%{redirect_url}' "$private_url")
[ "$location" = "${private_url}_ds/login?return=%2F" ] || fail "the private site redirected to '$location'"

step "M2-DOCKER-004 the edge-check port is not published, and the API host does not serve it"
if $compose port server 3001 >/dev/null 2>&1; then fail "the edge-check port is published"; fi
code=$(curl -s -o /dev/null -w '%{http_code}' "$api/edge-check")
[ "$code" = "404" ] || fail "the API host answered $code for /edge-check"

step "M1-DOCKER-004 down and up with volumes kept: sites, users and tokens still work"
$compose down
$compose up -d
wait_healthy 60 || fail "/healthz did not come back after a restart"
$cli ls | grep -q "^$site " || fail "the site is missing after a restart"
[ "$(curl -s "$url")" = "<h1>$site</h1>" ] || fail "the site is not served after a restart"

step "M1-DOCKER-005 Postgres stopped: /healthz answers 503 and sites are still served"
$compose stop postgres
code=$(curl -s -o /dev/null -w '%{http_code}' "$api/healthz")
[ "$code" = "503" ] || fail "/healthz answered $code with Postgres stopped"
[ "$(curl -s "$url")" = "<h1>$site</h1>" ] || fail "the site is not served with Postgres stopped"
echo "M2-DOCKER-006 a private site answers 503 with Postgres stopped"
code=$(curl -s -o /dev/null -w '%{http_code}' "$private_url")
[ "$code" = "503" ] || fail "the private site answered $code with Postgres stopped"
$compose start postgres
wait_healthy 60 || fail "/healthz did not recover after Postgres came back"

step "M1-EDGE-016 server stopped: sites are still served"
$compose stop server
[ "$(curl -s "$url")" = "<h1>$site</h1>" ] || fail "the site is not served with the server stopped"
$compose start server
wait_healthy 60 || fail "/healthz did not recover after the server came back"

step "M1-DOCKER-003 a missing or short DROPSITE_UPLOAD_SECRET stops the server, naming it"
for secret in "" "too-short"; do
	set +e
	out=$($compose run --rm --no-deps -e DROPSITE_UPLOAD_SECRET="$secret" server 2>&1)
	status=$?
	set -e
	[ "$status" -ne 0 ] || fail "the server started with DROPSITE_UPLOAD_SECRET='$secret'"
	echo "$out" | grep -q DROPSITE_UPLOAD_SECRET || fail "the error does not name DROPSITE_UPLOAD_SECRET: $out"
done

step "All Docker checks passed"
