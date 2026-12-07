import { describe, expect, it } from 'vitest';
import { confinePath } from '@pagespace/lib/env-bridge/confine-path';
import { bridgeToWindowsPath, countTrailing, platformPaths, UntranslatablePathError, windowsToBridgePath } from '../platform-paths.js';
import { trimTrailingSeparators as trimTrailing } from '../lib-core.js';

describe('platform-paths — Windows paths in the bridge form the POSIX core speaks', () => {
  describe('windowsToBridgePath (native/wire → bridge)', () => {
    it.each([
      ['C:\\Users\\me\\proj', '/c/Users/me/proj'],
      ['c:\\Users\\me\\proj', '/c/Users/me/proj'],
      ['C:/Users/me/proj', '/c/Users/me/proj'],
      ['C:\\', '/c/'],
      ['D:\\work\\a.ts', '/d/work/a.ts'],
      ['\\\\?\\C:\\Users\\me\\proj', '/c/Users/me/proj'],
      ['/c/Users/me/proj', '/c/Users/me/proj'],
      ['/C/Users/me/proj', '/c/Users/me/proj'],
      ['/C/', '/c/'],
      ['/C', '/c/'],
      ['/C/.', '/c/.'],
      ['src\\index.ts', 'src/index.ts'],
      ['src/index.ts', 'src/index.ts'],
      ['.', '.'],
      ['file.with.dots.txt', 'file.with.dots.txt'],
      ['Program Files\\nodejs', 'Program Files/nodejs'],
    ])('%s → %s', (input, expected) => {
      expect(windowsToBridgePath(input)).toBe(expected);
    });

    it('keeps `..` (with `\\` turned into `/`) so the core\'s own traversal check sees and refuses it', () => {
      expect(windowsToBridgePath('src\\..\\..\\secret')).toBe('src/../../secret');
      expect(windowsToBridgePath('C:\\proj\\..\\other')).toBe('/c/proj/../other');
      const probe = { realpath: (path: string) => path, isSymlink: () => false };
      expect(confinePath(windowsToBridgePath('src\\..\\..\\secret') as string, ['/c/proj'], probe)).toEqual({ ok: false, reason: 'traversal' });
    });

    it.each([
      ['a UNC share', '\\\\server\\share\\file'],
      ['the device namespace', '\\\\.\\PhysicalDrive0'],
      ['a long-path UNC', '\\\\?\\UNC\\server\\share'],
      ['a drive-relative path', 'C:foo\\bar'],
      ['a bare drive', 'C:'],
      ['an alternate data stream', 'C:\\proj\\a.txt:hidden'],
      ['an alternate data stream (relative)', 'a.txt::$DATA'],
      ['a trailing dot (Win32 strips it: .git. opens .git)', 'C:\\proj\\.git.\\hooks\\pre-commit'],
      ['a trailing space', 'C:\\proj\\a.txt '],
      ['a reserved device name', 'C:\\proj\\NUL'],
      ['a reserved device name with an extension', 'C:\\proj\\con.txt'],
      ['a COM port', 'com1'],
      ['a forbidden character', 'C:\\proj\\a?.txt'],
      ['a control character', 'C:\\proj\\a\u0001b'],
      ['a NUL', 'C:\\proj\\a\0b'],
      ['the empty string', ''],
      ['a current-drive-rooted path (\\c\\proj is D:\\c\\proj on drive D:, not C:)', '\\c\\proj\\x'],
      ['a current-drive-rooted path with mixed separators', '\\c/proj'],
    ])('refuses %s', (_why, input) => {
      expect(windowsToBridgePath(input)).toBeNull();
    });

    it('does not mistake names that merely START like devices for devices', () => {
      expect(windowsToBridgePath('C:\\proj\\console.log')).toBe('/c/proj/console.log');
      expect(windowsToBridgePath('C:\\proj\\auxiliary')).toBe('/c/proj/auxiliary');
      expect(windowsToBridgePath('C:\\proj\\com10')).toBe('/c/proj/com10');
    });
  });

  describe('bridgeToWindowsPath (bridge → native)', () => {
    it.each([
      ['/c/Users/me/proj', 'C:\\Users\\me\\proj'],
      ['/c', 'C:\\'],
      ['/c/', 'C:\\'],
      ['/d/work/a.ts', 'D:\\work\\a.ts'],
      ['src/index.ts', 'src\\index.ts'],
    ])('%s → %s', (input, expected) => {
      expect(bridgeToWindowsPath(input)).toBe(expected);
    });

    it.each([
      ['a POSIX path with no drive', '/etc/passwd'],
      ['the POSIX root', '/'],
      ['a multi-letter first segment', '/cc/x'],
      ['a stream smuggled into bridge form', '/c/proj/a.txt:hidden'],
      ['a device smuggled into bridge form', '/c/proj/nul'],
    ])('refuses %s', (_why, input) => {
      expect(bridgeToWindowsPath(input)).toBeNull();
    });

    it('round-trips a drive path', () => {
      for (const native of ['C:\\Users\\me\\proj', 'D:\\a\\b c\\d.ts']) {
        expect(bridgeToWindowsPath(windowsToBridgePath(native) as string)).toBe(native);
      }
    });
  });

  describe('platformPaths', () => {
    it('is the identity on POSIX', () => {
      const paths = platformPaths('linux');
      expect(paths.toBridge('/home/me/a\\b')).toBe('/home/me/a\\b');
      expect(paths.toNative('/home/me/proj')).toBe('/home/me/proj');
    });

    it('translates on win32 and THROWS (fail closed) where a bridge path has no native meaning', () => {
      const paths = platformPaths('win32');
      expect(paths.toBridge('C:\\proj')).toBe('/c/proj');
      expect(paths.toNative('/c/proj')).toBe('C:\\proj');
      expect(() => paths.toNative('/etc/passwd')).toThrow(UntranslatablePathError);
    });
  });
});

describe('trimTrailing / countTrailing — linear, so a long run of separators cannot stall the daemon (CodeQL on #3057)', () => {
  it('trims trailing separators, never below one character', () => {
    expect(trimTrailing('/c/proj///', '/')).toBe('/c/proj');
    expect(trimTrailing('/', '/')).toBe('/');
    expect(trimTrailing('C:\\Windows\\\\', '\\')).toBe('C:\\Windows');
    expect(countTrailing('dir\\\\', '\\')).toBe(2);
    expect(countTrailing('abc', '\\')).toBe(0);
  });

  it('handles 200k separators NOT at the end (the quadratic case for /\\/+$/) in well under a second', () => {
    const hostile = `/c${'/'.repeat(200_000)}x`;
    const started = performance.now();
    expect(trimTrailing(hostile, '/')).toBe(hostile);
    expect(countTrailing(`${'\\'.repeat(200_000)}x`, '\\')).toBe(0);
    expect(windowsToBridgePath(`C:\\${'\\'.repeat(200_000)}x`)).not.toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
