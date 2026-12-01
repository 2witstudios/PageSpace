/**
 * The PTY runner (M2): what program a terminal runs, with what environment,
 * where — and that it only ever runs an allowed `pty_open`. One test drives
 * the REAL native library end to end (skipped where it cannot load).
 */
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedRequest } from '../lib-core.js';
import type { CommandResolverDeps } from '../command-resolver.js';
import { createPtyRunner, loadNodePtyRunner, ptyChildEnv, ptyCommand, type NativePty, type SpawnPty } from '../pty-runner.js';

const resolver = (over: Partial<CommandResolverDeps> = {}): CommandResolverDeps => ({
  platform: 'darwin',
  env: { SHELL: '/bin/zsh', HOME: '/Users/o', USER: 'o', LANG: 'en_US.UTF-8', TMPDIR: '/tmp/o', PATH: '/usr/bin:/bin', SECRET_TOKEN: 'x' },
  isExecutableFile: (path) => ['/bin/zsh', '/bin/bash', '/bin/sh', '/usr/bin/vim'].includes(path),
  isDirectory: () => true,
  listDir: () => [],
  ...over,
});

const pty = (over: Partial<NormalizedRequest> = {}): NormalizedRequest => ({ op: 'pty_open', args: [], cwd: '/real/proj', paths: [], env: {}, timeoutMs: 1000, maxBytes: 1000, clamped: false, ...over });

function fakeSpawn() {
  const handlers: { data?: (d: string | Uint8Array) => void; exit?: (e: { exitCode: number; signal?: number }) => void } = {};
  const native: NativePty = {
    pid: 4321,
    onData: (listener) => void (handlers.data = listener),
    onExit: (listener) => void (handlers.exit = listener),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  };
  const spawn = vi.fn<SpawnPty>(() => native);
  return { spawn, native, handlers };
}

describe('ptyCommand', () => {
  it('given no command, should run the owner\'s login shell from $SHELL', () => {
    expect(ptyCommand(pty(), resolver())).toEqual({ file: '/bin/zsh', args: ['-l'] });
  });

  it('given a $SHELL that is not an executable absolute path, should fall back to /bin/bash', () => {
    expect(ptyCommand(pty(), resolver({ env: { SHELL: 'zsh' } }))).toEqual({ file: '/bin/bash', args: ['-l'] });
  });

  it('given a named command, should resolve it on PATH with its args; an unknown one is null', () => {
    expect(ptyCommand(pty({ cmd: 'vim', args: ['a.txt'] }), resolver())).toEqual({ file: '/usr/bin/vim', args: ['a.txt'] });
    expect(ptyCommand(pty({ cmd: 'nope' }), resolver())).toBeNull();
  });

  it('on Windows with no command, should run %ComSpec%', () => {
    expect(ptyCommand(pty(), resolver({ platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } }))).toEqual({ file: 'C:\\Windows\\System32\\cmd.exe', args: [] });
  });
});

