import { useOrgReauthStore } from '@/retained/stores/useOrgReauthStore';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { LOGOUT_ENDPOINT, signOut } from './sign-out';

type Call = { input: string; init?: RequestInit };

const recorder = (respond: () => Promise<Response>) => {
  const calls: Call[] = [];
  const navigations: string[] = [];
  return {
    calls,
    navigations,
    fetch: (input: string, init?: RequestInit) => {
      calls.push({ input, init });
      return respond();
    },
    navigate: (url: string) => {
      navigations.push(url);
    },
  };
};

describe('signOut()', () => {
  test('logout call', async () => {
    const io = recorder(async () => Response.json({ message: 'Logged out successfully' }));
    await signOut(io);

    assert({
      given: 'a sign-out',
      should: "POST to web's logout endpoint, outside imago's basePath",
      actual: io.calls.map(({ input, init }) => ({ input, method: init?.method })),
      expected: [{ input: '/api/auth/logout', method: 'POST' }],
    });

    assert({
      given: 'a sign-out',
      should: 'send the session cookie with the logout call',
      actual: io.calls[0]?.init?.credentials,
      expected: 'same-origin',
    });

    assert({
      given: 'the logout endpoint constant',
      should: "be web's root-relative logout route",
      actual: LOGOUT_ENDPOINT,
      expected: '/api/auth/logout',
    });
  });

  test('landing', async () => {
    const io = recorder(async () => Response.json({ message: 'Logged out successfully' }));
    await signOut(io);

    assert({
      given: 'a completed logout',
      should: "land on classic's sign-in",
      actual: io.navigations,
      expected: ['/auth/signin'],
    });
  });

  test('ordering', async () => {
    const order: string[] = [];
    await signOut({
      fetch: async () => {
        await Promise.resolve();
        order.push('logout');
        return new Response(null, { status: 200 });
      },
      navigate: () => {
        order.push('navigate');
      },
    });

    assert({
      given: 'a sign-out',
      should: 'leave only after the logout call settles, so the cookie is cleared first',
      actual: order,
      expected: ['logout', 'navigate'],
    });
  });

  test('a failed logout call', async () => {
    const rejected = recorder(() => Promise.reject(new TypeError('Failed to fetch')));
    await signOut(rejected);

    assert({
      given: 'a logout call that never reaches the server',
      should: 'still land on sign-in',
      actual: rejected.navigations,
      expected: ['/auth/signin'],
    });

    const errored = recorder(async () => new Response(null, { status: 500 }));
    await signOut(errored);

    assert({
      given: 'a logout call the server answers with an error',
      should: 'still land on sign-in',
      actual: errored.navigations,
      expected: ['/auth/signin'],
    });
  });
});


afterEach(() => vi.unstubAllGlobals());
test('sign-out removes saved organization setup data before leaving, even on network failure', async () => {
  const values = new Map([['pagespace.orgSetup.user.org', 'private invitations'], ['unrelated', 'keep']]);
  vi.stubGlobal('localStorage', {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => values.delete(key),
  });
  await signOut({
    fetch: async () => { throw new Error('offline'); },
    navigate: () => {
      expect(values.has('pagespace.orgSetup.user.org')).toBe(false);
      expect(values.get('unrelated')).toBe('keep');
    },
  });
});

test('sign-out clears pending organization authentication denials before navigating', async () => {
  useOrgReauthStore.getState().report({ code: 'org_reauthentication_required', orgId: 'northwind' });
  await signOut({ fetch: async () => new Response(null, { status: 200 }), navigate: () => {
    expect(useOrgReauthStore.getState().denials).toEqual([]);
  } });
});

describe('signOut() in PageSpace Desktop', () => {
  test('ends the Desktop session as a sign-out, after the logout call and before leaving', async () => {
    const order: string[] = [];
    const reasons: unknown[][] = [];
    await signOut({
      fetch: async () => { order.push('logout'); return new Response(null, { status: 200 }); },
      navigate: () => { order.push('navigate'); },
      endDesktopSession: async (...args: unknown[]) => { reasons.push(args); order.push('desktop'); },
    });

    assert({
      given: 'a sign-out in Desktop',
      should: "clear Desktop's stored session (which also stops its paired computers) between the logout call and the landing",
      actual: order,
      expected: ['logout', 'desktop', 'navigate'],
    });
    assert({
      given: 'a sign-out in Desktop',
      should: "pass no reason: an owner signing out is not an expired login, so Desktop's paired computers stop",
      actual: reasons,
      expected: [[]],
    });
  });

  test('still lands on sign-in when Desktop cannot clear its session', async () => {
    const io = recorder(async () => new Response(null, { status: 200 }));
    await signOut({ ...io, endDesktopSession: async () => { throw new Error('ipc closed'); } });

    assert({
      given: 'a Desktop session that fails to clear',
      should: 'still land on sign-in',
      actual: io.navigations,
      expected: ['/auth/signin'],
    });
  });
});

test('by default, outside Desktop, there is no Desktop session to end', async () => {
  const io = recorder(async () => new Response(null, { status: 200 }));
  await signOut(io);
  expect(io.navigations).toEqual(['/auth/signin']);
});

test('by default, inside Desktop, the session is cleared through the Desktop bridge with no reason', async () => {
  const clearAuth = vi.fn(async () => undefined);
  vi.stubGlobal('window', { electron: { isDesktop: true, auth: { clearAuth } } });
  const io = recorder(async () => new Response(null, { status: 200 }));
  await signOut(io);
  expect(clearAuth).toHaveBeenCalledOnce();
  expect(clearAuth).toHaveBeenCalledWith();
});
