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
  upgrade   Pull latest images, migrate the databases, then recreate services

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

# Migration 0256 deletes the old session layout, which a script on an earlier release has to copy first
# (UPGRADE.md, "Minimum upgrade path"). Answers t while 0256 is pending on a database with tables.
BEFORE_0256_SQL="SELECT to_regclass('public.users') IS NOT NULL AND (to_regclass('public.agent_workspace_nodes') IS NULL OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'conversations' AND column_name = 'workspaceId'))"

# Migration 0411 stops, changing nothing, when an assistant session's owner has no Home drive.
# Matches the raised text, not the migration's own SQL, which a different failure can print.
# Keep these commands and checks in step with apps/control-plane/src/services/tenant-lifecycle.ts.
MISSING_HOME_DRIVES='agent_workspaces drive backfill \(0411\): [0-9]+ agent_workspaces row'

# Not left to `run`, which would replace a database container whose definition changed while the old
# version is still using it.
prepare_databases() {
  local before_0256
  compose up -d --no-recreate --wait postgres postgres-admin || return 1
  # shellcheck disable=SC2016
  before_0256="$(compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"' sh "$BEFORE_0256_SQL" < /dev/null)" || return 1
  if [[ "$before_0256" != "f" ]]; then
    echo "Migration 0256 is pending and would delete the session layout. See \"Minimum upgrade path\" in infrastructure/UPGRADE.md" >&2
    return 1
  fi
}

run_in_migrate() {
  compose run --rm --no-deps -T migrate "$@" < /dev/null
}

# Called as a condition, where `set -e` is off, so every failure is returned explicitly.
migrate_database() {
  local output status=0
  output="$(mktemp)" || return 1
  run_in_migrate 2>&1 | tee "$output" || status=1
  if [[ $status -ne 0 ]] && grep -qE "$MISSING_HOME_DRIVES" "$output"; then
    echo "Creating the missing Home drives, then migrating again..."
    status=0
    # Without the key, the script in an older image exits 0 but writes activity-log entries that cannot be corrected.
    # shellcheck disable=SC2016
    run_in_migrate sh -c '[ -n "$ENCRYPTION_KEY" ] || { echo "ENCRYPTION_KEY does not reach the migrate service: update docker-compose.tenant.yml and check .env" >&2; exit 1; }; exec bun scripts/backfill-imago-agents.ts' \
      && run_in_migrate || status=1
  fi
  rm -f "$output"
  return "$status"
}

# Whether migrating moves chats (scripts/chats-to-move.ts). An older image, without that script, moves none.
chats_to_move() {
  # shellcheck disable=SC2016
  run_in_migrate sh -c '[ ! -f scripts/chats-to-move.ts ] || exec bun scripts/chats-to-move.ts'
}

APP_SERVICES=(cron web realtime processor)

# Nobody may write in a chat while it is moved, so the app is stopped first, and only for that.
stop_app_to_move_chats() {
  local answer migrate_config
  answer="$(chats_to_move)" || return 1
  grep -q '^CHATS_TO_MOVE=yes' <<<"$answer" || return 0
  # An older Compose file does not let migrate move them, so it would only stop the app.
  if ! migrate_config="$(compose config migrate)"; then
    echo "Compose could not read ${COMPOSE_FILE} with ${ENV_FILE}, see above." >&2
    return 1
  fi
  if [[ "$migrate_config" != *MOVE_CHATS_DURING_MIGRATE* ]]; then
    echo "This release moves chats, and ${COMPOSE_FILE} is from before it. Update that file first." >&2
    return 1
  fi
  echo "This release moves chats while it migrates. Stopping the app until that is done..."
  compose stop "${APP_SERVICES[@]}"
}

# Why the upgrade stopped, and what runs now. Asked of Docker: an earlier run may have stopped the app already.
# Usage: explain_failure <what failed> <what to say when every service runs> [recreating]
explain_failure() {
  local running svc down=""
  echo "Error: $1" >&2
  if ! running="$(compose ps --services --status running --status restarting)"; then
    echo "Which services run could not be read. Look with: docker compose -p ${PROJECT} -f ${COMPOSE_FILE} --env-file ${ENV_FILE} ps -a" >&2
    return
  fi
  for svc in "${APP_SERVICES[@]}"; do
    grep -qx "$svc" <<<"$running" || down+=" $svc"
  done
  if [[ -z "$down" ]]; then
    echo "$2 See infrastructure/UPGRADE.md" >&2
  elif [[ -n "${3:-}" ]]; then
    echo "NOT RUNNING now:${down}. The databases are migrated: remove the cause named above and run the same command again." >&2
  else
    cat >&2 <<EOF
No service was recreated. NOT RUNNING now:${down}.
Remove the cause named above and run the same command again. Or go back to the version from before, but NOT if
- an earlier run already recreated a service: run the upgrade again instead, or
- chats were moved and that version is from before the release "Deleted chats stay out of lists" (25 December 2026): it
  would show deleted chats again. Going back to one of those needs the backup.
To go back:
  docker start \$(docker compose -p ${PROJECT} -f ${COMPOSE_FILE} --env-file ${ENV_FILE} ps -aq${down})
See infrastructure/UPGRADE.md, "Chats move onto the Imago page".
EOF
  fi
}

# Support DRY_RUN for testing
if [[ "${DRY_RUN:-}" == "1" ]]; then
  echo "DRY_RUN: command=$COMMAND slug=$SLUG project=$PROJECT env_file=$ENV_FILE"
  exit 0
fi

case "$COMMAND" in
  up)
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
    echo "Upgrading tenant stack: ${PROJECT}"
    if [[ -n "$IMAGE_TAG" ]]; then
      export IMAGE_TAG
    fi
    if ! { compose pull && echo "Migrating databases..." && prepare_databases && stop_app_to_move_chats && migrate_database; }; then
      explain_failure "The upgrade of ${PROJECT} stopped before any service was recreated." \
        "No service was recreated, so what was running still is."
      exit 1
    fi
    for svc in processor web realtime cron; do
      echo "Recreating ${svc}..."
      if ! compose up -d --no-deps "$svc"; then
        explain_failure "Recreating ${svc} of ${PROJECT} failed." \
          "Every service runs, some of them maybe still in the old version. Run the same command again." recreating
        exit 1
      fi
    done
    echo "Tenant stack ${PROJECT} upgraded"
    ;;
esac