describe('ptyChildEnv', () => {
  it('should give the shell the DAEMON\'s identity baseline, its own PATH and a TERM — and nothing else from the daemon', () => {
    const env = ptyChildEnv({}, resolver());
    expect(env).toMatchObject({ HOME: '/Users/o', USER: 'o', SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', TMPDIR: '/tmp/o', TERM: 'xterm-256color' });
    expect(env.PATH).toEqual(expect.any(String));
    expect(env).not.toHaveProperty('SECRET_TOKEN');
  });

  it('given a hard-denied variable in the REQUEST env, should refuse to spawn (defence in depth)', () => {
    expect(() => ptyChildEnv({ LD_PRELOAD: '/evil.so' }, resolver())).toThrow(/hard-denied/);
    expect(() => ptyChildEnv({ HOME: '/attacker' }, resolver())).toThrow(/hard-denied/);
  });
});

describe('createPtyRunner', () => {
  it('should refuse anything that is not a pty_open', () => {
    const { spawn } = fakeSpawn();
    const runner = createPtyRunner({ spawnPty: spawn, resolver: resolver() });
    expect(() => runner.start(pty({ op: 'exec' as NormalizedRequest['op'] }), { cols: 80, rows: 24 })).toThrow(/not a pty_open/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('should spawn in the confined cwd with the size, relay bytes both ways, and report the exit', () => {
    const { spawn, native, handlers } = fakeSpawn();
    const runner = createPtyRunner({ spawnPty: spawn, resolver: resolver() });
    const proc = runner.start(pty(), { cols: 100, rows: 30 });
    expect(spawn).toHaveBeenCalledWith('/bin/zsh', ['-l'], expect.objectContaining({ cwd: '/real/proj', cols: 100, rows: 30, encoding: null, name: 'xterm-256color' }));
    const seen: Buffer[] = [];
    const exits: number[] = [];
    proc.onData((chunk) => seen.push(chunk));
    proc.onExit((code) => exits.push(code));
    handlers.data?.(new Uint8Array([104, 105]));
    expect(Buffer.concat(seen).toString()).toBe('hi');
    proc.write(Buffer.from('x'));
    expect(native.write).toHaveBeenCalledWith(Buffer.from('x'));
    expect(runner.liveCount()).toBe(1);
    handlers.exit?.({ exitCode: 0, signal: 9 });
    expect(exits).toEqual([137]);
    expect(runner.liveCount()).toBe(0);
  });

  it('killAll should signal every live terminal\'s whole process group (POSIX)', () => {
    const { spawn } = fakeSpawn();
    const killGroup = vi.fn();
    const runner = createPtyRunner({ spawnPty: spawn, resolver: resolver(), killGroup });
    runner.start(pty(), { cols: 80, rows: 24 });
    expect(runner.killAll()).toBe(1);
    expect(killGroup).toHaveBeenCalledWith(4321, 'SIGKILL');
  });

  it('given an ENDING signal, should signal every process on the terminal (jobs in their own groups) as well as the shell\'s group; a plain signal reaches the group only', () => {
    const { spawn } = fakeSpawn();
    const killGroup = vi.fn();
    const killPid = vi.fn();
    const terminalPids = vi.fn(() => [4321, 5000, 5001]);
    const runner = createPtyRunner({ spawnPty: spawn, resolver: resolver(), killGroup, killPid, terminalPids });
    const proc = runner.start(pty(), { cols: 80, rows: 24 });
    proc.kill('SIGINT');
    expect({ group: killGroup.mock.calls, pids: killPid.mock.calls }).toEqual({ group: [[4321, 'SIGINT']], pids: [] });
    runner.killAll();
    // The jobs (not the shell itself, which its group covers), then the shell's group.
    expect(killPid.mock.calls).toEqual([[5000, 'SIGKILL'], [5001, 'SIGKILL']]);
    expect(killGroup).toHaveBeenLastCalledWith(4321, 'SIGKILL');
  });

  it('given a command that does not exist, should print "command not found" and exit 127 without spawning', async () => {
    const { spawn } = fakeSpawn();
    const runner = createPtyRunner({ spawnPty: spawn, resolver: resolver() });
    const proc = runner.start(pty({ cmd: 'nope' }), { cols: 80, rows: 24 });
    const out: Buffer[] = [];
    const exit = new Promise<number>((resolve) => proc.onExit(resolve));
    proc.onData((chunk) => out.push(chunk));
    expect(await exit).toBe(127);
    expect(Buffer.concat(out).toString()).toMatch(/command not found: nope/);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('the real native library', async () => {
  const realResolver = resolver({ env: { ...process.env, SHELL: '/bin/sh' } as Record<string, string>, isExecutableFile: (path) => path === '/bin/sh' || path === '/bin/echo' });
  const runner = process.platform === 'win32' ? null : await loadNodePtyRunner(realResolver);
  it.skipIf(runner === null)('runs a real terminal end to end: output arrives, input is read, exit is reported', async () => {
    const proc = runner!.start(pty({ cmd: '/bin/sh', args: ['-c', 'read line; echo "got:$line"'], cwd: process.cwd() }), { cols: 80, rows: 24 });
    const out: Buffer[] = [];
    proc.onData((chunk) => out.push(chunk));
    const exit = new Promise<number>((resolve) => proc.onExit(resolve));
    proc.write(Buffer.from('hello\r'));
    expect(await exit).toBe(0);
    expect(Buffer.concat(out).toString()).toMatch(/got:hello/);
  });

  const bashRunner = process.platform === 'win32' ? null : await loadNodePtyRunner(resolver({ env: { ...process.env, SHELL: '/bin/bash' } as Record<string, string>, isExecutableFile: (path) => path === '/bin/bash' }));
  it.skipIf(bashRunner === null)('ending a terminal also ends a background job that job control put in its own process group', { timeout: 15_000 }, async () => {
    // `set -m`: job control, so `sleep` gets a process group of its own — the case a group kill misses.
    const proc = bashRunner!.start(pty({ cmd: '/bin/bash', args: ['-c', 'set -m; sleep 300 & echo "JOB:$!"; wait'], cwd: process.cwd() }), { cols: 80, rows: 24 });
    const out: Buffer[] = [];
    proc.onData((chunk) => out.push(chunk));
    let job = 0;
    for (let i = 0; i < 200 && job === 0; i += 1) {
      job = Number(/JOB:(\d+)/.exec(Buffer.concat(out).toString())?.[1] ?? 0);
      if (job === 0) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(job).toBeGreaterThan(0);
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive(job)).toBe(true);
    bashRunner!.killAll();
    for (let i = 0; i < 200 && alive(job); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(alive(job)).toBe(false);
  });
});
