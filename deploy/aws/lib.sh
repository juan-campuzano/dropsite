# Shared by the scripts in this folder. Source it; do not run it.
set -euo pipefail

export AWS_REGION=us-east-1
export CDK_DISABLE_VERSION_CHECK=1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
prefix=/dropsite

need() {
  local name
  for name in "$@"; do
    if [ -z "${!name:-}" ]; then
      echo "Set $name first (see deploy/aws/README.md)." >&2
      exit 1
    fi
  done
}

# A secret from SSM Parameter Store.
secret() {
  aws ssm get-parameter --name "$prefix/$1" --with-decryption \
    --query Parameter.Value --output text
}

has_secret() {
  aws ssm get-parameter --name "$prefix/$1" >/dev/null 2>&1
}

# Stores a secret unless it exists. The value goes on stdin, not in the
# process list.
keep_secret() {
  has_secret "$1" && return 0
  printf '%s' "$2" | aws ssm put-parameter --name "$prefix/$1" \
    --type SecureString --value file:///dev/stdin >/dev/null
  echo "Created $prefix/$1"
}

# An output of the Dropsite stack.
stack_output() {
  aws cloudformation describe-stacks --stack-name Dropsite \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

# The dropsite-server admin commands, from the workspace.
server_admin() {
  pnpm --dir "$root" --silent --filter @dropsite/server-aws run admin "$@"
}
