#!/bin/sh
# Derives the Caddyfile's helper settings from the DROPSITE_* settings, then
# runs Caddy. See the comment at the top of the Caddyfile.
set -eu

apps_domain=$(printf '%s' "${DROPSITE_APPS_DOMAIN:-apps.localhost}" | tr 'A-Z' 'a-z')
api_origin="${DROPSITE_API_ORIGIN:-http://api.localhost:8080}"
api_host=$(printf '%s' "$api_origin" | sed -E 's#^[a-z]+://##; s#[:/].*$##' | tr 'A-Z' 'a-z')
labels=$(printf '%s' "$apps_domain" | awk -F. '{ print NF }')

builtin="abuse admin api app assets auth cdn dashboard docs dropsite ftp help login mail panel root security smtp static status support www"
extra=$(printf '%s' "${DROPSITE_RESERVED_NAMES:-}" | tr 'A-Z,' 'a-z ' )
names=""
for name in $builtin $extra; do
	case "$name" in
		*[!a-z0-9-]*) echo "caddy-entrypoint: ignoring reserved name \"$name\"" >&2 ;;
		*) names="${names:+$names|}$name" ;;
	esac
done

export DROPSITE_APPS_DOMAIN="$apps_domain"
export DROPSITE_APPS_LABELS="$labels"
export DROPSITE_API_HOST="$api_host"
export DROPSITE_RESERVED_REGEX="^($names)\$"

exec caddy run --config "${CADDYFILE:-/etc/caddy/Caddyfile}" --adapter caddyfile
