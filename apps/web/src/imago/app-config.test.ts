import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import type { IncomingHttpHeaders } from 'node:http';
import { getRewrittenUrl, unstable_getResponseFromNextConfig } from 'next/experimental/testing/server';
import { nextConfig } from '../../next.config';

// Next renders a document request carrying next-router-prefetch: 1 as a router
// prefetch, and for an Imago page that render throws on the server (500). The
// header is hidden from middleware and from headers(), so next.config routes
// such a request to a 404 before it reaches the render. Real router prefetches
// send RSC: 1.
describe('/imago prefetch-headed document rewrite', () => {
  const rewriteOf = async (pathname: string, headers: IncomingHttpHeaders = {}): Promise<string | null> => {
    const response = await unstable_getResponseFromNextConfig({
      url: `http://localhost:3000${pathname}`,
      nextConfig,
      headers,
    });
    const rewritten = getRewrittenUrl(response);
    return rewritten === null ? null : new URL(rewritten).pathname;
  };

  test('a document request carrying next-router-prefetch: 1', async () => {
    const pages = ['/imago', '/imago/drive-1', '/imago/drive-1/files'];
    assert({
      given: 'a page path requested without RSC but with next-router-prefetch: 1',
      should: 'answer from the 404 route instead of rendering',
      actual: await Promise.all(pages.map((pathname) => rewriteOf(pathname, { 'next-router-prefetch': '1' }))),
      expected: pages.map(() => '/api/prefetch-document'),
    });

    assert({
      given: 'a malformed RSC header alongside next-router-prefetch: 1',
      should: 'still answer from the 404 route (Next only honours RSC: 1)',
      actual: await rewriteOf('/imago/drive-1', { rsc: '2', 'next-router-prefetch': '1' }),
      expected: '/api/prefetch-document',
    });
  });

  test('requests left alone', async () => {
    const untouched: [string, IncomingHttpHeaders][] = [
      ['/imago/drive-1', {}],
      ['/imago/drive-1', { rsc: '1' }],
      ['/imago/drive-1', { rsc: '1', 'next-router-prefetch': '1' }],
      ['/imago', { rsc: '1', 'next-router-prefetch': '1' }],
      ['/imago/drive-1', { 'next-router-prefetch': '2' }],
      ['/imago/drive-1', { purpose: 'prefetch' }],
      ['/imagoes', { 'next-router-prefetch': '1' }],
      ['/dashboard', { 'next-router-prefetch': '1' }],
      ['/api/health', { 'next-router-prefetch': '1' }],
    ];
    assert({
      given: 'a real router prefetch, a plain request, a classic page or an API route',
      should: 'not be rewritten',
      actual: await Promise.all(untouched.map(([pathname, headers]) => rewriteOf(pathname, headers))),
      expected: untouched.map(() => null),
    });
  });
});
