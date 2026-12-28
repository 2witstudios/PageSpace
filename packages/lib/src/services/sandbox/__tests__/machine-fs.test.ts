import { describe, it, expect } from 'vitest';
import {
  listMachineDirectory,
  readMachineFile,
  createMachineDirectory,
  writeMachineFile,
  moveMachinePath,
  copyMachinePath,
  deleteMachinePath,
  verifyMachinePathsWithinScope,
} from '../machine-fs';
import { SPRITE_SANDBOX_CAPABILITIES, type SandboxHandle } from '../sandbox-host';
import { ACTIVITY_UNASKED_MS } from '../activity/activity-core';
import { SandboxCommandTimeoutError } from '../sandbox-client/operation-errors';
import type { RunCommandArgs, SandboxRunResult } from '../sandbox-client/types';
import type { WriteFileEntry } from '../sandbox-client/types';

/**
 * The primitives take a `SandboxHandle` as an injected dependency, so a fake
 * one — exec/readFile programmable, the PTY surface stubbed — exercises every
 * branch with zero real Sprite calls.
 */
function makeHandle(overrides: {
  exec?: (args: RunCommandArgs) => Promise<SandboxRunResult>;
  readFile?: (args: { path: string }) => Promise<Buffer | null>;
  writeFiles?: (files: WriteFileEntry[]) => Promise<void>;
}): SandboxHandle {
  return {
    capabilities: SPRITE_SANDBOX_CAPABILITIES,
    sandboxId: 'sbx-test',
    spriteInstanceId: null,
    exec: overrides.exec ?? (async () => ({ exitCode: 0, stdout: '', stderr: '' })),
    readFile: overrides.readFile ?? (async () => null),
    writeFiles: overrides.writeFiles ?? (async () => {}),
    createCheckpoint: async () => {},
    stream: async () => {
      throw new Error('stream() is not used by the fs primitives');
    },
    listStreams: async () => [],
    killSession: async () => {},
    services: {
      create: async () => {},
      list: async () => [],
      get: async () => null,
      start: async () => {},
      stop: async () => {},
      remove: async () => {},
    },
    urlInfo: async () => ({ url: null, auth: 'unknown' }),
    setUrlAuth: async () => {},
    powerState: async () => 'unknown' as const,
  };
}

/** Records every `exec` call's argv for assertions on argv shape/ordering, and checks that each one has a time limit. */
function makeExecRecorder(
  responder: (args: RunCommandArgs) => SandboxRunResult,
): { handle: SandboxHandle; calls: RunCommandArgs[] } {
  const calls: RunCommandArgs[] = [];
  const handle = makeHandle({
    exec: async ({ timeoutMs, ...args }) => {
      expect(timeoutMs).toBeGreaterThan(0);
      expect(timeoutMs).toBeLessThan(ACTIVITY_UNASKED_MS);
      calls.push(args);
      return responder(args);
    },
  });
  return { handle, calls };
}

describe('listMachineDirectory', () => {
  it('parses `ls -Ap` output into files and directories, stripping the dir slash', async () => {
    const handle = makeHandle({
      exec: async () => ({
        exitCode: 0,
        stdout: 'Dockerfile\nsrc/\n.gitignore\nnode_modules/\nREADME.md\n',
        stderr: '',
      }),
    });

    const result = await listMachineDirectory({ handle, path: '/workspace/repo' });

    expect(result).toEqual({
      ok: true,
      entries: [
        { name: 'Dockerfile', type: 'file' },
        { name: 'src', type: 'directory' },
        { name: '.gitignore', type: 'file' },
        { name: 'node_modules', type: 'directory' },
        { name: 'README.md', type: 'file' },
      ],
    });
  });

  it('invokes `ls -Ap -- <path>` so a leading-dash path is never read as a flag', async () => {
    let seen: RunCommandArgs | undefined;
    const handle = makeHandle({
      exec: async (args) => {
        seen = args;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    await listMachineDirectory({ handle, path: '-weird-dir' });

    expect(seen).toMatchObject({ cmd: 'ls', args: ['-Ap', '--', '-weird-dir'] });
  });

  it('returns an empty list for an empty directory', async () => {
    const handle = makeHandle({ exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }) });
    const result = await listMachineDirectory({ handle, path: '/workspace/repo/empty' });
    expect(result).toEqual({ ok: true, entries: [] });
  });

  it('maps a missing path (nonzero exit + "No such file") to not_found', async () => {
    const handle = makeHandle({
      exec: async () => ({
        exitCode: 2,
        stdout: '',
        stderr: "ls: cannot access '/nope': No such file or directory\n",
      }),
    });
    const result = await listMachineDirectory({ handle, path: '/nope' });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: 'not_found' });
  });

  it('maps any other nonzero exit to exec_failed and surfaces stderr detail', async () => {
    const handle = makeHandle({
      exec: async () => ({ exitCode: 1, stdout: '', stderr: 'ls: permission denied\n' }),
    });
    const result = await listMachineDirectory({ handle, path: '/root/private' });
    expect(result).toEqual({ ok: false, reason: 'exec_failed', detail: 'ls: permission denied' });
  });
});

