#!/usr/bin/env bash
# Runs the conformance suite (packages/conformance) against the deployment,
# once per settings profile (spec/milestone-3/acceptance.md). It creates test
# users and sites, so run it before the instance holds real data.
#
#   conformance.sh [profile...]
#
# Needs DROPSITE_APPS_DOMAIN and DROPSITE_OWNER_URL, the `jq` command, and
# `pnpm install` done. The `live` profile also needs NEON_API_KEY and
# NEON_PROJECT_ID. CONFORMANCE_BROWSER=1 runs the SDK criteria in Chromium.
source "$(dirname "$0")/lib.sh"
need DROPSITE_APPS_DOMAIN DROPSITE_OWNER_URL

profiles=${*:-"default tight many-claims short-tokens small publishing closed live limits"}

export CONFORMANCE_TARGET=aws
CONFORMANCE_API_URL="$(stack_output ApiUrl)/v1"
CONFORMANCE_APPS="$DROPSITE_APPS_DOMAIN"
CONFORMANCE_ADMIN="\"$here/admin.sh\""
CONFORMANCE_AWS_FUNCTION="$(stack_output ApiFunctionName)"
CONFORMANCE_AWS_BUCKET="$(stack_output BucketName)"
export CONFORMANCE_API_URL CONFORMANCE_APPS CONFORMANCE_ADMIN \
  CONFORMANCE_AWS_FUNCTION CONFORMANCE_AWS_BUCKET

# The settings the profiles change; keep in step with
# packages/conformance/src/profiles.ts.
managed='["DROPSITE_RESERVED_NAMES","DROPSITE_NAME_COOLDOWN_DAYS","DROPSITE_DEPLOY_TTL_SECONDS",
  "DROPSITE_RATE_DEPLOYS_PER_HOUR","DROPSITE_RATE_CLAIMS_PER_HOUR","DROPSITE_MAX_FILE_BYTES",
  "DROPSITE_SITE_TOKEN_SECONDS","DROPSITE_MAX_DOCUMENTS_PER_SITE",
  "DROPSITE_MAX_COLLECTIONS_PER_SITE","DROPSITE_RATE_WRITES_PER_MINUTE",
  "DROPSITE_MAX_SITE_UPLOAD_BYTES","DROPSITE_PUBLISHERS","DROPSITE_MAX_FILES_PER_SITE",
  "DROPSITE_SIGNUP"]'

original="$(aws lambda get-function-configuration \
  --function-name "$CONFORMANCE_AWS_FUNCTION" \
  --query Environment.Variables --output json)"

reserved="$(aws lambda get-function-concurrency \
  --function-name "$CONFORMANCE_AWS_FUNCTION" \
  --query ReservedConcurrentExecutions --output text)"

# Waits until no update of the function is in progress.
settled() {
  aws lambda wait function-updated-v2 \
    --function-name "$CONFORMANCE_AWS_FUNCTION"
}

# Replaces the function's environment and waits for it to take effect.
set_environment() {
  settled
  aws lambda update-function-configuration \
    --function-name "$CONFORMANCE_AWS_FUNCTION" \
    --environment "$(jq -cn --argjson v "$1" '{Variables: $v}')" >/dev/null
  settled
}

# The live profile sets the concurrency to 0 for a moment: put it back even if
# the run was interrupted there.
restore_concurrency() {
  if [[ "$reserved" =~ ^[0-9]+$ ]]; then
    aws lambda put-function-concurrency \
      --function-name "$CONFORMANCE_AWS_FUNCTION" \
      --reserved-concurrent-executions "$reserved" >/dev/null
  else
    aws lambda delete-function-concurrency \
      --function-name "$CONFORMANCE_AWS_FUNCTION"
  fi
}

# Each restore runs even if the other fails.
restore() {
  local failed=0
  restore_concurrency || failed=1
  set_environment "$original" || failed=1
  if [ "$failed" = 1 ]; then
    echo "Could not restore the API function: run ./deploy.sh and check its concurrency." >&2
    exit 1
  fi
}
trap restore EXIT

[ -f "$root/packages/cli/dist/bin.js" ] || pnpm --dir "$root" --filter dropsite build

for profile in $profiles; do
  printf '\n== Conformance profile: %s\n' "$profile"
  settings='{"DROPSITE_RESERVED_NAMES":"medium"}'
  case "$profile" in
    default | live | limits) ;;
    tight)
      settings='{"DROPSITE_RESERVED_NAMES":"medium","DROPSITE_NAME_COOLDOWN_DAYS":"0",
        "DROPSITE_DEPLOY_TTL_SECONDS":"5","DROPSITE_RATE_DEPLOYS_PER_HOUR":"3",
        "DROPSITE_RATE_CLAIMS_PER_HOUR":"2","DROPSITE_MAX_FILE_BYTES":"1024"}'
      ;;
    many-claims) settings='{"DROPSITE_RESERVED_NAMES":"medium","DROPSITE_RATE_CLAIMS_PER_HOUR":"100"}' ;;
    short-tokens) settings='{"DROPSITE_RESERVED_NAMES":"medium","DROPSITE_SITE_TOKEN_SECONDS":"20"}' ;;
    small)
      settings='{"DROPSITE_RESERVED_NAMES":"medium","DROPSITE_MAX_DOCUMENTS_PER_SITE":"5",
        "DROPSITE_MAX_COLLECTIONS_PER_SITE":"2","DROPSITE_RATE_WRITES_PER_MINUTE":"5",
        "DROPSITE_MAX_SITE_UPLOAD_BYTES":"1000"}'
      ;;
    publishing)
      settings='{"DROPSITE_RESERVED_NAMES":"medium","DROPSITE_PUBLISHERS":"all",
        "DROPSITE_MAX_FILES_PER_SITE":"1"}'
      ;;
    closed) settings='{"DROPSITE_RESERVED_NAMES":"medium","DROPSITE_SIGNUP":"closed"}' ;;
    *)
      echo "unknown profile $profile" >&2
      exit 2
      ;;
  esac
  set_environment "$(jq -cn --argjson base "$original" --argjson managed "$managed" \
    --argjson settings "$settings" \
    '($base | with_entries(select(.key as $k | $managed | index($k) | not))) + $settings')"
  CONFORMANCE_PROFILE="$profile" pnpm --dir "$root" \
    --filter @dropsite/conformance conformance
done
