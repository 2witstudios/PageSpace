import { renderToStaticMarkup } from 'react-dom/server';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import Link from './link';

describe('Link', () => {
  test('hrefs relative to /imago', () => {
    assert({
      given: 'a string href',
      should: 'render an anchor under /imago, other props kept',
      actual: renderToStaticMarkup(<Link href="/d1/files" className="p-2">Files</Link>),
      expected: '<a class="p-2" href="/imago/d1/files">Files</a>',
    });

    assert({
      given: 'a URL object',
      should: 'mount its pathname and keep its query',
      actual: renderToStaticMarkup(<Link href={{ pathname: '/d1', query: { c: '1' } }}>Chat</Link>),
      expected: '<a href="/imago/d1?c=1">Chat</a>',
    });

    assert({
      given: 'a URL object with only a query',
      should: 'add no pathname to it',
      actual: renderToStaticMarkup(<Link href={{ query: { c: '1' } }}>Chat</Link>),
      expected: '<a href="?c=1">Chat</a>',
    });
  });
});
