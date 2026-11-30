import { describe, expect, it, vi, type Mock } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn as realSpawn } from 'node:child_process';
import type { NormalizedRequest } from '@pagespace/lib/env-bridge/decide-execution';
import { createExecRunner, windowsBatchCommandLine, windowsKillTree, type SpawnedChild, type SpawnLike } from '../exec-runner.js';
import type { CommandResolverDeps } from '../command-resolver.js';

const REQUEST: NormalizedRequest = { op: 'exec', cmd: 'tool', args: ['--x'], cwd: '/work', paths: [], env: { CI: '1' }, timeoutMs: 1_000, maxBytes: 16, clamped: false };

const resolver: CommandResolverDeps = {
  platform: 'darwin',
  env: { PATH: '/bin' },
  isExecutableFile: (path) => path === '/usr/local/bin/tool',
  isDirectory: () => false,
  listDir: () => [],
};

function fakeChild(pid = 4242): SpawnedChild & EventEmitter & { stdout: PassThrough; stderr: PassThrough } {
  const child = new EventEmitter() as SpawnedChild & EventEmitter & { stdout: PassThrough; stderr: PassThrough };
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

function deps(): { spawn: Mock<SpawnLike>; killGroup: Mock<(pid: number, signal: NodeJS.Signals) => void>; resolver: CommandResolverDeps } {
  return { spawn: vi.fn<SpawnLike>(), killGroup: vi.fn<(pid: number, signal: NodeJS.Signals) => void>(), resolver };
}

describe('exec-runner — the ONLY child_process call site; runs a NormalizedRequest and nothing else', () => {
  it('given an allow, should spawn the RESOLVED command with the normalized cwd and ONLY the normalized env plus PATH, detached (own process group)', async () => {
    const d = deps();
    const child = fakeChild();
    d.spawn.mockReturnValue(child);
    const runner = createExecRunner(d);
    const done = runner.run(REQUEST);
    child.stdout.end('hi');
    child.stderr.end('');
    child.emit('close', 0, null);
    const outcome = await done;
    expect(d.spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = d.spawn.mock.calls[0]!;
    expect(command).toBe('/usr/local/bin/tool');
    expect(args).toEqual(['--x']);
    expect(options.cwd).toBe('/work');
    expect(options.detached).toBe(true);
    expect(Object.keys(options.env).sort()).toEqual(['CI', 'PATH']);
    expect(options.env.PATH).toContain('/usr/local/bin');
    expect(outcome).toMatchObject({ exitCode: 0, truncated: false, timedOut: false });
    expect(outcome.stdout.toString()).toBe('hi');
  });

  it('given a request whose env somehow carries a loader hook (LD_PRELOAD), should REFUSE to spawn — defence in depth behind scrubEnv', async () => {
    const d = deps();
    const runner = createExecRunner(d);
    await expect(runner.run({ ...REQUEST, env: { LD_PRELOAD: '/evil.so' } })).rejects.toThrow(/LD_PRELOAD/);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it('given anything but an exec request, should refuse without spawning', async () => {
    const d = deps();
    const runner = createExecRunner(d);
    await expect(runner.run({ ...REQUEST, op: 'fs_read', cmd: undefined })).rejects.toThrow(/exec/);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it('given a command that does not resolve, should answer 127 without spawning', async () => {
    const d = deps();
    const runner = createExecRunner(d);
    const outcome = await runner.run({ ...REQUEST, cmd: 'nope' });
    expect(outcome.exitCode).toBe(127);
    expect(outcome.stderr.toString()).toMatch(/nope/);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it('given output beyond maxBytes, should keep the first maxBytes across both streams and flag truncated', async () => {
    const d = deps();
    const child = fakeChild();
    d.spawn.mockReturnValue(child);
    const done = createExecRunner(d).run(REQUEST);
    child.stdout.write('0123456789');
    child.stderr.write('abcdefghij');
    child.stdout.end('MORE');
    child.stderr.end();
    child.emit('close', 0, null);
    const outcome = await done;
    expect(outcome.truncated).toBe(true);
    expect(outcome.stdout.length + outcome.stderr.length).toBe(16);
  });

  it('given the child outlives timeoutMs, should SIGKILL its PROCESS GROUP and report timedOut', async () => {
    vi.useFakeTimers();
    try {
      const d = deps();
      const child = fakeChild(777);
      d.spawn.mockReturnValue(child);
      const done = createExecRunner(d).run(REQUEST);
      await vi.advanceTimersByTimeAsync(REQUEST.timeoutMs);
      expect(d.killGroup).toHaveBeenCalledWith(777, 'SIGKILL');
      child.stdout.end();
      child.stderr.end();
      child.emit('close', null, 'SIGKILL');
      const outcome = await done;
      expect(outcome.timedOut).toBe(true);
      expect(outcome.exitCode).toBe(137);
    } finally {
      vi.useRealTimers();
    }
  });

  it('given a killed child whose pipes are held open by a surviving descendant (no close ever), should complete after the kill grace with the output so far — never hang (CodeRabbit on #3057)', async () => {
    vi.useFakeTimers();
    try {
      const d = deps();
      const child = fakeChild(778);
      d.spawn.mockReturnValue(child);
      const done = createExecRunner({ ...d, killGraceMs: 2_000 }).run(REQUEST);
      child.stdout.write('partial');
      await vi.advanceTimersByTimeAsync(REQUEST.timeoutMs);
      expect(d.killGroup).toHaveBeenCalledWith(778, 'SIGKILL');
      let settled = false;
      void done.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await done;
      expect(outcome).toMatchObject({ timedOut: true, exitCode: 137 });
      expect(outcome.stdout.toString()).toBe('partial');
      expect(child.stdout.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Stop (killAll) also completes a run whose pipes never close, after the grace', async () => {
    vi.useFakeTimers();
    try {
      const d = deps();
      const child = fakeChild(779);
      d.spawn.mockReturnValue(child);
      const runner = createExecRunner({ ...d, killGraceMs: 500 });
      const done = runner.run({ ...REQUEST, timeoutMs: 60_000 });
      expect(runner.killAll()).toBe(1);
      await vi.advanceTimersByTimeAsync(500);
      expect((await done).exitCode).toBe(137);
      expect(runner.liveCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('given a spawn error (EACCES), should resolve 126 with the message rather than reject', async () => {
    const d = deps();
    const child = fakeChild();
    d.spawn.mockReturnValue(child);
    const done = createExecRunner(d).run(REQUEST);
    child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
    const outcome = await done;
    expect(outcome.exitCode).toBe(126);
    expect(outcome.stderr.toString()).toMatch(/EACCES/);
  });

  it('killAll (Ctrl-C) should SIGKILL every live process group and leave none tracked', async () => {
    const d = deps();
    const a = fakeChild(1);
    const b = fakeChild(2);
    d.spawn.mockReturnValueOnce(a).mockReturnValueOnce(b);
    const runner = createExecRunner(d);
    const ra = runner.run(REQUEST);
    const rb = runner.run(REQUEST);
    expect(runner.liveCount()).toBe(2);
    expect(runner.killAll()).toBe(2);
    expect(d.killGroup).toHaveBeenCalledWith(1, 'SIGKILL');
    expect(d.killGroup).toHaveBeenCalledWith(2, 'SIGKILL');
    for (const child of [a, b]) {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', null, 'SIGKILL');
    }
    await Promise.all([ra, rb]);
    expect(runner.liveCount()).toBe(0);
  });

  it('CONTROL (real child_process): given a real allow, should run the command and capture its output', async () => {
    const runner = createExecRunner({ spawn: realSpawn as unknown as SpawnLike, killGroup: (pid, signal) => process.kill(-pid, signal), resolver: { ...resolver, env: process.env, isExecutableFile: (p) => p === '/bin/echo' || p === '/bin/sh' } });
    const outcome = await runner.run({ ...REQUEST, cmd: '/bin/echo', args: ['real'], cwd: process.cwd(), maxBytes: 1024 });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout.toString()).toBe('real\n');
  });

  it('CONTROL (real child_process): a timed-out `sh -c "sleep 30"` must not leave the sleep orphaned — the whole group is killed', async () => {
    const runner = createExecRunner({ spawn: realSpawn as unknown as SpawnLike, killGroup: (pid, signal) => process.kill(-pid, signal), resolver: { ...resolver, env: process.env, isExecutableFile: (p) => p === '/bin/sh' } });
    const outcome = await runner.run({ ...REQUEST, cmd: '/bin/sh', args: ['-c', 'echo $$; sleep 30'], cwd: process.cwd(), timeoutMs: 200, maxBytes: 1024 });
    expect(outcome.timedOut).toBe(true);
    const shellPid = Number(outcome.stdout.toString().trim());
    expect(shellPid).toBeGreaterThan(0);
    // The shell's group is gone: signalling it fails with ESRCH.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(() => process.kill(-shellPid, 0)).toThrow(/ESRCH/);
  });
});

describe('exec-runner on Windows (F): no process groups, no execute bits, cmd shims, case-insensitive env', () => {
  const winResolver: CommandResolverDeps = {
    platform: 'win32',
    env: { Path: 'C:\\tools', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\evil\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD', TEMP: 'C:\\Users\\me\\AppData\\Local\\Temp', USERPROFILE: 'C:\\Users\\me' },
    isExecutableFile: (path) => path === 'C:\\tools\\tool.exe' || path === 'C:\\tools\\npx.cmd',
    isDirectory: () => false,
    listDir: () => [],
  };
  const WIN_REQUEST: NormalizedRequest = { ...REQUEST, cwd: '/c/Users/me/proj', env: { CI: '1' } };

  function winDeps() {
    return { spawn: vi.fn<SpawnLike>(), killGroup: vi.fn<(pid: number, signal: NodeJS.Signals) => void>(), resolver: winResolver };
  }

  async function runToClose(d: ReturnType<typeof winDeps>, request: NormalizedRequest) {
    const child = fakeChild();
    d.spawn.mockReturnValue(child);
    const done = createExecRunner(d).run(request);
    child.stdout.end('');
    child.stderr.end('');
    child.emit('close', 0, null);
    return done;
  }

  it('spawns a .exe directly, NOT detached, from the NATIVE cwd, with the scrubbed env + PATH + the OS baseline taken from the daemon (never the daemon\'s USERPROFILE)', async () => {
    const d = winDeps();
    await runToClose(d, WIN_REQUEST);
    const [command, args, options] = d.spawn.mock.calls[0]!;
    expect(command).toBe('C:\\tools\\tool.exe');
    expect(args).toEqual(['--x']);
    expect(options.cwd).toBe('C:\\Users\\me\\proj');
    expect(options.detached).toBe(false);
    expect(options.windowsVerbatimArguments).toBeUndefined();
    expect(Object.keys(options.env).sort()).toEqual(['CI', 'ComSpec', 'PATH', 'PATHEXT', 'SystemRoot', 'TEMP']);
    expect(options.env.PATH.split(';')).toContain('C:\\tools');
  });

  it('the hard-deny backstop is case-insensitive: `Path`, `node_options` and `ld_preload` are refused before anything spawns', async () => {
    for (const name of ['Path', 'node_options', 'ld_preload']) {
      const d = winDeps();
      await expect(createExecRunner(d).run({ ...WIN_REQUEST, env: { [name]: 'x' } })).rejects.toThrow(/hard-denied/);
      expect(d.spawn).not.toHaveBeenCalled();
    }
  });

  it('a request cannot override the OS baseline under another spelling (systemroot)', async () => {
    const d = winDeps();
    await runToClose(d, { ...WIN_REQUEST, env: { systemroot: 'C:\\evil' } });
    const env = d.spawn.mock.calls[0]![2].env;
    expect(env.systemroot).toBeUndefined();
    expect(env.SystemRoot).toBe('C:\\Windows');
  });

  it('a .cmd shim runs through %SystemRoot%\\System32\\cmd.exe (never ComSpec) with a pre-quoted line: /d /s /v:off /c, every argument quoted, cmd operators literal', async () => {
    const d = winDeps();
    await runToClose(d, { ...WIN_REQUEST, cmd: 'npx', args: ['tsc', 'a & calc', 'x|y', 'dir\\', ''] });
    const [command, args, options] = d.spawn.mock.calls[0]!;
    expect(command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(options.windowsVerbatimArguments).toBe(true);
    expect(args).toEqual(['/d', '/s', '/v:off', '/c', '""C:\\tools\\npx.cmd" "tsc" "a & calc" "x|y" "dir\\\\" """']);
  });

  it.each([['a quote', 'a"b'], ['a percent (expanded inside quotes)', '%PATH%'], ['a bang (delayed expansion)', 'hi!'], ['a line break', 'a\r\nb']])('a .cmd argument carrying %s is REFUSED, never escaped — nothing spawns', async (_why, arg) => {
    const d = winDeps();
    await expect(createExecRunner(d).run({ ...WIN_REQUEST, cmd: 'npx', args: [arg] })).rejects.toThrow(/batch-file argument/);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it('the same arguments are fine for a .exe (Node quotes them for CreateProcess; no shell parses them)', async () => {
    const d = winDeps();
    await runToClose(d, { ...WIN_REQUEST, args: ['%PATH%', 'a"b', 'hi!'] });
    expect(d.spawn.mock.calls[0]![1]).toEqual(['%PATH%', 'a"b', 'hi!']);
  });

  it('`sh -c …` with no POSIX shell installed answers 127 with what to install (Git for Windows), never a bare "command not found"', async () => {
    const d = winDeps();
    const outcome = await createExecRunner(d).run({ ...WIN_REQUEST, cmd: 'sh', args: ['-c', 'ls'] });
    expect(outcome.exitCode).toBe(127);
    expect(outcome.stderr.toString()).toMatch(/No POSIX shell found: install Git for Windows/);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it('a cwd with no Windows meaning is refused before anything spawns', async () => {
    const d = winDeps();
    await expect(createExecRunner(d).run({ ...WIN_REQUEST, cwd: '/etc' })).rejects.toThrow(/no meaning/);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it('a child that EXITED while a descendant holds its pipes is never signalled afterwards — the timeout does not taskkill a possibly reused pid, yet the run still completes within the grace (CodeRabbit on #3057)', async () => {
    vi.useFakeTimers();
    try {
      const d = winDeps();
      const child = fakeChild(5150);
      d.spawn.mockReturnValue(child);
      const runner = createExecRunner({ ...d, killGraceMs: 1_000 });
      const done = runner.run({ ...WIN_REQUEST, timeoutMs: 5_000 });
      child.emit('exit', 0, null);
      expect(runner.liveCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(d.killGroup).not.toHaveBeenCalled();
      expect(runner.killAll()).toBe(0);
      expect(d.killGroup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await done).toMatchObject({ timedOut: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a pid REUSED by a newer run keeps that run\'s entry when the older run finishes — Stop can still kill the newer run', async () => {
    const d = winDeps();
    const first = fakeChild(6060);
    const second = fakeChild(6060);
    d.spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const runner = createExecRunner(d);
    const firstDone = runner.run(WIN_REQUEST);
    first.emit('exit', 0, null); // Windows: 6060 is free; the OS hands it to the next spawn
    const secondDone = runner.run(WIN_REQUEST);
    first.stdout.end();
    first.stderr.end();
    first.emit('close', 0, null);
    await firstDone;
    expect(runner.liveCount()).toBe(1);
    expect(runner.killAll()).toBe(1);
    expect(d.killGroup).toHaveBeenCalledWith(6060, 'SIGKILL');
    second.stdout.end();
    second.stderr.end();
    second.emit('close', 1, null);
    await secondDone;
    expect(runner.liveCount()).toBe(0);
  });

  it('POSIX is unchanged: after the leader exits, a timeout still kills the PROCESS GROUP (it outlives its leader and is not reused while members hold it)', async () => {
    vi.useFakeTimers();
    try {
      const d = deps();
      const child = fakeChild(7070);
      d.spawn.mockReturnValue(child);
      const done = createExecRunner({ ...d, killGraceMs: 500 }).run(REQUEST);
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(REQUEST.timeoutMs);
      expect(d.killGroup).toHaveBeenCalledWith(7070, 'SIGKILL');
      await vi.advanceTimersByTimeAsync(500);
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it('windowsKillTree: taskkill /PID <pid> /T /F from System32, hidden, never for a non-positive pid', () => {
    const spawn = vi.fn<SpawnLike>().mockReturnValue(fakeChild(1));
    const kill = windowsKillTree(spawn, winResolver.env);
    kill(4242);
    const [command, args, options] = spawn.mock.calls[0]!;
    expect(command).toBe('C:\\Windows\\System32\\taskkill.exe');
    expect(args).toEqual(['/PID', '4242', '/T', '/F']);
    expect(options.windowsHide).toBe(true);
    expect(() => kill(0)).toThrow();
    expect(() => kill(-4242)).toThrow();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('windowsBatchCommandLine doubles only the backslashes before the closing quote (the C runtime would otherwise read \\" as a literal quote)', () => {
    expect(windowsBatchCommandLine('C:\\a\\b.cmd', ['C:\\dir\\', 'a\\b'])[4]).toBe('""C:\\a\\b.cmd" "C:\\dir\\\\" "a\\b""');
    expect(() => windowsBatchCommandLine('C:\\100%\\b.cmd', [])).toThrow(/batch-file path/);
  });
});
