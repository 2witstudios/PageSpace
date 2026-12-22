#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.tenant.yml"

usage() {
  cat >&2 <<EOF
Usage: tenant-stack.sh <command> <slug> [options]

Commands:
  up        Start the tenant stack
  down      Stop and remove the tenant stack
  status    Show container status
  health    Check web service health endpoint
  upgrade   Pull latest images and recreate services

Options:
  --env-file <path>   Path to .env file (default: /data/tenants/<slug>/.env)
  --image-tag <tag>   Override IMAGE_TAG for upgrade
EOF
  exit 1
}

validate_slug() {
  local slug="$1"
  if ! [[ "$slug" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]]; then
    echo "Error: Invalid slug '$slug'. Must be lowercase alphanumeric with optional hyphens." >&2
    exit 1
  fi
}

if [[ $# -lt 1 ]]; then
  usage
fi

COMMAND="$1"
shift

case "$COMMAND" in
  up|down|status|health|upgrade) ;;
  *)
    echo "Error: Unknown command '$COMMAND'" >&2
    usage
    ;;
esac

if [[ $# -lt 1 ]]; then
  echo "Error: Missing slug argument" >&2
  usage
fi

SLUG="$1"
shift
validate_slug "$SLUG"

PROJECT="ps-${SLUG}"
ENV_FILE="/data/tenants/${SLUG}/.env"
IMAGE_TAG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Error: --env-file requires a value" >&2
        exit 1
      fi
      ENV_FILE="$2"
      shift 2
      ;;
    --image-tag)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Error: --image-tag requires a value" >&2
        exit 1
      fi
      IMAGE_TAG="$2"
      shift 2
      ;;
    *)
      echo "Error: Unknown option $1" >&2
      exit 1
      ;;
  esac
done

compose() {
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
}

# web, realtime and the processor do not start for a tenant without a Sentry DSN. Checked here and
# not in the compose file, so down and status still work. Same order as Compose: environment, then file.
require_sentry_dsn() {
  local dsn
  dsn="${TENANT_SENTRY_DSN-$(sed -n 's/^TENANT_SENTRY_DSN=//p' "$ENV_FILE" | tail -n 1)}"
  dsn="$(printf '%s' "$dsn" | tr -d "\"' \r")"
  if [[ -z "$dsn" ]]; then
    echo "Error: TENANT_SENTRY_DSN is not set in ${ENV_FILE}. The tenant's services do not start without it. See infrastructure/UPGRADE.md" >&2
    exit 1
  fi
}

# Support DRY_RUN for testing
if [[ "${DRY_RUN:-}" == "1" ]]; then
  echo "DRY_RUN: command=$COMMAND slug=$SLUG project=$PROJECT env_file=$ENV_FILE"
  exit 0
fi

case "$COMMAND" in
  up)
    require_sentry_dsn
    echo "Starting tenant stack: ${PROJECT}"
    compose up -d
    echo "Tenant stack ${PROJECT} started"
    ;;
  down)
    echo "Stopping tenant stack: ${PROJECT}"
    compose down
    echo "Tenant stack ${PROJECT} stopped"
    ;;
  status)
    compose ps
    ;;
  health)
    WEB_URL="https://${SLUG}.pagespace.ai"
    echo "Checking health for ${SLUG}..."
    if curl -fsS --connect-timeout 5 --max-time 15 "${WEB_URL}/api/health" > /dev/null; then
      echo "Healthy: ${WEB_URL}"
    else
      echo "Unhealthy or unreachable: ${WEB_URL}" >&2
      exit 1
    fi
    ;;
  upgrade)
    require_sentry_dsn
    echo "Upgrading tenant stack: ${PROJECT}"
    if [[ -n "$IMAGE_TAG" ]]; then
      export IMAGE_TAG
    fi
    compose pull
    for svc in processor web realtime cron; do
      echo "Recreating ${svc}..."
      compose up -d --no-deps "$svc"
    done
    echo "Tenant stack ${PROJECT} upgraded"
    ;;
esac