describe('readMachineFile', () => {
  it('returns the file bytes from the handle', async () => {
    const bytes = Buffer.from('hello world', 'utf8');
    const handle = makeHandle({ readFile: async () => bytes });

    const result = await readMachineFile({ handle, path: '/workspace/repo/README.md' });

    expect(result).toEqual({ ok: true, content: bytes });
  });

  it('passes the requested path straight through to the handle', async () => {
    let seen: { path: string } | undefined;
    const handle = makeHandle({
      readFile: async (args) => {
        seen = args;
        return Buffer.from('', 'utf8');
      },
    });

    await readMachineFile({ handle, path: '/workspace/repo/src/index.ts' });

    expect(seen).toEqual({ path: '/workspace/repo/src/index.ts' });
  });

  it('maps a missing file (handle returns null) to not_found', async () => {
    const handle = makeHandle({ readFile: async () => null });
    const result = await readMachineFile({ handle, path: '/workspace/repo/missing' });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('createMachineDirectory', () => {
  it('invokes `mkdir -- <path>` and reports success on exit 0', async () => {
    const { handle, calls } = makeExecRecorder(() => ({ exitCode: 0, stdout: '', stderr: '' }));

    const result = await createMachineDirectory({ handle, path: '/workspace/repo/new-dir' });

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([{ cmd: 'mkdir', args: ['--', '/workspace/repo/new-dir'] }]);
  });

  it('a leading-dash path is passed after `--`, never read as a flag', async () => {
    const { handle, calls } = makeExecRecorder(() => ({ exitCode: 0, stdout: '', stderr: '' }));

    await createMachineDirectory({ handle, path: '-weird-dir' });

    expect(calls).toEqual([{ cmd: 'mkdir', args: ['--', '-weird-dir'] }]);
  });

  it('maps "File exists" stderr to already_exists', async () => {
    const handle = makeHandle({
      exec: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: "mkdir: cannot create directory '/workspace/repo/x': File exists\n",
      }),
    });
    const result = await createMachineDirectory({ handle, path: '/workspace/repo/x' });
    expect(result).toEqual({ ok: false, reason: 'already_exists' });
  });

  it('maps a missing parent ("No such file or directory") to not_found', async () => {
    const handle = makeHandle({
      exec: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: "mkdir: cannot create directory '/workspace/missing/x': No such file or directory\n",
      }),
    });
    const result = await createMachineDirectory({ handle, path: '/workspace/missing/x' });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });

  it('maps any other nonzero exit to exec_failed with trimmed stderr detail', async () => {
    const handle = makeHandle({
      exec: async () => ({ exitCode: 1, stdout: '', stderr: 'mkdir: permission denied\n' }),
    });
    const result = await createMachineDirectory({ handle, path: '/root/x' });
    expect(result).toEqual({ ok: false, reason: 'exec_failed', detail: 'mkdir: permission denied' });
  });
});

