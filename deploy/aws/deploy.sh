#!/usr/bin/env bash
# Builds and deploys dropsite (spec/milestone-3/deploy.md#deploy-and-upgrade).
#
#   deploy.sh dns    the zone of the apps domain alone, before delegating it
#   deploy.sh        everything, for a first install or an upgrade
#
# Needs DROPSITE_APPS_DOMAIN, DROPSITE_API_HOST and DROPSITE_BUDGET_EMAIL, and
# for a full deploy DROPSITE_OWNER_URL. DROPSITE_CONCURRENCY sets the most API
# instances at once (10, or "none" to reserve nothing), and DROPSITE_SETTINGS other settings of the API, as
# JSON: {"DROPSITE_SIGNUP":"open"}.
source "$(dirname "$0")/lib.sh"
need DROPSITE_APPS_DOMAIN DROPSITE_API_HOST DROPSITE_BUDGET_EMAIL

context=(
  -c "appsDomain=$DROPSITE_APPS_DOMAIN"
  -c "apiHost=$DROPSITE_API_HOST"
  -c "budgetEmail=$DROPSITE_BUDGET_EMAIL"
  -c "concurrency=${DROPSITE_CONCURRENCY:-10}"
  -c "settings=${DROPSITE_SETTINGS:-{\}}"
)

cdk() {
  (cd "$here" && pnpm exec cdk "$@" "${context[@]}")
}

pnpm --dir "$root" install --frozen-lockfile
pnpm --dir "$root" --filter @dropsite/sdk build

if [ "${1:-}" = dns ]; then
  cdk deploy Dns
  exit 0
fi

need DROPSITE_OWNER_URL
"$here/setup.sh"
cdk deploy Dns Dropsite \
  --parameters "Dropsite:OriginSecret=$(secret DROPSITE_ORIGIN_SECRET)"
"$here/admin.sh" sites sync

echo
echo "API:   $(stack_output ApiUrl)"
echo "Sites: $(stack_output SitesUrl)"
echo "Point $DROPSITE_API_HOST (CNAME) at $(stack_output ApiDistributionDomain)"
