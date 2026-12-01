/**
 * The PTY runner (M2) — the ONLY file in the daemon that touches the native
 * PTY library (`@lydell/node-pty`; a grep test pins that, beside the
 * `child_process` rule for `exec-runner.ts`). It starts an interactive
 * terminal for a `NormalizedRequest` that `decideExecution` returned as
 * `allow` for `pty_open`, and nothing else: the type is the contract.
 *
 * What the terminal runs is the request's command, or — when the grant named
 * none — the owner's own login shell (`$SHELL -l` on POSIX, `%ComSpec%` on
 * Windows). It starts in the CONFINED cwd, exactly like an exec.
 *
 * WHAT THE SHELL SEES. The request's env is the scrubbed one (`scrubEnv`), and
 * a PTY grant names none, so on its own a shell would start without HOME,
 * USER or a locale — unusable. The runner therefore adds a small baseline
 * from the DAEMON's own environment (`PTY_BASELINE_ENV`: who the owner is and
 * how their terminal should behave), never from anything the server sent,
 * plus the runner's PATH and `TERM`. Even so, the hard-deny backstop
 * (`isHardDeniedEnvVar`) is re-asserted on the final map: defence in depth on
 * the one line that spawns, as in `exec-runner.ts`.
 *
 * NO TIMEOUT. A terminal lives until the person closes it, the shell exits,
 * the owner presses Stop, the enrollment is revoked or the daemon stops.
 * `killAll` is what those last three call: on POSIX node-pty makes the shell
 * a session (and process-group) leader, so signalling `-pid` reaches every
 * descendant; on Windows closing the ConPTY ends its console processes.
 *
 * Optional by construction: the library is native, so it is loaded lazily
 * ({@link loadNodePtyRunner}). A machine where it cannot load advertises
 * `pty: false` and every `pty_open` is refused by the core as
 * `op_not_advertised` — a missing capability is said, never faked
 * (invariant 12).
 */
import type { NormalizedRequest } from './lib-core.js';
import { isHardDeniedEnvVar } from './lib-core.js';
import { enhancedPath, resolveCommand, type CommandResolverDeps } from './command-resolver.js';
import { platformPaths } from './platform-paths.js';
import { terminalProcessIds } from './exec-runner.js';

/** The slice of node-pty's `IPty` the runner uses; a test fake implements it. */
export interface NativePty {
  readonly pid: number;
  onData(listener: (data: string | Uint8Array) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  /** Stop reading the terminal's output (the shell blocks on a full PTY, as on a real terminal under XOFF). */
  pause(): void;
  resume(): void;
}

export interface NativePtyOptions {
  readonly name: string;
  readonly cols: number;
  readonly rows: number;
  readonly cwd: string;
  readonly env: Record<string, string>;
  /** Raw bytes out: the stream is relayed as base64, never re-decoded as text here. */
  readonly encoding: null;
}

export type SpawnPty = (file: string, args: readonly string[], options: NativePtyOptions) => NativePty;

export interface PtyRunnerDeps {
  readonly spawnPty: SpawnPty;
  readonly resolver: CommandResolverDeps;
  /** Signal a POSIX process group; defaults to `process.kill(-pid, signal)`. */
  readonly killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  /**
   * POSIX: every process on the shell's terminal (`terminalProcessIds`). An
   * interactive shell with job control runs each job in its OWN process group,
   * so ending a terminal by signalling the shell's group alone would leave
   * `sleep 60 &` running on the owner's computer after PageSpace said the
   * terminal ended. Absent: the shell's group only.
   */
  readonly terminalPids?: (shellPid: number) => number[];
  /** Signal one process; defaults to `process.kill(pid, signal)`. */
  readonly killPid?: (pid: number, signal: NodeJS.Signals) => void;
}

/** The signals that END a terminal (close, Stop, revoke, disconnect) — these reach its whole tree, not just the shell's group. */
const ENDING_SIGNALS: ReadonlySet<NodeJS.Signals> = new Set(['SIGHUP', 'SIGTERM', 'SIGKILL']);

/** A running terminal, as the session layer sees it. */
export interface PtyProcess {
  onData(listener: (chunk: Buffer) => void): void;
  /** Fires once, with the shell's exit code (128+n for a signal). */
  onExit(listener: (code: number) => void): void;
  write(bytes: Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal: NodeJS.Signals): void;
  /** Flow control: stop / restart reading output while the socket it is sent on drains. Lossless. */
  pause(): void;
  resume(): void;
}

export interface PtyRunner {
  start(request: NormalizedRequest, size: { readonly cols: number; readonly rows: number }): PtyProcess;
  /** End every live terminal (Stop, revoke, shutdown). @returns how many were ended. */
  killAll(): number;
  liveCount(): number;
}

/** What a terminal inherits from the DAEMON's environment (never the request's): who the owner is and how their terminal behaves. */
export const PTY_BASELINE_ENV: readonly string[] = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'];

const TERM_NAME = 'xterm-256color';
const EXIT_NOT_FOUND = 127;

function envLookup(env: Readonly<Record<string, string | undefined>>, name: string, windows: boolean): string | undefined {
  const exact = env[name];
  if (exact !== undefined || !windows) return exact;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === upper && value !== undefined) return value;
  return undefined;
}

