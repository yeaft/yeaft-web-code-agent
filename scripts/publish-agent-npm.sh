#!/bin/sh

set -eu

if [ "$#" -ne 3 ]; then
  printf 'Usage: %s <tarball> <registry> <version>\n' "$0" >&2
  exit 2
fi

tarball=$1
registry=$2
version=$3
package='@yeaft/webchat-agent'

if [ ! -f "$tarball" ]; then
  printf '::error::Missing Agent tarball: %s\n' "$tarball" >&2
  exit 1
fi
if [ -z "${NODE_AUTH_TOKEN:-}" ]; then
  printf '::error::Missing npm publishing token for %s\n' "$registry" >&2
  exit 1
fi

if npm publish "$tarball" --registry="$registry" --access public --tag latest \
  --ignore-scripts --fetch-retries=0 --fetch-timeout=120000; then
  exit 0
else
  publish_status=$?
fi

# A failed or interrupted job can be retried after its upload already committed.
# Only accept the exact artifact, and never move latest back to a previous version.
registry_view() {
  npm view "$1" "$2" --registry="$registry" --prefer-online \
    --fetch-retries=0 --fetch-timeout=15000
}

if remote_integrity=$(registry_view "${package}@${version}" dist.integrity) &&
  local_integrity=$(node -e 'const { createHash } = require("node:crypto"); const { readFileSync } = require("node:fs"); console.log("sha512-" + createHash("sha512").update(readFileSync(process.argv[1])).digest("base64"));' "$tarball") &&
  [ "$remote_integrity" = "$local_integrity" ] &&
  latest=$(registry_view "$package" dist-tags.latest) &&
  [ "$latest" = "$version" ]; then
  printf '%s@%s is already latest on %s with the same tarball.\n' "$package" "$version" "$registry"
  exit 0
fi

exit "$publish_status"
