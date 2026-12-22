import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';

const refreshAuthSession = vi.hoisted(() => vi.fn());
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ refreshAuthSession }));

const { refreshBrowserSession } = await import('./refresh-session');

describe('refreshBrowserSession()', () => {
  beforeEach(() => refreshAuthSession.mockReset());

  test('a recovered session', async () => {
    refreshAuthSession.mockResolvedValue({ success: true, shouldLogout: false });

    assert({
      given: "classic's refresh minting a new session",
      should: 'report it recovered',
      actual: await refreshBrowserSession(),
      expected: true,
    });
  });

  test('a session that cannot be recovered', async () => {
    refreshAuthSession.mockResolvedValue({ success: false, shouldLogout: true });

    assert({
      given: 'a refresh with no device credentials left',
      should: 'report it lost',
      actual: await refreshBrowserSession(),
      expected: false,
    });
  });

  test('sign-out stays with the api client', async () => {
    refreshAuthSession.mockResolvedValue({ success: false, shouldLogout: true });
    await refreshBrowserSession();

    assert({
      given: 'a refresh run for an api client 401',
      should: "not let classic's refresh dispatch auth:expired (the client leaves for sign-in itself, once)",
      actual: refreshAuthSession.mock.calls,
      expected: [[{ allowSignOut: false }]],
    });
  });
});
