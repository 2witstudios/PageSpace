import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const executable = process.env.PAGESPACE_TEST_WINDOWS_BRIDGE ?? '';

describe.skipIf(process.platform !== 'win32' || !executable)('packaged Windows bridge file helper', () => {
  let scratch: string;
  let root: string;
  let identity: string;

  function call(action: string, ...fields: string[]) {
    return execFileSync(resolve(executable), [action], { input: fields.join('\n'), encoding: 'utf8', timeout: 5_000, windowsHide: true });
  }

  beforeEach(async () => {
    scratch = realpathSync.native(await mkdtemp(join(tmpdir(), 'pagespace-bridge-')));
    root = join(scratch, 'Project');
    await mkdir(root);
    identity = call('identify', root);
    expect(identity).toMatch(/^[0-9a-f]{48}$/);
  });

  afterEach(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  test('reads and writes a Unicode filename with bounded content', () => {
    const data = Buffer.alloc(200_000, 65);
    const contentB64 = data.toString('base64');
    const name = 'Résumé.txt';
    expect(JSON.parse(call('fs-read', root, identity, name, '1024'))).toEqual({ found: false });
    expect(JSON.parse(call('fs-read', root, identity, `Missing\\${name}`, '1024'))).toEqual({ found: false });
    expect(JSON.parse(call('fs-write', root, identity, name, '-', contentB64))).toEqual({ ok: true });
    expect(JSON.parse(call('fs-read', root, identity, name, '250000'))).toEqual({ found: true, contentB64 });
    expect(JSON.parse(call('fs-read', root, identity, name, '1024'))).toEqual({ size: data.length });
  });

  test('refuses a replacement at the approved folder path', async () => {
    await rename(root, join(scratch, 'Original'));
    await mkdir(root);
    const file = join(root, 'report.txt');
    await writeFile(file, 'replacement');

    expect(() => call('fs-read', root, identity, 'report.txt', '1024')).toThrow();
    expect(() => call('fs-write', root, identity, 'report.txt', '-', 'YQ==')).toThrow();
    expect(await readFile(file, 'utf8')).toBe('replacement');
  });

  test('refuses junctions, hard links, traversal and alternate data streams', async () => {
    const outside = join(scratch, 'outside');
    const original = join(outside, 'report.txt');
    await mkdir(outside);
    await writeFile(original, 'outside');
    await symlink(outside, join(root, 'junction'), 'junction');
    await link(original, join(root, 'hardlink.txt'));

    expect(() => call('identify', join(root, 'junction'))).toThrow();
    for (const file of ['junction\\report.txt', '..\\outside\\report.txt', 'hardlink.txt', 'file.txt:stream']) {
      expect(() => call('fs-read', root, identity, file, '1024')).toThrow();
      expect(() => call('fs-write', root, identity, file, '-', 'YQ==')).toThrow();
    }
    expect(await readFile(original, 'utf8')).toBe('outside');
  });
});
