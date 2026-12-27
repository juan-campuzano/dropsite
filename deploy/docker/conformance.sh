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
profiles=${*:-"default tight many-claims short-tokens small publishing closed ai-off ai-budget limits"}

[ -f "$repo/packages/cli/dist/bin.js" ] || (cd "$repo" && pnpm --filter dropsite build)

for profile in $profiles; do
	printf '\n== Conformance profile: %s\n' "$profile"
	# The settings of each profile; keep in step with packages/conformance/src/profiles.ts.
	unset DROPSITE_NAME_COOLDOWN_DAYS DROPSITE_DEPLOY_TTL_SECONDS DROPSITE_RATE_DEPLOYS_PER_HOUR \
		DROPSITE_RATE_CLAIMS_PER_HOUR DROPSITE_MAX_FILE_BYTES DROPSITE_SITE_TOKEN_SECONDS \
		DROPSITE_MAX_DOCUMENTS_PER_SITE DROPSITE_MAX_COLLECTIONS_PER_SITE DROPSITE_RATE_WRITES_PER_MINUTE \
		DROPSITE_MAX_SITE_UPLOAD_BYTES DROPSITE_PUBLISHERS DROPSITE_MAX_FILES_PER_SITE DROPSITE_SIGNUP
	export DROPSITE_RESERVED_NAMES=medium
	# A fake server (the Compose "test-ai" profile) stands in for the model.
	export DROPSITE_AI_PROVIDER=openai-compatible DROPSITE_AI_MODEL=fake-model \
		DROPSITE_AI_BASE_URL=http://fake-ai:8090/v1
	# Email goes to Mailpit (the Compose "mail" profile) for M2-ACCT-007 and 008.
	export DROPSITE_SMTP_URL=smtp://mailpit:1025 DROPSITE_MAIL_FROM=dropsite@example.com
	case "$profile" in
		default) ;;
		tight)
			export DROPSITE_NAME_COOLDOWN_DAYS=0 DROPSITE_DEPLOY_TTL_SECONDS=5 \
				DROPSITE_RATE_DEPLOYS_PER_HOUR=3 DROPSITE_RATE_CLAIMS_PER_HOUR=2 DROPSITE_MAX_FILE_BYTES=1024
			;;
		many-claims) export DROPSITE_RATE_CLAIMS_PER_HOUR=100 ;;
		short-tokens) export DROPSITE_SITE_TOKEN_SECONDS=20 ;;
		small)
			export DROPSITE_MAX_DOCUMENTS_PER_SITE=5 DROPSITE_MAX_COLLECTIONS_PER_SITE=2 \
				DROPSITE_RATE_WRITES_PER_MINUTE=5 DROPSITE_MAX_SITE_UPLOAD_BYTES=1000
			;;
		publishing) export DROPSITE_PUBLISHERS=all DROPSITE_MAX_FILES_PER_SITE=1 ;;
		closed) export DROPSITE_SIGNUP=closed ;;
		ai-off) export DROPSITE_AI_PROVIDER= ;;
		ai-budget | limits) ;;
		*) echo "unknown profile $profile" >&2; exit 2 ;;
	esac
	$compose --profile mail --profile test-ai up -d --force-recreate --wait --wait-timeout 120 server caddy mailpit fake-ai
	CONFORMANCE_PROFILE="$profile" CONFORMANCE_MAILPIT="${CONFORMANCE_MAILPIT:-http://127.0.0.1:8025}" pnpm --dir "$repo" --filter @dropsite/conformance conformance
done
