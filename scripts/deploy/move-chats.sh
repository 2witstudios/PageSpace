#!/usr/bin/env bash
# Run scripts/move-global-conversations.ts against production, on a one-off machine of the migrate
# image, for .github/workflows/move-chats.yml. Prints counts only.
#
# Usage: move-chats.sh <image-tag>
# Required env: FLY_API_TOKEN, ACTION (dry-run | move | verify | revert)
# Optional env: CONFIRM (must repeat ACTION for move and revert), LIMIT, RUN_ID (revert only)
set -euo pipefail

TAG="${1:?Usage: move-chats.sh <image-tag>}"
LIMIT="${LIMIT:-}"
RUN_ID="${RUN_ID:-}"

fail() {
  echo "ERROR: $1 Nothing was started." >&2
  exit 2
}

[[ "$LIMIT" =~ ^([1-9][0-9]*)?$ ]] || fail "The limit must be a whole number above 0."
[[ "$RUN_ID" =~ ^([a-z0-9]{20,32})?$ ]] || fail "That is not the id of a run."
[[ -z "$RUN_ID" || "${ACTION:-}" == revert ]] || fail "The id of a run goes with revert only."

case "${ACTION:-}" in
  dry-run) ARGS=(--dry-run --all) ;;
  move) ARGS=(--all) ;;
  verify)
    [[ -z "$LIMIT" ]] || fail "verify always looks at everything and takes no limit."
    ARGS=(--verify)
    ;;
  revert)
    [[ -n "$RUN_ID" ]] || fail "revert needs the id of the run, which that run printed."
    ARGS=(--revert --run "$RUN_ID")
    ;;
  *) fail "Choose dry-run, move, verify or revert." ;;
esac
if [[ "$ACTION" == move || "$ACTION" == revert ]] && [[ "${CONFIRM:-}" != "$ACTION" ]]; then
  fail "Type \"$ACTION\" in the confirm field."
fi
[[ -z "$LIMIT" ]] || ARGS+=(--limit "$LIMIT")

export PRINT_MOVE_CHATS=true
# Stopping halfway is safe: each chat is moved in a transaction of its own.
export MIGRATION_TIMEOUT_SECONDS="${MIGRATION_TIMEOUT_SECONDS:-7200}"
# What follows the second "--" is the command, so that flyctl doesn't read its options as its own.
exec "$(dirname "${BASH_SOURCE[0]}")/run-fly-migration.sh" pagespace-web \
  ghcr.io/2witstudios/pagespace-migrate "$TAG" \
  -- --vm-memory 1024 -- bun scripts/move-global-conversations.ts "${ARGS[@]}" --counts-only
