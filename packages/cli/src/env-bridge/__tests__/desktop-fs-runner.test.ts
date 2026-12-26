import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NormalizedRequest } from '@pagespace/lib/env-bridge/decide-execution';
import { createDesktopFsRunner } from '../desktop-fs-runner.js';
import { identifyDesktopFolder } from '../exec-runner.js';

const [major = 0, minor = 0] = release().split('.').map(Number);
const supported = process.platform === 'darwin' && (major > 24 || (major === 24 && minor >= 4));

function request(op: 'fs_read' | 'fs_write', path: string): NormalizedRequest {
  return { op, paths: [path], cwd: '/', timeoutMs: 1000, maxBytes: 1024 * 1024, env: {}, clamped: false };
}

describe.skipIf(!supported)('Desktop file operations use the approved macOS directory', () => {
  let scratch: string;
  let helper: string;

  beforeAll(async () => {
    scratch = await realpath(await mkdtemp(join(tmpdir(), 'pagespace-desktop-fs-')));
    helper = join(scratch, 'native-support');
    const source = fileURLToPath(new URL('../../../../../apps/desktop/src/local-bridge/native-support.swift', import.meta.url));
    execFileSync('xcrun', ['swiftc', source, '-o', helper]);
  }, 30_000);

  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  async function approve(root: string) {
    await mkdir(root);
    const { dev, ino } = await stat(root, { bigint: true });
    return createDesktopFsRunner(helper, { root, rootDevice: String(dev), rootInode: String(ino) }, new AbortController().signal);
  }

  it('reads and writes a regular project file with bounded data', async () => {
    const root = join(scratch, 'project');
    const runner = await approve(root);
    const path = join(root, 'report.txt');
    const content = Buffer.alloc(200_000, 65);
    const contentB64 = content.toString('base64');

    expect(await runner.write(request('fs_write', path), [{ contentB64, mode: null }], { roots: [root] })).toEqual({ kind: 'write', ok: true });
    expect(await runner.read(request('fs_read', path), { roots: [root], maxContentBytes: 250_000 })).toEqual({ kind: 'read', found: true, contentB64 });
    expect(await runner.read(request('fs_read', path), { roots: [root], maxContentBytes: 1 })).toMatchObject({ kind: 'too_large', size: 200_000 });
  });

  it('keeps file access bound to the approved directory during a replacement', async () => {
    const root = join(scratch, 'approved');
    const runner = await approve(root);
    const path = join(root, 'report.txt');
    const original = Buffer.from('approved').toString('base64');
    await writeFile(path, 'approved');
    const options = { roots: [root], maxContentBytes: 1024 };
    const pending = Array.from({ length: 6 }, () => runner.read(request('fs_read', path), options));

    await rename(root, join(scratch, 'archived'));
    await mkdir(root);
    await writeFile(path, 'replacement');

    for (const result of await Promise.all(pending)) {
      if (result.kind === 'read' && result.found) expect(result.contentB64).toBe(original);
    }
    expect(await runner.read(request('fs_read', path), options)).toMatchObject({ kind: 'error', error: 'approved_root_replaced' });
    expect(await runner.write(request('fs_write', path), [{ contentB64: original, mode: null }], options)).toMatchObject({ ok: false });
    expect(await readFile(path, 'utf8')).toBe('replacement');
  });

  it('knows the folder by its volume and inode when the volume has an id, not by the device number', async () => {
    const root = join(scratch, 'on-a-volume');
    await mkdir(root);
    await writeFile(join(root, 'report.txt'), 'approved');
    const { dev, ino } = await stat(root, { bigint: true });
    const identity = identifyDesktopFolder(helper, root);
    expect(identity).toEqual({ device: String(dev), inode: String(ino), volume: expect.stringMatching(/^[0-9A-F-]{36}$/) });
    const read = (folder: { rootDevice: string; rootVolume: string }) => createDesktopFsRunner(helper, { root, rootInode: String(ino), ...folder }, new AbortController().signal)
      .read(request('fs_read', join(root, 'report.txt')), { roots: [root], maxContentBytes: 1024 });

    expect(await read({ rootDevice: '99', rootVolume: identity!.volume! })).toMatchObject({ kind: 'read', found: true });
    expect(await read({ rootDevice: String(dev), rootVolume: 'A85F6A53-0000-4000-8000-000000000001' })).toMatchObject({ kind: 'error', error: 'approved_root_replaced' });
  });

  it('identifies no folder where there is none, or only a link to one', async () => {
    await mkdir(join(scratch, 'real'));
    await symlink(join(scratch, 'real'), join(scratch, 'link'));
    expect(identifyDesktopFolder(helper, join(scratch, 'nothing-here'))).toBeNull();
    expect(identifyDesktopFolder(helper, join(scratch, 'link'))).toBeNull();
  });

  it('refuses an in-folder link to another directory', async () => {
    const root = join(scratch, 'project-with-link');
    const runner = await approve(root);
    const other = join(scratch, 'another-project');
    await mkdir(other);
    await writeFile(join(other, 'report.txt'), 'another project');
    await symlink(other, join(root, 'linked'));

    expect(await runner.read(request('fs_read', join(root, 'linked', 'report.txt')), {
      roots: [root], maxContentBytes: 1024,
    })).toMatchObject({ kind: 'error' });
  });
});
