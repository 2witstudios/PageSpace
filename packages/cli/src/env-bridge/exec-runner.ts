/**
 * The exec runner — the ONLY file in the daemon that touches
 * `node:child_process` (a grep test pins this). It runs a `NormalizedRequest`
 * that `decideExecution` returned as `allow`, and nothing else: the type is
 * the contract, and the runtime asserts back it up so a caller cannot hand it
 * a raw frame by accident.
 *
 * What the child sees is exactly the normalized request — the confined cwd
 * and the scrubbed env — plus a PATH this runner builds itself (the lifted
 * desktop resolver's well-known dirs; PATH is hard-denied on the wire so it
 * can only come from here). Even though `scrubEnv` already refused loader
 * hooks, the runner re-asserts none survived (`isHardDeniedEnvVar`): defence
 * in depth on the one line that spawns.
 *
 * Limits are enforced HERE, locally, with the owner's clamped values:
 * `timeoutMs` SIGKILLs the child's whole PROCESS GROUP (`detached: true`
 * gives it one; `process.kill(-pid)` reaches every descendant, so a timed-out
 * `sh -c 'sleep 30'` leaves no orphan), `maxBytes` caps stdout+stderr
 * together and flags `truncated` while still draining the pipes so the child
 * is never blocked on a full pipe. `killAll` is what Ctrl-C calls.
 *
 * WINDOWS (the platform is the resolver's). There are no process groups and
 * no signals, so:
 *  - the child is NOT detached (a detached Windows child has no console, and
 *    every console program it starts would pop a window of its own); the
 *    kill is `taskkill /T /F`, which ends the child and every descendant it
 *    started — by parent pid, so a grandchild whose parent already exited is
 *    out of its reach (no Job Objects without native code);
 *  - the cwd arrives in bridge form (`platform-paths.ts`) and is spawned
 *    native;
 *  - env names are case-insensitive, so the hard-deny backstop compares
 *    upper-cased (`Path`, `node_options` are `PATH`, `NODE_OPTIONS`), and
 *    the child also gets the few variables Windows itself cannot run without
 *    (`WINDOWS_BASELINE_ENV`, from the daemon's own environment — never the
 *    request's);
 *  - a `.cmd` / `.bat` (how npm, npx, pnpm and yarn install on Windows)
 *    cannot be spawned directly (Node refuses since CVE-2024-27980), and
 *    `shell: true` would hand every argument to cmd.exe's parser. So the
 *    runner builds the cmd.exe line itself (`windowsBatchCommandLine`): every
 *    argument double-quoted, which makes cmd's operators (`& | < > ( ) ^`)
 *    literal, and any argument carrying what quoting cannot neutralise —
 *    `"`, `%` (expanded even inside quotes), `!` (delayed expansion), a line
 *    break — is REFUSED rather than escaped.
 */
