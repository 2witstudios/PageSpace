import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { NextRequest } from 'next/server';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { nextConfig } from '../../next.config';
import { config, middleware } from '../middleware';
import { NONCE_HEADER } from '../middleware/security-headers';
import { PATHNAME_HEADER } from './lib/auth/sign-in-url';

// What apps/web's one middleware does for /imago, unmocked: the IMAGO_ENABLED gate, the session
// gate, the CSP and the pathname handed to the render.

type RequestOptions = { session?: string | null; headers?: Record<string, string> };

const request = (pathname: string, { session = 'ps_sess_test', headers = {} }: RequestOptions = {}): NextRequest =>
  new NextRequest(`http://localhost:3000${pathname}`, {
    headers: session === null ? headers : { ...headers, cookie: `session=${session}` },
  });

const forwarded = (response: Response, header: string) => response.headers.get(`x-middleware-request-${header}`);

const cspSource = (response: Response, name: string) =>
  response.headers.get('Content-Security-Policy')?.split('; ').find((entry) => entry.startsWith(`${name} `));

beforeEach(() => {
  vi.stubEnv('IMAGO_ENABLED', 'true');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('middleware: a signed-in /imago page', () => {
  test('the render', async () => {
    const response = await middleware(request('/imago/drive-1/files'));
    const nonce = forwarded(response, NONCE_HEADER);

    assert({
      given: 'a page request',
      should: 'mint a nonce and enforce the one CSP that carries it',
      actual: Boolean(nonce) && cspSource(response, 'script-src')?.includes(`'nonce-${nonce}'`),
      expected: true,
    });

    assert({
      given: 'a page request',
      should: 'forward the pathname relative to /imago for getViewer()',
      actual: forwarded(response, PATHNAME_HEADER),
      expected: '/drive-1/files',
    });
  });

  test('a client-supplied pathname header', async () => {
    const response = await middleware(request('/imago/drive-1', { headers: { [PATHNAME_HEADER]: '//evil.com' } }));
    assert({
      given: 'a spoofed value',
      should: "overwrite it with the request's own pathname",
      actual: forwarded(response, PATHNAME_HEADER),
      expected: '/drive-1',
    });
  });

  test('the realtime origin', async () => {
    const connectSrc = async (url: string) => {
      vi.stubEnv('NEXT_PUBLIC_REALTIME_URL', url);
      return cspSource(await middleware(request('/imago')), 'connect-src') ?? '';
    };

    assert({
      given: 'a realtime server on another origin',
      should: "allow that origin, and only its origin, for socket.io's polling",
      actual: (await connectSrc('http://localhost:3001/socket/')).split(' ').includes('http://localhost:3001'),
      expected: true,
    });

    const without = await connectSrc('');
    assert({
      given: 'a value that is not a plain http(s) origin',
      should: 'add nothing to the policy',
      actual: await Promise.all(['not a url', 'javascript:alert(1)', "https://x.test'; script-src *"].map(connectSrc)),
      expected: [without, without, without],
    });
  });

  test('plain-http storage', async () => {
    vi.stubEnv('AWS_ENDPOINT_URL_S3', 'http://storage.example.test:9000');
    vi.stubEnv('BUCKET_NAME', 'owned');
    const response = await middleware(request('/imago'));
    assert({
      given: 'an http storage endpoint',
      should: 'allow the endpoint and our bucket, never a wildcard, in connect-src, img-src and media-src',
      actual: ['connect-src', 'img-src', 'media-src'].map((name) =>
        cspSource(response, name)?.includes('http://storage.example.test:9000 http://owned.storage.example.test:9000')),
      expected: [true, true, true],
    });
  });
});

describe('middleware: the /imago session gate', () => {
  test('no session cookie', async () => {
    const locationOf = async (pathname: string, headers = {}) => {
      const response = await middleware(request(pathname, { session: null, headers }));
      const location = new URL(response.headers.get('location') ?? '');
      return [response.status, location.pathname, location.searchParams.get('next')];
    };

    assert({
      given: 'the index and a screen',
      should: 'redirect to sign-in and back, as for any page',
      actual: [await locationOf('/imago'), await locationOf('/imago/drive-1/files')],
      expected: [[307, '/auth/signin', '/imago'], [307, '/auth/signin', '/imago/drive-1/files']],
    });

    assert({
      given: "the desktop app, whose Bearer Imago's server components cannot read",
      should: 'send it to sign-in too',
      actual: await locationOf('/imago/drive-1', { 'user-agent': 'Mozilla/5.0 PageSpace/1.0 Electron/33.0.0' }),
      expected: [307, '/auth/signin', '/imago/drive-1'],
    });
  });
});

describe('middleware: the IMAGO_ENABLED gate', () => {
  test('anything but true', async () => {
    const answer = async (flag: string, pathname: string, session: string | null) => {
      vi.stubEnv('IMAGO_ENABLED', flag);
      const response = await middleware(request(pathname, { session }));
      return [response.status, response.headers.get('Cache-Control'), response.headers.get('location')];
    };

    assert({
      given: 'the flag unset or misspelled, signed in or not',
      should: 'answer an uncached 404: no render and no sign-in redirect',
      actual: await Promise.all([
        answer('', '/imago', null),
        answer('1', '/imago/drive-1', 'ps_sess_test'),
        answer('TRUE', '/imago', 'ps_sess_test'),
      ]),
      expected: [[404, 'no-store', null], [404, 'no-store', null], [404, 'no-store', null]],
    });
  });

  test('classic', async () => {
    vi.stubEnv('IMAGO_ENABLED', '');
    const statusOf = async (pathname: string) => (await middleware(request(pathname))).status;
    assert({
      given: 'the flag unset',
      should: 'leave classic pages, and paths that only start like /imago, alone',
      actual: [await statusOf('/dashboard'), await statusOf('/imagoes')],
      expected: [200, 200],
    });
  });
});

describe("middleware: Stripe's frames on /imago", () => {
  const STRIPE_PAGES = ['/account/billing', '/account/plan', '/account/organizations', '/orgs/org-1/settings/billing'];
  const OTHER_PAGES = ['', '/account', '/account/billing-extra', '/drive-1/files/page-1'];

  // The deployment mode is read once, when the module loads.
  const embedderPolicies = async (mode: string, pages: string[]) => {
    vi.stubEnv('DEPLOYMENT_MODE', mode);
    vi.resetModules();
    const { middleware: fresh } = await import('../middleware');
    return Promise.all(pages.map(async (page) =>
      (await fresh(request(`/imago${page}`))).headers.get('Cross-Origin-Embedder-Policy')));
  };

  test('cloud', async () => {
    assert({
      given: 'the pages that mount Stripe',
      should: 'serve them without the embedder policy that blocks its frames',
      actual: await embedderPolicies('cloud', STRIPE_PAGES),
      expected: STRIPE_PAGES.map(() => null),
    });

    assert({
      given: 'every other page',
      should: 'keep the policy',
      actual: await embedderPolicies('cloud', OTHER_PAGES),
      expected: OTHER_PAGES.map(() => 'credentialless'),
    });
  });

  test('tenant and on-prem, which use no Stripe', async () => {
    for (const mode of ['tenant', 'onprem']) {
      assert({
        given: `${mode}`,
        should: 'keep the policy everywhere',
        actual: await embedderPolicies(mode, STRIPE_PAGES),
        expected: STRIPE_PAGES.map(() => 'credentialless'),
      });
    }
  });
});

describe('middleware config.matcher for /imago', () => {
  const matches = (url: string, headers: Record<string, string> = {}): boolean =>
    unstable_doesMiddlewareMatch({ config, nextConfig, url, headers });

  test('a real router prefetch', () => {
    assert({
      given: 'RSC: 1 with next-router-prefetch: 1, which renders no page',
      should: 'skip middleware',
      actual: ['/imago', '/imago/drive-1'].map((url) => matches(url, { rsc: '1', 'next-router-prefetch': '1' })),
      expected: [false, false],
    });
  });

  test('everything else', () => {
    const headers: Record<string, string>[] = [
      {},
      { rsc: '1' },
      { 'next-router-prefetch': '1' },
      { purpose: 'prefetch' },
      { rsc: '2', 'next-router-prefetch': '1' },
      { rsc: '1', 'next-router-prefetch': '2' },
      { rsc: '1', purpose: 'prefetch' },
    ];
    for (const url of ['/imago', '/imago/drive-1/files']) {
      assert({
        given: `${url} with any other mix of the prefetch headers a client can send`,
        should: 'run middleware, so no document skips the gates',
        actual: headers.map((sent) => matches(url, sent)),
        expected: headers.map(() => true),
      });
    }
  });
});
