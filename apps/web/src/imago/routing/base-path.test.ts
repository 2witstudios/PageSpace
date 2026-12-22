import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { withBasePath, withoutBasePath } from './base-path';

describe('withBasePath()', () => {
  test('paths relative to /imago', () => {
    const cases: [string, string][] = [
      ['/', '/imago'],
      ['/?c=1', '/imago?c=1'],
      ['/#top', '/imago#top'],
      ['/d1/files/p1', '/imago/d1/files/p1'],
      ['/d1?next=/x#y', '/imago/d1?next=/x#y'],
    ];
    assert({
      given: 'rooted paths, with and without a query or hash',
      should: 'mount them under /imago',
      actual: cases.map(([href]) => withBasePath(href)),
      expected: cases.map(([, mounted]) => mounted),
    });
  });

  test('anything that is not a path of this app', () => {
    const hrefs = ['https://example.com/a', '//example.com/a', 'mailto:a@b.test', '?tab=code', '#top', ''];
    assert({
      given: 'absolute and protocol-relative URLs, and a bare query or hash',
      should: 'leave them as written',
      actual: hrefs.map(withBasePath),
      expected: hrefs,
    });
  });
});

describe('withoutBasePath()', () => {
  test('browser pathnames', () => {
    const cases: [string, string | null][] = [
      ['/imago', '/'],
      ['/imago/', '/'],
      ['/imago/d1/files', '/d1/files'],
      ['/imagoevil', null],
      ['/auth/signin', null],
      ['/', null],
      ['', null],
    ];
    assert({
      given: 'paths under /imago and beside it',
      should: 'strip the mount point, and answer null outside it',
      actual: cases.map(([pathname]) => withoutBasePath(pathname)),
      expected: cases.map(([, relative]) => relative),
    });
  });
});
