/**
 * Runs a command so that cutting it ends everything it started, and finishing it changes nothing.
 *
 * The command gets a process group of its own (`setsid`), and a watcher outside that group ends the whole group when
 *  - the shell that started it is gone, which is what our kill does, or
 *  - the time is up, counted on the machine: this also ends a run whose kill never arrived, or that began late.
 * When the command finishes, the watcher is stopped first, so programs it left in the background go on.
 *
 * The command runs in the foreground (a shell makes its background jobs ignore Ctrl-C), with the stdin, stdout, stderr,
 * folder and environment it was given. Its exit code is passed on; a command that a signal ended reports 128 plus the
 * signal. Without `setsid` on the machine it is simply run. A program that starts a session of its own is not reached.
 */

/** How long after our own limit the machine ends the run by itself, in seconds. */
export const CUT_GRACE_SECONDS = 5;

/** $1: the starting shell, $2: the command's group, $3: seconds. */
const WATCH = 'n=0; while [ "$n" -lt "$3" ] && sleep 1 && kill -0 "$1"; do n=$((n+1)); done; kill -s KILL -- "-$2"';

/**
 * $1: seconds, the rest: the command. Descriptors: 3 tells the right-hand side the group ("g <id>") and then the exit
 * code ("c <code>"), 4 and 5 are the command's own stdout and stderr. The shells in between print nothing,
 * which is why the innermost one redirects: `dash` reports a killed command on the stderr it redirected for it.
 */
const RUN = [
  'limit=$1; shift; command -v setsid >/dev/null 2>&1 || exec "$@"; exec 4>&1 5>&2;',
  `{ setsid sh -c 'echo "g $$" >&3; exec >&4 2>&5 3>&- 4>&- 5>&-; exec "$@"' sh "$@"; echo "c $?" >&3; } 3>&1 2>/dev/null |`,
  '{ read -r kind value; [ "$kind" = g ] || exit "${value:-1}"; group=$value;',
  `setsid sh -c '${WATCH}' sh "$$" "$group" "$limit" </dev/null >/dev/null 2>&1 & watch=$!;`,
  'read -r kind value || { kill -s KILL -- "-$group"; value=137; }; kill "$watch"; exit "$value"; } 2>/dev/null 4>&- 5>&-',
].join(' ');

/** The `(file, args)` that run `command` like this. The command and its arguments are data, never part of the script. */
export function endingWhenCut({ command, args = [], timeoutMs }: { command: string; args?: readonly string[]; timeoutMs: number }): { command: string; args: string[] } {
  return { command: 'sh', args: ['-c', RUN, 'sh', String(Math.ceil(timeoutMs / 1000) + CUT_GRACE_SECONDS), command, ...args] };
}
