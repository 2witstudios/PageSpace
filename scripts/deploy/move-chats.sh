#!/usr/bin/env bash
# Run scripts/move-global-conversations.ts against production, on a one-off machine of the migrate
# image, for .github/workflows/move-chats.yml. Prints the run's id and how it ended;
# counts and the ids of what failed are in Fly's log of the machine.
#
# It uses the image of the release web runs now, and refuses when it can't tell which that is.
#
# Usage: move-chats.sh [file to write the machine's name to, for remove-move-machine.sh]
# Required env: FLY_API_TOKEN, ACTION (dry-run | move | verify | revert)
# Optional env: CONFIRM (must repeat ACTION for move and revert), LIMIT, RUN_ID (revert only)
set -euo pipefail

NAME_FILE="${1:-/dev/null}"
: "${FLY_API_TOKEN:?FLY_API_TOKEN must be set}"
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
  dry-run | move)
    # Made here, so that the log names the run before it writes anything.
    RUN_ID="r$(openssl rand -hex 12)"
    ARGS=(--all --as-run "$RUN_ID")
    [[ "$ACTION" == move ]] || ARGS=(--dry-run "${ARGS[@]}")
    ;;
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

TAG="$(curl --connect-timeout 10 --max-time 30 -fsS -H "Authorization: Bearer $FLY_API_TOKEN" \
  "https://api.machines.dev/v1/apps/pagespace-web/machines" |
  jq -r '[.[] | select(.state == "started") | .image_ref.tag // "unknown" | select(startswith("migrate-") | not)] | unique | join(" ")')" ||
  fail "The machines of pagespace-web could not be read."
[[ "$TAG" =~ ^sha-[0-9a-f]{40}$ ]] || fail "Web does not run one known release now (${TAG:-no running machine})."
echo "Release that web runs, and whose script is used: ${TAG#sha-}"
[[ -z "$RUN_ID" ]] || echo "Run: $RUN_ID ($ACTION)"

MIGRATION_MACHINE_NAME="move-chats-$(date +%s)"
export MIGRATION_MACHINE_NAME
echo "$MIGRATION_MACHINE_NAME" > "$NAME_FILE"
export PRINT_MOVE_CHATS=true
# Stopping halfway is safe: each chat is moved in a transaction of its own.
export MIGRATION_TIMEOUT_SECONDS="${MIGRATION_TIMEOUT_SECONDS:-7200}"
# What follows the second "--" is the command, so that flyctl doesn't read its options as its own.
exec "$(dirname "${BASH_SOURCE[0]}")/run-fly-migration.sh" pagespace-web \
  ghcr.io/2witstudios/pagespace-migrate "$TAG" \
  -- --vm-memory 1024 -- bun scripts/move-global-conversations.ts "${ARGS[@]}"
