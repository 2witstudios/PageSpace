import { renderToStaticMarkup } from 'react-dom/server';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import Link from './link';

describe('Link', () => {
  test('Imago’s own paths', () => {
    assert({
      given: 'a string href',
      should: 'render an anchor to its browser address, other props kept',
      actual: renderToStaticMarkup(<Link href="/d1/files" className="p-2">Files</Link>),
      expected: '<a class="p-2" href="/d/d1/files">Files</a>',
    });

    assert({
      given: 'a URL object',
      should: 'mount its pathname and keep its query',
      actual: renderToStaticMarkup(<Link href={{ pathname: '/d1', query: { c: '1' } }}>Chat</Link>),
      expected: '<a href="/d/d1?c=1">Chat</a>',
    });

    assert({
      given: 'a URL object with only a query',
      should: 'add no pathname to it',
      actual: renderToStaticMarkup(<Link href={{ query: { c: '1' } }}>Chat</Link>),
      expected: '<a href="?c=1">Chat</a>',
    });
  });
});
