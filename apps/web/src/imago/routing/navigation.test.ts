import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';

const next = vi.hoisted(() => ({
  pathname: null as string | null,
  router: { back: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() },
  redirect: vi.fn(),
}));

vi.mock('react', async (real) => ({ ...(await real<typeof import('react')>()), useMemo: (make: () => unknown) => make() }));
vi.mock('next/navigation', () => ({
  usePathname: () => next.pathname,
  useRouter: () => next.router,
  redirect: next.redirect,
  useParams: vi.fn(),
  useSearchParams: vi.fn(),
  useSelectedLayoutSegment: vi.fn(),
  useSelectedLayoutSegments: vi.fn(),
}));

import { usePathname, useRouter } from './navigation';
import { redirect } from './redirect';

beforeEach(() => vi.clearAllMocks());

describe('useRouter()', () => {
  test('writes', () => {
    const router = useRouter();
    router.push('/d1', { scroll: false });
    router.replace('/');
    router.prefetch('/d1/files');
    router.back();

    assert({
      given: 'paths relative to /imago',
      should: "hand Next's router the browser paths, options kept",
      actual: [next.router.push.mock.calls[0], next.router.replace.mock.calls[0]?.[0], next.router.prefetch.mock.calls[0]?.[0]],
      expected: [['/imago/d1', { scroll: false }], '/imago', '/imago/d1/files'],
    });

    assert({
      given: 'a method that takes no path',
      should: "be Next's own",
      actual: next.router.back.mock.calls.length,
      expected: 1,
    });
  });
});

describe('usePathname()', () => {
  test('reads', () => {
    const useRead = (pathname: string | null) => {
      next.pathname = pathname;
      return usePathname();
    };
    assert({
      given: 'the index, a screen, a path outside /imago and no router',
      should: 'read relative to /imago, and as it is otherwise',
      actual: ['/imago', '/imago/d1/files', '/dashboard', null].map(useRead),
      expected: ['/', '/d1/files', '/dashboard', null],
    });
  });
});

describe('redirect()', () => {
  test('a path relative to /imago', () => {
    redirect('/d1');
    assert({
      given: 'a server redirect',
      should: 'send the browser to the path under /imago',
      actual: next.redirect.mock.calls[0]?.[0],
      expected: '/imago/d1',
    });
  });
});
