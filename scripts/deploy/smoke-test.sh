#!/usr/bin/env bash
# Post-deploy smoke test: poll /api/health until it reports a genuinely healthy,
# DB-connected instance (not just "the process answers HTTP").
#
# Passes on HTTP 200 + checks.database=connected + status=healthy. The one degraded
# shape it accepts (with a warning) is monitoring-only: checks.monitoring=misconfigured
# and no `error` — /api/health itself treats that as a config warning, not a
# traffic-serving failure, and an unset MONITORING_INGEST_KEY on staging must not block
# every prod deploy. Any degraded response carrying an `error` (DB or handler failure)
# still fails.
#
# Usage:
#   smoke-test.sh <base-url> [retries] [delay-seconds]
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: smoke-test.sh <base-url> [retries] [delay-seconds]" >&2
  exit 2
fi

BASE_URL="${1%/}"
RETRIES="${2:-6}"
DELAY="${3:-10}"
HEALTH_URL="$BASE_URL/api/health"
RESPONSE_FILE="$(mktemp)"
trap 'rm -f "$RESPONSE_FILE"' EXIT

echo "--- Smoke testing $HEALTH_URL ---"

for i in $(seq 1 "$RETRIES"); do
  # curl already prints "000" via -w on total connection failure; falling back to a
  # literal "000" (not appending one) avoids HTTP_CODE becoming "000000" when both fire.
  HTTP_CODE=$(curl -s -o "$RESPONSE_FILE" -w "%{http_code}" --max-time 10 "$HEALTH_URL") || HTTP_CODE="000"

  if [ "$HTTP_CODE" = "200" ]; then
    STATUS=$(jq -r '.status // ""' "$RESPONSE_FILE" 2>/dev/null || echo "")
    DATABASE=$(jq -r '.checks.database // ""' "$RESPONSE_FILE" 2>/dev/null || echo "")
    MONITORING=$(jq -r '.checks.monitoring // ""' "$RESPONSE_FILE" 2>/dev/null || echo "")
    ERROR=$(jq -r '.error // ""' "$RESPONSE_FILE" 2>/dev/null || echo "")

    if [ "$DATABASE" = "connected" ] && [ "$STATUS" = "healthy" ]; then
      echo "Smoke test PASSED: $HEALTH_URL -> 200, status=healthy, database=connected"
      exit 0
    fi

    if [ "$DATABASE" = "connected" ] && [ "$STATUS" = "degraded" ] \
      && [ "$MONITORING" = "misconfigured" ] && [ -z "$ERROR" ]; then
      echo "::warning::$HEALTH_URL reports monitoring=misconfigured (set MONITORING_INGEST_KEY or MONITORING_INGEST_DISABLED=true on the app)"
      echo "Smoke test PASSED: $HEALTH_URL -> 200, database=connected (degraded by monitoring config only)"
      exit 0
    fi

    echo "  [$i/$RETRIES] HTTP 200 but status=$STATUS database=$DATABASE monitoring=$MONITORING — retrying in ${DELAY}s"
  else
    echo "  [$i/$RETRIES] HTTP $HTTP_CODE — retrying in ${DELAY}s"
  fi

  sleep "$DELAY"
done

echo "Smoke test FAILED after $RETRIES attempts against $HEALTH_URL" >&2
echo "Last response:" >&2
cat "$RESPONSE_FILE" >&2 2>/dev/null || true
exit 1
