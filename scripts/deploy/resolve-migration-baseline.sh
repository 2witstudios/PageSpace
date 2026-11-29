#!/usr/bin/env bash
# Print the git commit the destructive-migration gate (scripts/check-destructive-migrations.ts)
# diffs against, or fail closed when no trustworthy baseline exists.
#
#   1. The event's own baseline (a PR's base sha, or a push's `before`) when it is a real
#      commit present in this checkout.
#   2. Otherwise — workflow_dispatch has neither, a branch-creating push has the all-zero
#      sha, a force-push's `before` may be gone — the head of the last SUCCESSFUL push run
#      of docker-images.yml on master, i.e. the last commit that went through the deploy
#      pipeline. Every migration added since then is checked, so a manual deploy cannot
#      slip in a destructive migration that landed a few commits back. (Never `HEAD~1`:
#      that checks only the final commit.) An older baseline only ever checks MORE files.
#   3. Neither available → exit 1. The gate must not pass on a baseline it cannot verify.
#
# Usage: resolve-migration-baseline.sh [event-baseline-sha]
# Requires (step 2 only): gh authenticated via GH_TOKEN, GITHUB_REPOSITORY, a full-history
# checkout (fetch-depth: 0), and `actions: read`.
set -euo pipefail

EVENT_SHA="${1:-}"
ZERO_SHA=0000000000000000000000000000000000000000

is_commit() {
  [ -n "$1" ] && git cat-file -e "$1^{commit}" 2>/dev/null
}

if [ -n "$EVENT_SHA" ] && [ "$EVENT_SHA" != "$ZERO_SHA" ]; then
  if is_commit "$EVENT_SHA"; then
    echo "$EVENT_SHA"
    exit 0
  fi
  echo "Event baseline $EVENT_SHA is not in this checkout; falling back to the last deployed commit" >&2
fi

DEPLOYED_SHA=$(gh run list \
  --repo "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY must be set}" \
  --workflow docker-images.yml \
  --branch master \
  --event push \
  --status success \
  --limit 1 \
  --json headSha \
  --jq '.[0].headSha // empty' 2>/dev/null || true)

if is_commit "$DEPLOYED_SHA"; then
  echo "No event baseline; using the last successfully deployed commit $DEPLOYED_SHA" >&2
  echo "$DEPLOYED_SHA"
  exit 0
fi

echo "ERROR: no verifiable baseline for the destructive-migration gate." >&2
echo "  The event carries no base sha, and the last successful docker-images.yml push run" >&2
echo "  on master could not be found in this checkout (got: '${DEPLOYED_SHA:-<none>}')." >&2
echo "  Refusing to pass on an unverified diff (never falls back to HEAD~1)." >&2
exit 1
