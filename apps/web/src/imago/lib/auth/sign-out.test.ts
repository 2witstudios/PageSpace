import { useOrgReauthStore } from '@/stores/useOrgReauthStore';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { DEVICE_STORE_TIMEOUT_MS } from '@/lib/auth/device-time-limit';
import { LOGOUT_ENDPOINT, signOut, type DeviceSession } from './sign-out';

type Call = { input: string; init?: RequestInit };

/** A device store holding nothing: a plain browser that never stored a device token. */
const emptyDevice: DeviceSession = { platform: 'web', read: async () => null, clear: async () => {} };

const recorder = (
  respond: () => Promise<Response>,
  { device = emptyDevice, unregisterPush = async () => {} }: { device?: DeviceSession; unregisterPush?: () => Promise<void> } = {},
) => {
  const calls: Call[] = [];
  const navigations: string[] = [];
  return {
    calls,
    navigations,
    device,
    unregisterPush,
    fetch: (input: string, init?: RequestInit) => {
      calls.push({ input, init });
      return respond();
    },
    navigate: (url: string) => {
      navigations.push(url);
    },
  };
};

/** A device store that records what sign-out did to it, in order, into `log`. */
const recordingDevice = (
  log: string[],
  stored: { deviceToken: string | null; deviceId: string | null } | null,
  platform = 'ios',
): DeviceSession => ({
  platform,
  read: async () => {
    log.push('read');
    return stored;
  },
  clear: async () => {
    log.push('clear');
  },
});