/**
 * The terminal's env: the request's (already scrubbed — and backstopped here,
 * since it is the only part the server could have influenced), then the
 * daemon baseline over it, then PATH and TERM. The baseline legitimately
 * includes names the WIRE may never set (`HOME`, `TMPDIR`): the deny list
 * exists to stop the server redirecting a shell's startup files, and these
 * values are the owner's own, read from this process.
 */
export function ptyChildEnv(request: Readonly<Record<string, string>>, resolver: CommandResolverDeps): Record<string, string> {
  const windows = resolver.platform === 'win32';
  const hooks = Object.keys(request).filter((key) => isHardDeniedEnvVar(windows ? key.toUpperCase() : key));
  if (hooks.length > 0) throw new Error(`pty-runner: refusing to spawn with hard-denied env (${hooks.join(', ')})`);
  const env: Record<string, string> = { ...request };
  for (const name of PTY_BASELINE_ENV) {
    const value = envLookup(resolver.env, name, windows);
    if (value !== undefined) env[name] = value;
  }
  env.PATH = enhancedPath(resolver);
  env.TERM = TERM_NAME;
  env.COLORTERM = 'truecolor';
  return env;
}

/**
 * The program a terminal runs: the request's command (resolved on PATH), or
 * the owner's login shell. `null` when the named command does not exist.
 */
export function ptyCommand(request: NormalizedRequest, resolver: CommandResolverDeps): { file: string; args: readonly string[] } | null {
  const windows = resolver.platform === 'win32';
  if (request.cmd !== undefined && request.cmd.length > 0) {
    const file = resolveCommand(request.cmd, resolver);
    return file === null ? null : { file, args: request.args ?? [] };
  }
  if (windows) return { file: envLookup(resolver.env, 'ComSpec', true) ?? 'C:\\Windows\\System32\\cmd.exe', args: [] };
  const shell = resolver.env.SHELL;
  const file = shell !== undefined && shell.startsWith('/') && resolver.isExecutableFile(shell) ? shell : resolver.isExecutableFile('/bin/bash') ? '/bin/bash' : '/bin/sh';
  return { file, args: ['-l'] };
}