import { execFile, execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import type { Readable } from 'node:stream';
import type { NormalizedRequest } from './lib-core.js';
import { isHardDeniedEnvVar } from './lib-core.js';
import { enhancedPath, isPosixShellName, NO_POSIX_SHELL_MESSAGE, resolveCommand, type CommandResolverDeps } from './command-resolver.js';
import { countTrailing, platformPaths } from './platform-paths.js';
import { trimTrailingSeparators } from './lib-core.js';

/** The slice of `ChildProcess` the runner needs; a test fake is an EventEmitter with two PassThroughs. */
export interface SpawnedChild {
  pid?: number | undefined;
  stdout: Readable | null;
  stderr: Readable | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  /** The PROCESS ended (its pipes may stay open, held by a descendant). */
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface SpawnOptionsUsed {
  readonly cwd: string;
  readonly env: Record<string, string>;
  /** POSIX: its own process group, so the whole tree can be killed. Windows: false (see the module comment). */
  readonly detached: boolean;
  readonly stdio: readonly ['ignore', 'pipe', 'pipe'];
  readonly windowsHide: true;
  /** Windows `.cmd` / `.bat` only: the cmd.exe line is pre-quoted by `windowsBatchCommandLine`. */
  readonly windowsVerbatimArguments?: true;
}

export type SpawnLike = (command: string, args: readonly string[], options: SpawnOptionsUsed) => SpawnedChild;

export interface ExecRunnerDeps {
  readonly spawn: SpawnLike;
  /** Signal a whole process group (POSIX) / end a whole process tree (Windows). */
  readonly killGroup: (pid: number, signal: NodeJS.Signals) => void;
  readonly resolver: CommandResolverDeps;
  /** How long a killed run may take to `close` before it is completed anyway; defaults to `KILL_GRACE_MS`. */
  readonly killGraceMs?: number;
}

/**
 * After a timeout or Stop kill, how long the runner waits for the child's
 * `close` before completing the run anyway. `close` waits for the PIPES, and
 * a descendant that inherited them and outlived the kill — on Windows, one
 * whose parent exited before `taskkill /T` walked the tree; on POSIX, one
 * that left the process group — holds them open for as long as it lives.
 * The run must not wait on that (CodeRabbit on #3057): the pipes are
 * destroyed, the output read so far is returned, `timedOut` stays set.
 */
export const KILL_GRACE_MS = 2_000;

export interface ExecOutcome {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

export interface ExecRunner {
  run(request: NormalizedRequest): Promise<ExecOutcome>;
  /** Ctrl-C / disconnect: SIGKILL every live process group. */
  /** SIGKILL every live process group (Ctrl-C, and a verified STOP from the server). @returns how many were signalled. */
  killAll(): number;
  liveCount(): number;
}

const EXIT_CANNOT_EXECUTE = 126;
const EXIT_NOT_FOUND = 127;

/**
 * What a Windows child gets from the DAEMON's environment, because Windows
 * programs fail without them (Winsock and CryptoAPI need `SystemRoot`; cmd
 * needs `ComSpec` and `PATHEXT`; temp files need `TEMP`). Facts about this
 * machine, not anything a request can set: a request variable of the same
 * name (any case) is replaced. The POSIX child gets none of this — it has
 * only the scrubbed env plus PATH, and so, apart from these, does this one.
 */
export const WINDOWS_BASELINE_ENV: readonly string[] = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'];

/** An env var by name, case-insensitively (Windows semantics). */
function envLookup(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === upper && value !== undefined) return value;
  return undefined;
}

/** `%SystemRoot%\System32\<exe>` from the daemon's env; never `ComSpec`/PATH, which say where to look, not what Windows is. */
function system32(env: Readonly<Record<string, string | undefined>>, exe: string): string {
  const root = envLookup(env, 'SystemRoot') ?? 'C:\\Windows';
  return `${trimTrailingSeparators(root, '\\')}\\System32\\${exe}`;
}

/** Characters cmd.exe acts on even inside double quotes, or that end the line; an argument carrying one is refused, never escaped. */
const BATCH_UNSAFE = /["%!\r\n\0]/;

/**
 * One argument, double-quoted so that cmd.exe treats it as literal text AND
 * the program the batch file hands it to (via `%*`, parsed by the C runtime's
 * rules) reads back the same string: a run of backslashes before the closing
 * quote is doubled so it cannot escape it. Throws on `BATCH_UNSAFE`.
 */
function quoteBatchArgument(arg: string): string {
  if (BATCH_UNSAFE.test(arg)) throw new Error(`exec-runner: refusing a batch-file argument containing " % ! or a line break: ${JSON.stringify(arg)}`);
  const trailing = countTrailing(arg, '\\');
  return `"${arg}${'\\'.repeat(trailing)}"`;
}

/**
 * The cmd.exe arguments that run `script` (a resolved `.cmd`/`.bat`) with
 * `args`, for `spawn(cmd.exe, …, { windowsVerbatimArguments: true })`:
 * `/d` skips AutoRun commands from the registry, `/v:off` forces delayed
 * expansion off whatever the registry says, `/s /c "…"` strips exactly the
 * outer quotes and runs the rest as written. Exported for its tests.
 */
export function windowsBatchCommandLine(script: string, args: readonly string[]): string[] {
  if (BATCH_UNSAFE.test(script)) throw new Error(`exec-runner: refusing a batch-file path containing " % ! or a line break: ${script}`);
  const line = [`"${script}"`, ...args.map(quoteBatchArgument)].join(' ');
  return ['/d', '/s', '/v:off', '/c', `"${line}"`];
}

const isBatchFile = (path: string): boolean => /\.(cmd|bat)$/i.test(path);

/** The child's env on Windows: the request's (backstopped case-insensitively), the baseline over it, PATH last. */
function windowsChildEnv(request: Readonly<Record<string, string>>, daemonEnv: Readonly<Record<string, string | undefined>>, path: string): Record<string, string> {
  const hooks = Object.keys(request).filter((name) => isHardDeniedEnvVar(name.toUpperCase()));
  if (hooks.length > 0) throw new Error(`exec-runner: refusing to spawn with hard-denied env (${hooks.join(', ')})`);
  const baseline = new Set(WINDOWS_BASELINE_ENV.map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(request)) if (!baseline.has(name.toUpperCase())) env[name] = value;
  for (const name of WINDOWS_BASELINE_ENV) {
    const value = envLookup(daemonEnv, name);
    if (value !== undefined) env[name] = value;
  }
  env.PATH = path;
  return env;
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal !== null) return 128 + (osConstants.signals[signal] ?? 0);
  return -1;
}

/** Bounded, shared budget across both streams; drains past the cap so the child never blocks. */
function collect(stream: Readable | null, budget: { remaining: number; truncated: boolean }): Promise<Buffer> {
  if (stream === null) return Promise.resolve(Buffer.alloc(0));
  const chunks: Buffer[] = [];
  return new Promise((resolve) => {
    stream.on('data', (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (budget.remaining <= 0) {
        budget.truncated = true;
        return;
      }
      if (bytes.length > budget.remaining) {
        chunks.push(bytes.subarray(0, budget.remaining));
        budget.remaining = 0;
        budget.truncated = true;
        return;
      }
      chunks.push(bytes);
      budget.remaining -= bytes.length;
    });
    const done = () => resolve(Buffer.concat(chunks));
    stream.on('end', done);
    stream.on('close', done);
    stream.on('error', done);
  });
}

export function createExecRunner(deps: ExecRunnerDeps): ExecRunner {
  /**
   * Killable pid → its run's "arm the grace timer". On Windows an entry is
   * dropped the moment the child EXITS: the pid then belongs to nobody, the
   * OS may hand it to an unrelated process, and `taskkill /T /F` on it would
   * end that process's whole tree (CodeRabbit on #3057). On POSIX the entry
   * stays until the run ends — the kill there targets the process GROUP,
   * which outlives its leader while any member holds it and cannot be
   * reused until it is empty.
   */
  const live = new Map<number, () => void>();
  /** Every in-flight run's "arm the grace timer", killable or not — Stop completes them all. */
  const runs = new Set<() => void>();
  const graceMs = deps.killGraceMs ?? KILL_GRACE_MS;
  const windows = deps.resolver.platform === 'win32';

  const kill = (pid: number) => {
    try {
      deps.killGroup(pid, 'SIGKILL');
    } catch {
      // Already gone (ESRCH) — nothing to do.
    }
    live.get(pid)?.();
  };

  return {
    liveCount: () => live.size,
    killAll() {
      let killed = 0;
      for (const pid of [...live.keys()]) {
        kill(pid);
        killed += 1;
      }
      // A run whose child already exited (Windows) has nothing left to signal, but may still be held open by its pipes.
      for (const armGrace of [...runs]) armGrace();
      return killed;
    },
    async run(request) {
      if (request.op !== 'exec' || typeof request.cmd !== 'string' || request.cmd.length === 0) {
        throw new Error('exec-runner: refusing a request that is not an executable exec');
      }
      const hooks = Object.keys(request.env).filter(isHardDeniedEnvVar);
      if (hooks.length > 0) throw new Error(`exec-runner: refusing to spawn with hard-denied env (${hooks.join(', ')})`);

      const command = resolveCommand(request.cmd, deps.resolver);
      if (command === null) {
        // Windows: `sh` is how the agent's bash tool runs everything — say what to install, not just "not found".
        const why = deps.resolver.platform === 'win32' && isPosixShellName(request.cmd) ? NO_POSIX_SHELL_MESSAGE : `command not found: ${request.cmd}`;
        return { exitCode: EXIT_NOT_FOUND, stdout: Buffer.alloc(0), stderr: Buffer.from(`${why}\n`), truncated: false, timedOut: false };
      }

      const cwd = platformPaths(deps.resolver.platform).toNative(request.cwd);
      const env: Record<string, string> = windows ? windowsChildEnv(request.env, deps.resolver.env, enhancedPath(deps.resolver)) : { ...request.env, PATH: enhancedPath(deps.resolver) };
      const base = { cwd, env, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true } as const;
      const child = windows && isBatchFile(command)
        ? deps.spawn(system32(deps.resolver.env, 'cmd.exe'), windowsBatchCommandLine(command, request.args ?? []), { ...base, windowsVerbatimArguments: true })
        : deps.spawn(command, request.args ?? [], base);
      const pid = child.pid;
      let forceClose: () => void = () => undefined;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      // Once killed, the run completes within the grace period whether or not the pipes ever close.
      const afterKill = () => {
        if (graceTimer === undefined) graceTimer = setTimeout(() => forceClose(), graceMs);
      };
      if (pid !== undefined) live.set(pid, afterKill);
      runs.add(afterKill);
      child.on('exit', () => {
        // Windows: the pid is no longer ours — never signal it again (POSIX keeps the group; see `live`).
        if (windows && pid !== undefined && live.get(pid) === afterKill) live.delete(pid);
      });

      const budget = { remaining: request.maxBytes, truncated: false };
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        // Signal only a pid that is still this run's; an exited Windows child is not, so just complete within the grace.
        if (pid !== undefined && live.get(pid) === afterKill) kill(pid);
        else afterKill();
      }, request.timeoutMs);

      const stdout = collect(child.stdout, budget);
      const stderr = collect(child.stderr, budget);
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error: Error | null }>((resolve) => {
        child.on('error', (error) => {
          // A failed spawn never runs anything; its pipes will never end on their own.
          child.stdout?.destroy();
          child.stderr?.destroy();
          resolve({ code: null, signal: null, error });
        });
        child.on('close', (code, signal) => resolve({ code, signal, error: null }));
        forceClose = () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          resolve({ code: null, signal: 'SIGKILL', error: null });
        };
      });

      try {
        const result = await closed;
        const [out, err] = await Promise.all([stdout, stderr]);
        if (result.error !== null) {
          return { exitCode: EXIT_CANNOT_EXECUTE, stdout: out, stderr: Buffer.concat([err, Buffer.from(`${result.error.message}\n`)]), truncated: budget.truncated, timedOut };
        }
        return { exitCode: exitCodeOf(result.code, result.signal), stdout: out, stderr: err, truncated: budget.truncated, timedOut };
      } finally {
        clearTimeout(timer);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        runs.delete(afterKill);
        // Only THIS run's entry: after a Windows exit the pid may already belong to a newer run.
        if (pid !== undefined && live.get(pid) === afterKill) live.delete(pid);
      }
    },
  };
}

