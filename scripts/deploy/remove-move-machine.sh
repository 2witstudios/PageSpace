#!/usr/bin/env bash
# Remove the machine move-chats.sh started, if it is still there: the workflow's last step, which also
# runs after a cancelled or timed-out job. Fails when it can't tell that the machine is gone.
#
# Usage: remove-move-machine.sh <file with the machine's name>
# Required env: FLY_API_TOKEN
# Optional env: MOVE_APP (default: pagespace-web)
set -euo pipefail
MOVE_APP="${MOVE_APP:-pagespace-web}"

NAME="$(cat "$1" 2>/dev/null || true)"
if [ -z "$NAME" ]; then
  echo "No machine was started."
  exit 0
fi

SEEN=""
for _ in 1 2 3 4 5 6; do
  # By name: a job can be cancelled before flyctl has told the id.
  if MACHINES="$(curl --connect-timeout 10 --max-time 30 -fsS -H "Authorization: Bearer ${FLY_API_TOKEN:?}" \
    "https://api.machines.dev/v1/apps/$MOVE_APP/machines")" &&
    ID="$(jq -er --arg name "$NAME" 'if type == "array" then [.[] | select(.name == $name and .state != "destroyed") | .id] | first // "none" else error("no list") end' <<<"$MACHINES")"; then
    # Fly may still be making a machine that isn't listed yet, so one that was never seen is looked for twice.
    if [ "$ID" = none ] && [ -z "$SEEN" ]; then
      SEEN=once-not
      sleep 10
      continue
    fi
    if [ "$ID" = none ]; then
      echo "The machine $NAME is gone."
      exit 0
    fi
    SEEN=yes
    echo "Removing machine $ID ($NAME)..."
    timeout 60 flyctl machine destroy "$ID" --app "$MOVE_APP" --force || true
  fi
  sleep 5
done
echo "ERROR: can't tell that machine $NAME is gone. It may still be moving chats: look at the machines of $MOVE_APP." >&2
exit 1
