#!/usr/bin/env bash
# After the teardown steps of README.md, lists what is left of the app on AWS
# and fails if anything billable is. Neon is checked by hand.
source "$(dirname "$0")/lib.sh"

left=0
step() { printf '\n== %s\n' "$*"; }
none() {
  local what=$1 found
  found=$("${@:2}" | grep -v '^None$' || true)
  if [ -n "$found" ]; then
    printf 'LEFT %s: %s\n' "$what" "$found" >&2
    left=1
  else
    printf 'no %s\n' "$what"
  fi
}

step "M3-DEPLOY-003 no billable resource of the app remains on AWS"
none stacks aws cloudformation describe-stacks --output text \
  --query "Stacks[?StackName=='Dropsite' || StackName=='Dns'].StackName"
none buckets aws s3api list-buckets --output text \
  --query "Buckets[?starts_with(Name, 'dropsite-')].Name"
none functions aws lambda list-functions --output text \
  --query "Functions[?starts_with(FunctionName, 'Dropsite-')].FunctionName"
none "log groups" aws logs describe-log-groups --log-group-name-prefix Dropsite \
  --output text --query "logGroups[].logGroupName"
none parameters aws ssm get-parameters-by-path --path "$prefix" --output text \
  --query "Parameters[].Name"
none "key value stores" aws cloudfront list-key-value-stores --output text \
  --query "KeyValueStoreList.Items[?starts_with(Name, 'Dropsite')].Name"
if [ -n "${DROPSITE_APPS_DOMAIN:-}" ]; then
  none "hosted zones" aws route53 list-hosted-zones-by-name --output text \
    --dns-name "$DROPSITE_APPS_DOMAIN" \
    --query "HostedZones[?Name=='$DROPSITE_APPS_DOMAIN.'].Id"
fi

step "Check by hand: the Neon project is deleted, and so are the NS and CNAME records"
exit "$left"