/**
 * Windows' tree kill: `taskkill /PID <pid> /T /F`, started and not awaited —
 * the killed child's own `close` is what the runner waits for. A failure to
 * start it surfaces as a throw the caller already treats as "already gone".
 */
export function windowsKillTree(spawn: SpawnLike, daemonEnv: Readonly<Record<string, string | undefined>>): (pid: number) => void {
  return (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`exec-runner: refusing to kill pid ${pid}`);
    const taskkill = spawn(system32(daemonEnv, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { cwd: system32(daemonEnv, ''), env: windowsChildEnv({}, daemonEnv, ''), detached: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    taskkill.on('error', () => undefined);
    taskkill.stdout?.resume();
    taskkill.stderr?.resume();
  };
}

/** The production runner: real `spawn`, real process-group (POSIX) or process-tree (Windows) kill, real filesystem for PATH resolution. */
export function createNodeExecRunner(resolver: CommandResolverDeps): ExecRunner {
  const spawn = nodeSpawn as unknown as SpawnLike;
  const killTree = windowsKillTree(spawn, resolver.env);
  return createExecRunner({
    spawn,
    killGroup: resolver.platform === 'win32' ? (pid) => killTree(pid) : (pid, signal) => process.kill(-pid, signal),
    resolver,
  });
}

/** The bundled Desktop helper takes one scoped file operation over stdin. */
export function callDesktopFileHelper(executable: string, action: 'fs-read' | 'fs-write', payload: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile(executable, [action], {
      signal, windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout) => resolve(error ? null : stdout));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(payload);
  });
}