const bodyOf = (call: Call | undefined): unknown =>
  typeof call?.init?.body === 'string' ? JSON.parse(call.init.body) : call?.init?.body;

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

  test.each([
    ['answers', async () => {}],
    ['fails', () => Promise.reject(new Error('disk'))],
  ])('a device that is told of the sign-out first, and %s', async (_how, answer) => {
    const order: string[] = [];
    const device = { ...recordingDevice(order, null, 'desktop'), signingOut: () => { order.push('signing-out'); return answer(); } };
    await signOut({ ...recorder(async () => { order.push('logout'); return new Response(null); }, { device }) });

    assert({
      given: 'a device that keeps something of the choice to sign out',
      should: 'tell it before the server is asked, and finish the sign-out either way',
      actual: order,
      expected: ['signing-out', 'read', 'logout', 'clear'],
    });
  });

  test('ordering', async () => {
    const order: string[] = [];
    await signOut({
      device: emptyDevice,
      unregisterPush: async () => {},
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

  test('the device token is revoked with the session', async () => {
    const log: string[] = [];
    const io = recorder(async () => Response.json({ message: 'Logged out successfully' }), {
      device: recordingDevice(log, { deviceToken: 'dt-1', deviceId: 'dev-1' }, 'ios'),
    });
    await signOut(io);

    assert({
      given: 'a device that holds a device token (the Keychain on iOS, localStorage on the web)',
      should: 'send it with the logout call, as classic does, so the server revokes it and sign-in cannot mint a new session from it',
      actual: { body: bodyOf(io.calls[0]), contentType: new Headers(io.calls[0]?.init?.headers).get('content-type') },
      expected: { body: { deviceToken: 'dt-1', deviceId: 'dev-1', platform: 'ios' }, contentType: 'application/json' },
    });
  });

  test('a device with no stored session', async () => {
    const io = recorder(async () => new Response(null, { status: 200 }), {
      device: recordingDevice([], null, 'web'),
    });
    await signOut(io);

    assert({
      given: 'a browser that never stored a device token',
      should: 'still name the platform, and send no token',
      actual: bodyOf(io.calls[0]),
      expected: { platform: 'web' },
    });
  });

  test('the device store is cleared', async () => {
    const log: string[] = [];
    const io = recorder(
      async () => {
        log.push('logout');
        return new Response(null, { status: 200 });
      },
      { device: recordingDevice(log, { deviceToken: 'dt-1', deviceId: 'dev-1' }) },
    );
    const navigate = io.navigate;
    io.navigate = (url) => {
      log.push('navigate');
      navigate(url);
    };
    await signOut(io);

    assert({
      given: 'a sign-out',
      should: 'read the device credentials, revoke them, clear them from the device, then leave',
      actual: log,
      expected: ['read', 'logout', 'clear', 'navigate'],
    });
  });

  test('the device store is cleared even when logout fails', async () => {
    const log: string[] = [];
    await signOut(
      recorder(() => Promise.reject(new TypeError('Failed to fetch')), {
        device: recordingDevice(log, { deviceToken: 'dt-1', deviceId: 'dev-1' }),
      }),
    );

    assert({
      given: 'a logout call that never reaches the server',
      should: 'still clear the device store, so sign-in finds nothing to recover from',
      actual: log,
      expected: ['read', 'clear'],
    });
  });

  test('a device store that fails', async () => {
    const io = recorder(async () => new Response(null, { status: 200 }), {
      device: {
        platform: 'ios',
        read: () => Promise.reject(new Error('keychain')),
        clear: () => Promise.reject(new Error('keychain')),
      },
    });
    await signOut(io);

    assert({
      given: 'a Keychain that throws on read and on clear',
      should: 'still call logout (with the platform) and land on sign-in',
      actual: { body: bodyOf(io.calls[0]), navigations: io.navigations },
      expected: { body: { platform: 'ios' }, navigations: ['/auth/signin'] },
    });
  });

  test('a device store that hangs', async () => {
    vi.useFakeTimers();
    try {
      const io = recorder(async () => new Response(null, { status: 200 }), {
        device: { platform: 'ios', read: () => new Promise(() => {}), clear: async () => {} },
      });
      const done = signOut(io);
      await vi.advanceTimersByTimeAsync(DEVICE_STORE_TIMEOUT_MS);
      await done;

      assert({
        given: 'a Keychain read that never settles (it can hang at app launch)',
        should: 'give up on it after the timeout and still sign out',
        actual: { sent: io.calls.length, navigations: io.navigations },
        expected: { sent: 1, navigations: ['/auth/signin'] },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('a device store that hangs while it is cleared', async () => {
    vi.useFakeTimers();
    try {
      const io = recorder(async () => new Response(null, { status: 200 }), {
        device: { platform: 'ios', read: async () => null, clear: () => new Promise(() => {}) },
      });
      const done = signOut(io);
      await vi.advanceTimersByTimeAsync(DEVICE_STORE_TIMEOUT_MS);
      await done;

      assert({
        given: 'a Keychain remove that never settles',
        should: 'give up on it after the timeout and still leave for sign-in',
        actual: { sent: io.calls.length, navigations: io.navigations },
        expected: { sent: 1, navigations: ['/auth/signin'] },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('the push token is unregistered while the session still lives', async () => {
    const log: string[] = [];
    const io = recorder(
      async () => {
        log.push('logout');
        return new Response(null, { status: 200 });
      },
      {
        unregisterPush: async () => {
          log.push('unregister-push');
        },
      },
    );
    await signOut(io);

    assert({
      given: 'a sign-out on a device registered for push',
      should: 'unregister the push token before logout revokes the session the request needs',
      actual: log,
      expected: ['unregister-push', 'logout'],
    });
  });

  test('a failed push unregister', async () => {
    const io = recorder(async () => new Response(null, { status: 200 }), {
      unregisterPush: () => Promise.reject(new Error('offline')),
    });
    await signOut(io);

    assert({
      given: 'a push unregister that fails',
      should: 'still log out and land on sign-in',
      actual: { sent: io.calls.length, navigations: io.navigations },
      expected: { sent: 1, navigations: ['/auth/signin'] },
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
    device: emptyDevice,
    unregisterPush: async () => {},
    fetch: async () => { throw new Error('offline'); },
    navigate: () => {
      expect(values.has('pagespace.orgSetup.user.org')).toBe(false);
      expect(values.get('unrelated')).toBe('keep');
    },
  });
});

test('sign-out clears pending organization authentication denials before navigating', async () => {
  useOrgReauthStore.getState().report({ code: 'org_reauthentication_required', orgId: 'northwind' });
  await signOut({ device: emptyDevice, unregisterPush: async () => {}, fetch: async () => new Response(null, { status: 200 }), navigate: () => {
    expect(useOrgReauthStore.getState().denials).toEqual([]);
  } });
});

test('a screen that asks for sign-in while signing out does not ask to come back', async () => {
  vi.resetModules();
  const { signOut: freshSignOut } = await import('./sign-out');
  const { signinRouteFromHere } = await import('@/lib/auth/resolve-signin-next');
  vi.stubGlobal('window', { location: { pathname: '/account/display', search: '' } });
  const asked: string[] = [signinRouteFromHere()];
  const io = recorder(async () => Response.json({}), {
    // On desktop, forgetting the session is what tells the open screen it has ended.
    device: { ...emptyDevice, clear: async () => { asked.push(signinRouteFromHere()); } },
  });
  await freshSignOut({
    ...io,
    // Something else can find the session dead while the logout call is still out.
    fetch: (input: string, init?: RequestInit) => { asked.push(signinRouteFromHere()); return io.fetch(input, init); },
    navigate: () => asked.push(signinRouteFromHere()),
  });
  vi.unstubAllGlobals();
  assert({
    given: 'an account screen open while its person signs out',
    should: 'offer the way back only until they chose to leave',
    actual: asked,
    expected: ['/auth/signin?next=%2Faccount%2Fdisplay', '/auth/signin', '/auth/signin', '/auth/signin'],
  });
});
