/**
 * Runs a command so that cutting it ends its process group, and finishing it changes nothing.
 *
 * The command gets a process group of its own (`setsid`), and a watcher outside that group ends the whole group when
 *  - the shell that started it is gone, which is what our kill does, or
 *  - the time is up, counted on the machine: this also ends a run whose kill never arrived, or that began late.
 * The command begins only once the watcher runs, so there is no moment at which a cut leaves it behind. When the command
 * finishes, the watcher is stopped first, so programs it left in the background go on.
 *
 * The command runs in the foreground (a shell makes its background jobs ignore Ctrl-C), with the stdin, stdout, stderr,
 * folder and environment it was given. Its exit code is passed on; a command that a signal ended reports 128 plus the
 * signal. Where `setsid` is missing or does not work, it is simply run.
 *
 * Not reached: a program that leaves the group for a session or group of its own, such as one started with `setsid`,
 * `setpgrp` or GNU `timeout`, or a job of a shell under `set -m`.
 */

/** How long after our own limit the machine ends the run by itself, in seconds. */
export const CUT_GRACE_SECONDS = 5;

/**
 * The watcher. $1: the starting shell, $2: the command's group, $3: seconds. It prints its id, and closing its stdout
 * then tells the command to begin. Only a whole second slept counts, so a `sleep` that someone kills makes it wait
 * longer, never less. Where `sleep` does not work at all it gives up, and the command goes on without it.
 */
const WATCH = [
  'echo "$$"; exec >/dev/null; n=0; f=0;',
  'while [ "$n" -lt "$3" ] && kill -0 "$1"; do',
  'if sleep 1; then n=$((n+1)); f=0; elif [ "$?" -le 128 ]; then f=$((f+1)); [ "$f" -lt 5 ] || exit; fi;',
  'done; kill -s KILL -- "-$2"',
].join(' ');

/**
 * Becomes the command. $1: the starting shell, $2: seconds, $3: the watcher, the rest: the command. The watcher is
 * nobody's child, so a command that waits for all its children does not wait for it.
 */
const BEGIN = [
  'echo "g $$ $( (setsid sh -c "$3" sh "$1" "$$" "$2" </dev/null 2>/dev/null 3>&- 4>&- 5>&- &) )" >&3;',
  'shift 3; exec >&4 2>&5 3>&- 4>&- 5>&-; exec "$@"',
].join(' ');

/**
 * $1: seconds, $2: the watcher, the rest: the command. Descriptors: 3 tells the right-hand side the group and the watcher
 * ("g <id> <id>") and then the exit code ("c <code>"), 4 and 5 are the command's own stdout and stderr. The shells in
 * between print nothing, which is why the innermost one redirects: `dash` reports a killed command on the stderr it
 * redirected for it. The left-hand side sets no variable: one with an exported name would reach the command.
 */
const RUN = [
  'setsid true >/dev/null 2>&1 || { shift 2; exec "$@"; }; exec 4>&1 5>&2;',
  `{ setsid sh -c '${BEGIN}' sh "$$" "$@"; echo "c $?" >&3; } 3>&1 2>/dev/null |`,
  '{ read -r kind group watch; [ "$kind" = g ] || exit "${group:-1}";',
  'read -r kind value || { kill -s KILL -- "-$group"; value=137; }; kill "$watch"; exit "$value"; } 2>/dev/null 4>&- 5>&-',
].join(' ');

/** The `(file, args)` that run `command` like this. The command and its arguments are data, never part of the script. */
export function endingWhenCut({ command, args = [], timeoutMs }: { command: string; args?: readonly string[]; timeoutMs: number }): { command: string; args: string[] } {
  return { command: 'sh', args: ['-c', RUN, 'sh', String(Math.ceil(timeoutMs / 1000) + CUT_GRACE_SECONDS), WATCH, command, ...args] };
}
