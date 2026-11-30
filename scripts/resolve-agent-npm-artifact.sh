#!/bin/sh

set -eu

error() {
  printf '::error::%s\n' "$*" >&2
  exit 1
}

positive_id() {
  case "$1" in
    ''|0*|*[!0-9]*) return 1 ;;
  esac
}

[ "$#" -eq 2 ] || error 'Usage: resolve-agent-npm-artifact.sh <tag> <commit>'
tag=$1
commit=$2
: "${GITHUB_REPOSITORY:?Missing repository}"
: "${GITHUB_OUTPUT:?Missing output file}"

case "${GITHUB_EVENT_NAME:-}" in
  push) run_id=${GITHUB_RUN_ID:-} ;;
  workflow_dispatch)
    # Only the original push may create the package. A manual run for the same
    # tag must not produce new bytes after either registry may have published it.
    run_id=$(gh api --method GET --paginate \
      "repos/$GITHUB_REPOSITORY/actions/workflows/dev-release.yml/runs" \
      -f event=push -f "branch=$tag" -f "head_sha=$commit" \
      --jq '.workflow_runs[].id') || error "Could not look up the original release run for $tag."
    ;;
  *) error 'Only a tag push rerun or manual release can reuse the Agent artifact.' ;;
esac
positive_id "$run_id" || error "Expected one original tag push run for $tag. Nothing was published by this job."

artifact_id=$(gh api --method GET --paginate \
  "repos/$GITHUB_REPOSITORY/actions/runs/$run_id/artifacts" \
  -f name=agent-npm-package \
  --jq '.artifacts[] | select(.name == "agent-npm-package" and .expired == false) | .id') ||
  error "Could not look up the Agent artifact in run $run_id."
positive_id "$artifact_id" ||
  error "Expected one unexpired Agent artifact in run $run_id. Refusing to rebuild this version; use a new release tag."

printf 'run-id=%s\nartifact-id=%s\n' "$run_id" "$artifact_id" >> "$GITHUB_OUTPUT"