describe('writeMachineFile', () => {
  it('calls handle.writeFiles with the path and content, and reports success', async () => {
    let seen: WriteFileEntry[] | undefined;
    const handle = makeHandle({
      writeFiles: async (files) => {
        seen = files;
      },
    });

    const result = await writeMachineFile({
      handle,
      path: '/workspace/repo/README.md',
      content: 'hello',
    });

    expect(result).toEqual({ ok: true });
    expect(seen).toEqual([{ path: '/workspace/repo/README.md', content: 'hello' }]);
  });

  it('accepts Uint8Array content and passes it through unchanged', async () => {
    let seen: WriteFileEntry[] | undefined;
    const bytes = new Uint8Array([1, 2, 3]);
    const handle = makeHandle({
      writeFiles: async (files) => {
        seen = files;
      },
    });

    await writeMachineFile({ handle, path: '/workspace/repo/bin.dat', content: bytes });

    expect(seen).toEqual([{ path: '/workspace/repo/bin.dat', content: bytes }]);
  });

  it('folds a driver throw into exec_failed with the error message as detail', async () => {
    const handle = makeHandle({
      writeFiles: async () => {
        throw new Error('disk full');
      },
    });

    const result = await writeMachineFile({ handle, path: '/workspace/repo/x', content: 'y' });

    expect(result).toEqual({ ok: false, reason: 'exec_failed', detail: 'disk full' });
  });

  it('preflights the parent with `test -d` BEFORE writing', async () => {
    const order: string[] = [];
    const { handle, calls } = makeExecRecorder(() => {
      order.push('exec');
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const writingHandle = makeHandle({
      exec: handle.exec,
      writeFiles: async () => {
        order.push('write');
      },
    });

    const result = await writeMachineFile({ handle: writingHandle, path: '/workspace/repo/src/x.ts', content: 'y' });

    expect(result).toEqual({ ok: true });
    expect(order).toEqual(['exec', 'write']);
    expect(calls).toEqual([{ cmd: 'test', args: ['-d', '/workspace/repo/src'] }]);
  });

  it('returns not_found WITHOUT writing when the parent directory is missing — writeFiles would silently mkdir -p it back', async () => {
    let wrote = false;
    const handle = makeHandle({
      exec: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      writeFiles: async () => {
        wrote = true;
      },
    });

    const result = await writeMachineFile({ handle, path: '/workspace/gone/x.ts', content: 'y' });

    expect(result).toEqual({ ok: false, reason: 'not_found' });
    expect(wrote).toBe(false);
  });

  it('noClobber: returns already_exists WITHOUT writing when something already sits at the path', async () => {
    let wrote = false;
    const { handle } = makeExecRecorder((args) =>
      // The `test -e -o -L` existence guard answers "present"; `test -d` for
      // the parent would too, but the guard runs first and short-circuits.
      args.cmd === 'test' ? { exitCode: 0, stdout: '', stderr: '' } : { exitCode: 0, stdout: '', stderr: '' },
    );
    const writingHandle = makeHandle({
      exec: handle.exec,
      writeFiles: async () => {
        wrote = true;
      },
    });

    const result = await writeMachineFile({ handle: writingHandle, path: '/workspace/exists.txt', content: '', noClobber: true });

    expect(result).toEqual({ ok: false, reason: 'already_exists' });
    expect(wrote).toBe(false);
  });

  it('noClobber: proceeds to write when the path is free', async () => {
    let wrote = false;
    const { handle, calls } = makeExecRecorder((args) =>
      args.args?.[0] === '-e' ? { exitCode: 1, stdout: '', stderr: '' } : { exitCode: 0, stdout: '', stderr: '' },
    );
    const writingHandle = makeHandle({
      exec: handle.exec,
      writeFiles: async () => {
        wrote = true;
      },
    });

    const result = await writeMachineFile({ handle: writingHandle, path: '/workspace/new.txt', content: 'x', noClobber: true });

    expect(result).toEqual({ ok: true });
    expect(wrote).toBe(true);
    expect(calls[0]).toEqual({ cmd: 'test', args: ['-e', '/workspace/new.txt', '-o', '-L', '/workspace/new.txt'] });
  });
});

describe('verifyMachinePathsWithinScope', () => {
  it('resolves boundary, scope root, and every path in ONE `realpath -m --` exec, in order', async () => {
    const { handle, calls } = makeExecRecorder(() => ({
      exitCode: 0,
      stdout: '/workspace\n/workspace/repo\n/workspace/repo/a\n/workspace/repo/b/c\n',
      stderr: '',
    }));

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace/repo',
      paths: ['/workspace/repo/a', '/workspace/repo/b/c'],
    });

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { cmd: 'realpath', args: ['-m', '--', '/workspace', '/workspace/repo', '/workspace/repo/a', '/workspace/repo/b/c'] },
    ]);
  });

  it('rejects a path whose symlink resolution lands outside the scope, naming its index', async () => {
    const handle = makeHandle({
      exec: async () => ({
        exitCode: 0,
        stdout: '/workspace\n/workspace\n/workspace/ok\n/etc/passwd\n',
        stderr: '',
      }),
    });

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace',
      paths: ['/workspace/ok', '/workspace/link/passwd'],
    });

    expect(result).toEqual({ ok: false, reason: 'escapes', index: 1 });
  });

  it('rejects the whole request (index -1) when the SCOPE ROOT itself resolves outside the boundary', async () => {
    // /workspace/repo has been replaced with a symlink to /etc: every path
    // "contains" perfectly under the resolved root — in the wrong filesystem.
    const handle = makeHandle({
      exec: async () => ({
        exitCode: 0,
        stdout: '/workspace\n/etc\n/etc/passwd\n',
        stderr: '',
      }),
    });

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace/repo',
      paths: ['/workspace/repo/passwd'],
    });

    expect(result).toEqual({ ok: false, reason: 'escapes', index: -1 });
  });

  it('accepts a scope root that resolves to a symlinked location still INSIDE the boundary', async () => {
    const handle = makeHandle({
      exec: async () => ({
        exitCode: 0,
        stdout: '/workspace\n/workspace/actual-repo\n/workspace/actual-repo/x\n',
        stderr: '',
      }),
    });

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace/repo',
      paths: ['/workspace/repo/x'],
    });

    expect(result).toEqual({ ok: true });
  });

  it('does NOT treat a sibling with the root as a prefix (`/workspace-evil`) as in scope', async () => {
    const handle = makeHandle({
      exec: async () => ({ exitCode: 0, stdout: '/workspace\n/workspace\n/workspace-evil/x\n', stderr: '' }),
    });

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace',
      paths: ['/workspace/link/x'],
    });

    expect(result).toEqual({ ok: false, reason: 'escapes', index: 0 });
  });

  it('accepts a path that resolves to exactly the scope root', async () => {
    const handle = makeHandle({
      exec: async () => ({ exitCode: 0, stdout: '/workspace\n/workspace\n/workspace\n', stderr: '' }),
    });

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace',
      paths: ['/workspace/link-to-root'],
    });

    expect(result).toEqual({ ok: true });
  });

  it('fails CLOSED as exec_failed on a nonzero exit', async () => {
    const handle = makeHandle({
      exec: async () => ({ exitCode: 1, stdout: '', stderr: 'realpath: not found' }),
    });

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace',
      paths: ['/workspace/a'],
    });

    expect(result).toEqual({ ok: false, reason: 'exec_failed', detail: 'realpath: not found' });
  });

  it('fails CLOSED as exec_failed when the output line count does not match (e.g. a newline in a path)', async () => {
    const handle = makeHandle({
      exec: async () => ({ exitCode: 0, stdout: '/workspace\n/workspace\n/workspace/a\n/workspace/b\n', stderr: '' }),
    });

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace',
      paths: ['/workspace/a'],
    });

    expect(result).toEqual({ ok: false, reason: 'exec_failed', detail: 'unexpected realpath output shape' });
  });

  it('short-circuits ok with zero execs for an empty path list', async () => {
    const { handle, calls } = makeExecRecorder(() => ({ exitCode: 0, stdout: '', stderr: '' }));

    const result = await verifyMachinePathsWithinScope({
      handle,
      boundaryRoot: '/workspace',
      scopeRoot: '/workspace',
      paths: [],
    });

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([]);
  });
});

