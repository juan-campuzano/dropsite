#!/bin/sh
# Runs the conformance suite (packages/conformance) against the Docker setup,
# once per settings profile. Run from anywhere after `pnpm install`, with
# deploy/docker/.env in place and the stack running (docker compose up -d).
# The SDK criteria run in Chromium with CONFORMANCE_BROWSER=1, after
# `pnpm --filter @dropsite/conformance exec playwright-core install chromium`.
#   sh deploy/docker/conformance.sh [profile...]
set -eu

repo=$(cd "$(dirname "$0")/../.." && pwd)
compose="docker compose --project-directory $repo/deploy/docker -f $repo/deploy/docker/compose.yaml"
profiles=${*:-"default tight many-claims short-tokens"}

[ -f "$repo/packages/cli/dist/bin.js" ] || (cd "$repo" && pnpm --filter dropsite build)

for profile in $profiles; do
	printf '\n== Conformance profile: %s\n' "$profile"
	# The settings of each profile; keep in step with packages/conformance/src/profiles.ts.
	unset DROPSITE_NAME_COOLDOWN_DAYS DROPSITE_DEPLOY_TTL_SECONDS DROPSITE_RATE_DEPLOYS_PER_HOUR \
		DROPSITE_RATE_CLAIMS_PER_HOUR DROPSITE_MAX_FILE_BYTES DROPSITE_SITE_TOKEN_SECONDS
	export DROPSITE_RESERVED_NAMES=medium
	case "$profile" in
		default) ;;
		tight)
			export DROPSITE_NAME_COOLDOWN_DAYS=0 DROPSITE_DEPLOY_TTL_SECONDS=5 \
				DROPSITE_RATE_DEPLOYS_PER_HOUR=3 DROPSITE_RATE_CLAIMS_PER_HOUR=2 DROPSITE_MAX_FILE_BYTES=1024
			;;
		many-claims) export DROPSITE_RATE_CLAIMS_PER_HOUR=100 ;;
		short-tokens) export DROPSITE_SITE_TOKEN_SECONDS=20 ;;
		*) echo "unknown profile $profile" >&2; exit 2 ;;
	esac
	$compose up -d --force-recreate --wait --wait-timeout 120 server caddy
	CONFORMANCE_PROFILE="$profile" pnpm --dir "$repo" --filter @dropsite/conformance conformance
done
