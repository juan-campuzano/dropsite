#!/bin/sh
# M2-DOCKER-003: a milestone 1 database and sites volume keep working under the
# milestone 2 image (spec/milestone-2/docker.md#migration-from-milestone-1).
# Builds the milestone 1 image from M1_REF, fills its volumes with two users,
# their tokens and a deployed site, then starts the current image on the same
# volumes and checks them. Run from the repository root after `pnpm install`
# and `docker compose -f deploy/docker/compose.yaml build`, with
# deploy/docker/.env in place:
#   sh deploy/docker/upgrade-test.sh
# Uses its own Compose project and port, so it can run beside the main setup.
set -eu

repo=$(cd "$(dirname "$0")/../.." && pwd)
m1_ref=${M1_REF:-f6e52eeab1c5665f834fe382b6afbb1787e682ca}
port=${UPGRADE_HTTP_PORT:-8090}
project=dropsite-upgrade
api="http://api.localhost:$port"
cli="node $repo/packages/cli/dist/bin.js"
export XDG_CONFIG_HOME="$(mktemp -d)" DROPSITE_CREDENTIAL_STORE=file
export DROPSITE_HTTP_PORT="$port" DROPSITE_API_ORIGIN="$api"
work=$(mktemp -d)
m1="$work/m1"

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; $now logs --tail 50 >&2 || true; exit 1; }
cleanup() {
	$compose_m2 down -v >/dev/null 2>&1 || true
	git -C "$repo" worktree remove --force "$m1" >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_healthy() {
	i=0
	while [ "$i" -lt 90 ]; do
		[ "$(curl -s -o /dev/null -w '%{http_code}' "$api/healthz" || true)" = "200" ] && return 0
		i=$((i + 1))
		sleep 1
	done
	return 1
}

[ -f "$repo/packages/cli/dist/bin.js" ] || (cd "$repo" && pnpm --filter dropsite build)

step "Build the milestone 1 image from $m1_ref"
git -C "$repo" cat-file -e "$m1_ref^{commit}" 2>/dev/null || git -C "$repo" fetch --quiet origin "$m1_ref"
git -C "$repo" worktree add --quiet --detach "$m1" "$m1_ref"
docker build --quiet -f "$m1/deploy/docker/server.Dockerfile" -t dropsite-server:m1 "$m1" >/dev/null
cp "$repo/deploy/docker/.env" "$m1/deploy/docker/.env"
printf 'services:\n  server:\n    image: dropsite-server:m1\n' > "$work/m1-image.yaml"
compose_m1="docker compose -p $project --project-directory $m1/deploy/docker -f $m1/deploy/docker/compose.yaml -f $work/m1-image.yaml"
compose_m2="docker compose -p $project --project-directory $repo/deploy/docker -f $repo/deploy/docker/compose.yaml"
now=$compose_m1

step "Milestone 1: two users with tokens and a deployed site"
$compose_m1 up -d --wait --wait-timeout 120
wait_healthy || fail "the milestone 1 server did not become healthy"
ids=""
tokens=""
for name in ana ben; do
	id=$($compose_m1 exec -T server dropsite-server users create --email "$name@example.com" --name "$name" 2>/dev/null | tr -d '\r')
	token=$($compose_m1 exec -T server dropsite-server tokens create --email "$name@example.com" --label upgrade 2>/dev/null | tr -d '\r')
	ids="$ids $id"
	tokens="$tokens $token"
done
ana_token=$(echo "$tokens" | awk '{print $1}')
echo "$ana_token" | $cli login --with-token --api-url "$api/v1" >/dev/null 2>&1
folder=$(mktemp -d)
printf '<h1>from milestone 1</h1>\n' > "$folder/index.html"
url=$($cli deploy "$folder" --site m1-site)
[ "$(curl -s "$url")" = "<h1>from milestone 1</h1>" ] || fail "milestone 1 did not serve the site"

step "M2-DOCKER-003 the milestone 2 image on the milestone 1 volumes"
$compose_m1 down
now=$compose_m2
$compose_m2 up -d --wait --wait-timeout 120
wait_healthy || fail "the milestone 2 server did not become healthy on milestone 1 volumes"
users=$($compose_m2 exec -T server dropsite-server users list | tr -d '\r')
i=0
for id in $ids; do
	i=$((i + 1))
	token=$(echo "$tokens" | awk -v n="$i" '{print $n}')
	echo "$users" | grep -E "^$id +[^ ]+ +[^ ]+ +yes +yes" >/dev/null || fail "user $id is not a verified publisher: $users"
	me=$(curl -s -H "Authorization: Bearer $token" "$api/v1/me")
	echo "$me" | grep -q "\"id\":\"$id\"" || fail "the token of $id does not work: $me"
done
visibility=$(curl -s -H "Authorization: Bearer $ana_token" "$api/v1/sites/m1-site")
echo "$visibility" | grep -q '"visibility":"public"' || fail "m1-site is not public: $visibility"
[ "$(curl -s "$url")" = "<h1>from milestone 1</h1>" ] || fail "m1-site is not served without a session"
$compose_m2 exec -T server test -f /srv/sites/m1-site/public || fail "m1-site has no public marker"

step "The milestone 1 setup upgraded cleanly"