describe('moveMachinePath', () => {
  it('runs the `test -e -o -L` guard then `mv -T -- <from> <to>` when the destination is free', async () => {
    const { handle, calls } = makeExecRecorder((args) => {
      if (args.cmd === 'test') return { exitCode: 1, stdout: '', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    const result = await moveMachinePath({
      handle,
      fromPath: '/workspace/repo/a.txt',
      toPath: '/workspace/repo/b.txt',
    });

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { cmd: 'test', args: ['-e', '/workspace/repo/b.txt', '-o', '-L', '/workspace/repo/b.txt'] },
      { cmd: 'mv', args: ['-T', '--', '/workspace/repo/a.txt', '/workspace/repo/b.txt'] },
    ]);
  });

  it('returns already_exists without calling mv when the guard finds the destination present', async () => {
    const { handle, calls } = makeExecRecorder(() => ({ exitCode: 0, stdout: '', stderr: '' }));

    const result = await moveMachinePath({
      handle,
      fromPath: '/workspace/repo/a.txt',
      toPath: '/workspace/repo/existing.txt',
    });

    expect(result).toEqual({ ok: false, reason: 'already_exists' });
    expect(calls).toEqual([
      { cmd: 'test', args: ['-e', '/workspace/repo/existing.txt', '-o', '-L', '/workspace/repo/existing.txt'] },
    ]);
    expect(calls.some((c) => c.cmd === 'mv')).toBe(false);
  });

  it('returns already_exists (not a clobber) when the destination is a dangling symlink', async () => {
    // `test -e` alone follows symlinks and would report `false` for a symlink
    // whose target is missing; only `-L` also matches it. Simulate a driver
    // that faithfully implements that distinction: `-e` fails, `-e -o -L` (as
    // this guard sends it) succeeds.
    const { handle, calls } = makeExecRecorder((args) => {
      if (args.cmd === 'test') {
        const isDanglingSymlinkAware = args.args?.includes('-L');
        return { exitCode: isDanglingSymlinkAware ? 0 : 1, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    const result = await moveMachinePath({
      handle,
      fromPath: '/workspace/repo/a.txt',
      toPath: '/workspace/repo/dangling-link',
    });

    expect(result).toEqual({ ok: false, reason: 'already_exists' });
    expect(calls.some((c) => c.cmd === 'mv')).toBe(false);
  });

  it('maps a missing source to not_found', async () => {
    const { handle } = makeExecRecorder((args) => {
      if (args.cmd === 'test') return { exitCode: 1, stdout: '', stderr: '' };
      return {
        exitCode: 1,
        stdout: '',
        stderr: "mv: cannot stat '/workspace/repo/gone.txt': No such file or directory\n",
      };
    });

    const result = await moveMachinePath({
      handle,
      fromPath: '/workspace/repo/gone.txt',
      toPath: '/workspace/repo/b.txt',
    });

    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });

  it('maps any other mv failure to exec_failed', async () => {
    const { handle } = makeExecRecorder((args) => {
      if (args.cmd === 'test') return { exitCode: 1, stdout: '', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: 'mv: permission denied\n' };
    });

    const result = await moveMachinePath({
      handle,
      fromPath: '/workspace/repo/a.txt',
      toPath: '/workspace/repo/b.txt',
    });

    expect(result).toEqual({ ok: false, reason: 'exec_failed', detail: 'mv: permission denied' });
  });
});

describe('copyMachinePath', () => {
  it('runs the `test -e -o -L` guard then `cp -a -- <from> <to>` when the destination is free', async () => {
    const { handle, calls } = makeExecRecorder((args) => {
      if (args.cmd === 'test') return { exitCode: 1, stdout: '', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    const result = await copyMachinePath({
      handle,
      fromPath: '/workspace/repo/a.txt',
      toPath: '/workspace/repo/b.txt',
    });

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { cmd: 'test', args: ['-e', '/workspace/repo/b.txt', '-o', '-L', '/workspace/repo/b.txt'] },
      { cmd: 'cp', args: ['-a', '--', '/workspace/repo/a.txt', '/workspace/repo/b.txt'] },
    ]);
  });

  it('returns already_exists without calling cp when the guard finds the destination present', async () => {
    const { handle, calls } = makeExecRecorder(() => ({ exitCode: 0, stdout: '', stderr: '' }));

    const result = await copyMachinePath({
      handle,
      fromPath: '/workspace/repo/a.txt',
      toPath: '/workspace/repo/existing.txt',
    });

    expect(result).toEqual({ ok: false, reason: 'already_exists' });
    expect(calls).toEqual([
      { cmd: 'test', args: ['-e', '/workspace/repo/existing.txt', '-o', '-L', '/workspace/repo/existing.txt'] },
    ]);
    expect(calls.some((c) => c.cmd === 'cp')).toBe(false);
  });

  it('returns already_exists (not a clobber) when the destination is a dangling symlink', async () => {
    const { handle, calls } = makeExecRecorder((args) => {
      if (args.cmd === 'test') {
        const isDanglingSymlinkAware = args.args?.includes('-L');
        return { exitCode: isDanglingSymlinkAware ? 0 : 1, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    const result = await copyMachinePath({
      handle,
      fromPath: '/workspace/repo/a.txt',
      toPath: '/workspace/repo/dangling-link',
    });

    expect(result).toEqual({ ok: false, reason: 'already_exists' });
    expect(calls.some((c) => c.cmd === 'cp')).toBe(false);
  });

  it('maps a missing source to not_found', async () => {
    const { handle } = makeExecRecorder((args) => {
      if (args.cmd === 'test') return { exitCode: 1, stdout: '', stderr: '' };
      return {
        exitCode: 1,
        stdout: '',
        stderr: "cp: cannot stat '/workspace/repo/gone.txt': No such file or directory\n",
      };
    });

    const result = await copyMachinePath({
      handle,
      fromPath: '/workspace/repo/gone.txt',
      toPath: '/workspace/repo/b.txt',
    });

    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('deleteMachinePath', () => {
  it('invokes `rm -rf -- <path>` and reports success', async () => {
    const { handle, calls } = makeExecRecorder(() => ({ exitCode: 0, stdout: '', stderr: '' }));

    const result = await deleteMachinePath({ handle, path: '/workspace/repo/tmp' });

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([{ cmd: 'rm', args: ['-rf', '--', '/workspace/repo/tmp'] }]);
  });

  it('is idempotent: deleting an already-missing path still reports ok: true', async () => {
    const handle = makeHandle({
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });

    const result = await deleteMachinePath({ handle, path: '/workspace/repo/already-gone' });

    expect(result).toEqual({ ok: true });
    expect(result.ok).toBe(true);
  });

  it('maps a nonzero exit to exec_failed with stderr detail', async () => {
    const handle = makeHandle({
      exec: async () => ({ exitCode: 1, stdout: '', stderr: 'rm: permission denied\n' }),
    });

    const result = await deleteMachinePath({ handle, path: '/root/protected' });

    expect(result).toEqual({ ok: false, reason: 'exec_failed', detail: 'rm: permission denied' });
  });
});

describe('a command cut at its time limit', () => {
  const cutAt = (cut: string) => {
    const calls: string[] = [];
    const handle = makeHandle({
      exec: async ({ cmd, args }) => {
        calls.push(cmd);
        if (cmd === cut) throw new SandboxCommandTimeoutError(1, true);
        return { exitCode: cmd === 'test' && args?.[0] === '-e' ? 1 : 0, stdout: '', stderr: '' };
      },
      writeFiles: async () => { throw new SandboxCommandTimeoutError(1, true); },
    });
    return { handle, calls };
  };
  const from = '/workspace/a';
  const to = '/workspace/b';

  it.each([
    ['ls', (handle: SandboxHandle) => listMachineDirectory({ handle, path: from })],
    ['mkdir', (handle: SandboxHandle) => createMachineDirectory({ handle, path: from })],
    ['mv', (handle: SandboxHandle) => moveMachinePath({ handle, fromPath: from, toPath: to })],
    ['cp', (handle: SandboxHandle) => copyMachinePath({ handle, fromPath: from, toPath: to })],
    ['rm', (handle: SandboxHandle) => deleteMachinePath({ handle, path: from })],
    ['a write', (handle: SandboxHandle) => writeMachineFile({ handle, path: from, content: 'x' })],
  ])('%s: timed_out', async (cmd, act) => {
    expect(await act(cutAt(cmd).handle)).toEqual({ ok: false, reason: 'timed_out' });
  });

  it('nothing is copied or moved when the look at the destination was cut', async () => {
    const { handle, calls } = cutAt('test');
    expect(await copyMachinePath({ handle, fromPath: from, toPath: to })).toEqual({ ok: false, reason: 'timed_out' });
    expect(await moveMachinePath({ handle, fromPath: from, toPath: to })).toEqual({ ok: false, reason: 'timed_out' });
    expect(calls).toEqual(['test', 'test']);
  });

  it('a path check that was cut allows nothing', async () => {
    const result = await verifyMachinePathsWithinScope({ handle: cutAt('realpath').handle, boundaryRoot: '/workspace', scopeRoot: '/workspace', paths: [from] });
    expect(result).toMatchObject({ ok: false, reason: 'exec_failed' });
  });

  it('any other failure is thrown as before', async () => {
    const handle = makeHandle({ exec: async () => { throw new Error('gone'); } });
    await expect(deleteMachinePath({ handle, path: from })).rejects.toThrow('gone');
  });
});