/**
 * macOS: the folder at `root` as the bundled Desktop helper sees it — its
 * device number, inode and the UUID of its volume, which Node cannot read.
 * `null` when no folder is there or it could not be looked at.
 */
export function identifyDesktopFolder(executable: string, root: string): { device: string; inode: string; volume?: string } | null {
  try {
    const found: unknown = JSON.parse(execFileSync(executable, ['identify'], {
      input: root, encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
    }));
    if (typeof found !== 'object' || found === null || !('device' in found) || !('inode' in found)) return null;
    const { device, inode } = found;
    if (typeof device !== 'string' || typeof inode !== 'string') return null;
    return { device, inode, ...('volume' in found && typeof found.volume === 'string' && { volume: found.volume }) };
  } catch {
    return null;
  }
}

/**
 * Every process whose controlling terminal is `shellPid`'s (POSIX) — a local
 * terminal's whole tree, including background jobs an interactive shell put in
 * process groups of their own, which signalling the shell's group misses.
 * Read with `ps` (no session-id listing is portable to macOS). Lives here
 * because this is the daemon's one file allowed to start a process. A process
 * that detached from the terminal on purpose (`setsid`, a daemonizing server)
 * is not on it and is left alone. `[]` when the shell has no terminal or `ps`
 * fails: the caller still signals the shell's group.
 */
export function terminalProcessIds(shellPid: number): number[] {
  try {
    const tty = execFileSync('ps', ['-o', 'tty=', '-p', String(shellPid)], { encoding: 'utf8', timeout: 2_000 }).trim();
    if (tty === '' || tty === '?' || tty === '??') return [];
    return execFileSync('ps', ['-A', '-o', 'pid=,tty='], { encoding: 'utf8', timeout: 2_000 })
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([pid, onTty]) => onTty === tty && pid !== undefined && /^\d+$/.test(pid))
      .map(([pid]) => Number(pid))
      .filter((pid) => pid !== process.pid);
  } catch {
    return [];
  }
}
