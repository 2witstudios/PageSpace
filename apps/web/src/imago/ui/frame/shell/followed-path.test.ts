// @vitest-environment jsdom
import type { MouseEvent } from 'react';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { followedPath } from './followed-path';

const press = (html: string, init: Partial<MouseEvent> = {}): string | null => {
  const host = document.createElement('div');
  host.innerHTML = html;
  return followedPath({ target: host.querySelector('b'), button: 0, ...init } as unknown as MouseEvent);
};

describe('followedPath()', () => {
  test('a link in this window', () => {
    assert({
      given: 'a press inside links to a drive\u2019s page and to a DM',
      should: 'answer Imago\u2019s own path with its query',
      actual: [press('<a href="/d/d1/files/p1?scope=all"><b></b></a>'), press('<a href="/dm/c1"><b></b></a>')],
      expected: ['/d1/files/p1?scope=all', '/dm/c1'],
    });
  });

  test('anything that leaves this screen where it is', () => {
    assert({
      given: 'no link, a new tab, a download, another site, a screen outside Imago and a \u2318-press',
      should: 'answer null',
      actual: [
        press('<b></b>'),
        press('<a href="/d/d1" target="_blank"><b></b></a>'),
        press('<a href="/d/d1" download><b></b></a>'),
        press('<a href="https://example.com/d/d1"><b></b></a>'),
        press('<a href="/dashboard"><b></b></a>'),
        press('<a href="/d/d1"><b></b></a>', { metaKey: true }),
      ],
      expected: [null, null, null, null, null, null],
    });
  });
});
