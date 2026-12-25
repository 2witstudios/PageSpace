#!/usr/bin/env bash
# Sourced by every migration step. Never persist raw machine config or log text.
# MIGRATION_APP names the Fly app the one-shot machine runs in (default pagespace-web).
capture_migration_diagnostics() {
  local result=$?
  trap - EXIT
  set +e
  mkdir -p "$DIAGNOSTICS_DIR"
  if [ -f "$MACHINE_JSON" ]; then
    jq '
      def number_or_null: if type == "number" then . else null end;
      def boolean_or_null: if type == "boolean" then . else null end;
      def exit_fields:
        {exit_code: (.exit_code | number_or_null),
         guest_exit_code: (.guest_exit_code | number_or_null),
         signal: (.signal | number_or_null), guest_signal: (.guest_signal | number_or_null),
         oom_killed: (.oom_killed | boolean_or_null), requested_stop: (.requested_stop | boolean_or_null),
         exited_at: (.exited_at | if type == "string" and test("^[0-9TZ:.+-]+$") then . else null end)};
      {state: (.state | if IN("stopped", "started", "failed", "destroyed", "starting", "created") then . else "unknown" end),
       events: [.events[]? | select(.type == "exit") |
         {type: "exit", timestamp: (.timestamp | number_or_null),
          exit_event: ((.request.MonitorEvent.exit_event // .request.exit_event) | exit_fields)}]}
    ' "$MACHINE_JSON" > "$DIAGNOSTICS_DIR/events.json" || rm -f "$DIAGNOSTICS_DIR/events.json"
  fi
  if [ -n "$MACHINE_ID" ] && [ "${PRINT_MOVE_CHATS:-}" = "true" ]; then
    # Fly's log arrives a little after the machine stops. Only a name and a number, the id of the
    # run or one word gets through: this output is public.
    local counts=""
    for _ in 1 2 3 4 5 6; do
      counts="$(timeout 30 flyctl logs --instance "$MACHINE_ID" --app "${MIGRATION_APP:-pagespace-web}" --no-tail 2>/dev/null |
        grep -oE 'MOVE-CHATS (count [a-z_]+ [0-9]+|run [a-z0-9]{20,32}|result [a-z]+)\b')"
      case "$counts" in *"MOVE-CHATS result "*) break ;; esac
      sleep 5
    done
    if [ -n "$counts" ]; then
      echo "$counts"
    else
      echo "No counts in the machine's log. Run verify to see where things stand." >&2
    fi
  fi
  if [ -n "$MACHINE_ID" ]; then
    # Logs can contain credentials unknown to this runner (inherited app secrets).
    # Keep only diagnostic vocabulary, never arbitrary message text or config.
    timeout 30 flyctl logs --instance "$MACHINE_ID" --app "${MIGRATION_APP:-pagespace-web}" --no-tail 2>/dev/null |
      jq -Rr '[scan("(?i)\\b(gave up waiting for the migration lock|migration|migrations|migrated|error|failed|failure|success|succeeded|complete|completed|timeout|panic|oom|killed)\\b")] | flatten | select(length > 0) | join(" ")' \
      > "$DIAGNOSTICS_DIR/logs.txt"
    # Printed by packages/db/src/migration-lock.ts
    if grep -qi "gave up waiting for the migration lock" "$DIAGNOSTICS_DIR/logs.txt"; then
      echo "ERROR: gave up waiting for the migration lock: another migration run on this database still holds it" >&2
    fi
    flyctl machine destroy "$MACHINE_ID" --app "${MIGRATION_APP:-pagespace-web}" --force 2>/dev/null || true
  fi
  exit "$result"
}
