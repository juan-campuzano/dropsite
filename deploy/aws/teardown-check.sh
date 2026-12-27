#!/usr/bin/env bash
# After the teardown steps of README.md, lists what is left of the app on AWS
# and fails if anything billable is. Neon is checked by hand.
source "$(dirname "$0")/lib.sh"

left=0
step() { printf '\n== %s\n' "$*"; }
none() {
  local what=$1 output found
  # A failed call is not an empty answer.
  if ! output=$("${@:2}"); then
    printf 'NOT CHECKED %s\n' "$what" >&2
    left=1
    return
  fi
  found=$(grep -v '^None$' <<<"$output" || true)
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
# Lambda@Edge logs in each region it ran in, outside the stack.
if regions=$(aws ec2 describe-regions --query "Regions[].RegionName" --output text); then
  for region in $regions; do
    none "edge log groups in $region" aws logs describe-log-groups \
      --region "$region" --log-group-name-prefix /aws/lambda/us-east-1.Dropsite- \
      --output text --query "logGroups[].logGroupName"
  done
else
  echo "NOT CHECKED edge log groups" >&2
  left=1
fi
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
