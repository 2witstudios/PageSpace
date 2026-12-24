#!/usr/bin/env bash
# Push an already tagged image, trying again when the registry refuses an upload.
#
# registry.fly.io now and then refuses a single layer ("tls: access denied",
# "unexpected status from PUT request"), and one refusal used to fail the release.
# Repeating a push is safe: layers that arrived are skipped, and nothing runs until
# the push has succeeded. Use this for the push ONLY, never for a migration, a
# `flyctl deploy` or anything else that changes production.
#
# Docker's own output is passed through, so every failure shows its real error. After
# the last try this exits with docker's exit code.
#
# Usage:
#   push-image.sh <image>
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "Usage: push-image.sh <image>" >&2
  exit 2
fi

IMAGE="$1"
PAUSES=(5 15 30)
TRIES=$((${#PAUSES[@]} + 1))

for ((try = 1; ; try++)); do
  status=0
  docker push "$IMAGE" || status=$?
  if [ "$status" -eq 0 ]; then
    exit 0
  fi
  if [ "$try" -ge "$TRIES" ]; then
    echo "ERROR: push of $IMAGE failed on try $try of $TRIES (exit $status), giving up" >&2
    exit "$status"
  fi
  pause="${PAUSES[$((try - 1))]}"
  echo "Push of $IMAGE failed on try $try of $TRIES (exit $status), trying again in ${pause}s" >&2
  sleep "$pause"
done