export function createPtyRunner(deps: PtyRunnerDeps): PtyRunner {
  const live = new Map<number, NativePty>();
  const windows = deps.resolver.platform === 'win32';
  const killGroup = deps.killGroup ?? ((pid: number, signal: NodeJS.Signals) => process.kill(-pid, signal));
  const killPid = deps.killPid ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));

  const end = (pty: NativePty, signal: NodeJS.Signals) => {
    if (!windows) {
      // Read the tree BEFORE the shell goes: its terminal is how its jobs are found.
      const tree = ENDING_SIGNALS.has(signal) ? (deps.terminalPids?.(pty.pid) ?? []) : [];
      for (const pid of tree) {
        if (pid === pty.pid) continue;
        try {
          killPid(pid, signal);
        } catch {
          // Already gone.
        }
      }
      try {
        killGroup(pty.pid, signal);
        return;
      } catch {
        // No group (already gone) — fall through to the PTY's own kill.
      }
    }
    try {
      pty.kill(windows ? undefined : signal);
    } catch {
      // Already gone.
    }
  };

  return {
    liveCount: () => live.size,
    killAll() {
      let killed = 0;
      for (const pty of [...live.values()]) {
        end(pty, 'SIGKILL');
        killed += 1;
      }
      live.clear();
      return killed;
    },
    start(request, size) {
      if (request.op !== 'pty_open') throw new Error('pty-runner: refusing a request that is not a pty_open');
      const env = ptyChildEnv(request.env, deps.resolver);
      const command = ptyCommand(request, deps.resolver);
      const dataListeners: ((chunk: Buffer) => void)[] = [];
      const exitListeners: ((code: number) => void)[] = [];
      let exited: number | null = null;
      const fireExit = (code: number) => {
        if (exited !== null) return;
        exited = code;
        for (const listener of exitListeners) listener(code);
      };

      if (command === null) {
        // The named program does not exist: say so in the terminal and exit 127, like a shell would.
        const message = Buffer.from(`command not found: ${request.cmd ?? ''}\r\n`);
        queueMicrotask(() => {
          for (const listener of dataListeners) listener(message);
          fireExit(EXIT_NOT_FOUND);
        });
        return {
          onData: (listener) => void dataListeners.push(listener),
          onExit: (listener) => void (exited === null ? exitListeners.push(listener) : listener(exited)),
          write: () => undefined,
          resize: () => undefined,
          kill: () => undefined,
          pause: () => undefined,
          resume: () => undefined,
        };
      }

      const pty = deps.spawnPty(command.file, command.args, {
        name: TERM_NAME,
        cols: size.cols,
        rows: size.rows,
        cwd: platformPaths(deps.resolver.platform).toNative(request.cwd),
        env,
        encoding: null,
      });
      live.set(pty.pid, pty);
      pty.onData((data) => {
        const chunk = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
        for (const listener of dataListeners) listener(chunk);
      });
      pty.onExit(({ exitCode, signal }) => {
        if (live.get(pty.pid) === pty) live.delete(pty.pid);
        fireExit(signal !== undefined && signal > 0 ? 128 + signal : exitCode);
      });
      return {
        onData: (listener) => void dataListeners.push(listener),
        onExit: (listener) => void (exited === null ? exitListeners.push(listener) : listener(exited)),
        write: (bytes) => {
          if (exited === null) pty.write(bytes);
        },
        resize: (cols, rows) => {
          if (exited === null) pty.resize(cols, rows);
        },
        kill: (signal) => {
          if (exited === null && live.get(pty.pid) === pty) end(pty, signal);
        },
        pause: () => {
          if (exited === null) pty.pause();
        },
        resume: () => {
          if (exited === null) pty.resume();
        },
      };
    },
  };
}

/**
 * The production runner, or `null` when the native library cannot load on
 * this machine (the daemon then advertises `pty: false`).
 */
export async function loadNodePtyRunner(resolver: CommandResolverDeps): Promise<PtyRunner | null> {
  try {
    const mod = (await import('@lydell/node-pty')) as unknown as { spawn?: SpawnPty; default?: { spawn?: SpawnPty } };
    const spawn = mod.spawn ?? mod.default?.spawn;
    if (typeof spawn !== 'function') return null;
    return createPtyRunner({ spawnPty: (file, args, options) => spawn(file, [...args], options), resolver, terminalPids: terminalProcessIds });
  } catch {
    return null;
  }
}
