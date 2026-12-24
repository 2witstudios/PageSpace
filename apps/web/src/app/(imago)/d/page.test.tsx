import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { isRedirectError } from 'next/dist/client/components/redirect-error';
import { getURLFromRedirectError } from 'next/dist/client/components/redirect';

// getViewer() and getHomeDrive() are proven against Postgres in
// page.integration.test.ts; here they are the page's seams.
const getViewer = vi.hoisted(() => vi.fn());
const getHomeDrive = vi.hoisted(() => vi.fn());
const provisionHomeDriveIfNeeded = vi.hoisted(() => vi.fn());
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('@/imago/lib/auth/get-viewer', () => ({ getViewer }));
vi.mock('@pagespace/lib/services/drive-service', () => ({ getHomeDrive }));
vi.mock('@pagespace/lib/onboarding/home-drive', () => ({ provisionHomeDriveIfNeeded }));
vi.mock('next/headers', () => ({ headers: async () => request.headers }));

const { default: ImagoIndex } = await import('./page');

const destination = async (query: Record<string, string | string[]> = {}): Promise<string | { thrown: unknown }> => {
  try {
    await ImagoIndex({ searchParams: Promise.resolve(query) });
  } catch (error) {
    return isRedirectError(error) ? getURLFromRedirectError(error) : { thrown: error };
  }
  return { thrown: 'rendered instead of redirecting' };
};

describe('imago index page', () => {
  beforeEach(() => {
    getViewer.mockReset();
    getHomeDrive.mockReset();
    provisionHomeDriveIfNeeded.mockReset();
    request.headers = new Headers({ host: 'pagespace.ai', 'x-forwarded-proto': 'https' });
    getViewer.mockResolvedValue({ userId: 'user-1', role: 'user', sessionId: 'session-1' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('a spoofed Host header', async () => {
    getHomeDrive.mockResolvedValue(null);
    provisionHomeDriveIfNeeded.mockResolvedValue({ driveId: 'home-new', created: false });
    request.headers = new Headers({ host: 'evil.example', 'x-forwarded-proto': 'http' });

    assert({
      given: 'a viewer with no Home drive on a request whose Host names another site',
      should: 'redirect relative to imago, never to the Host',
      actual: await destination(),
      expected: '/d/home-new?scope=all',
    });
  });

  test('an invite that failed during sign-in', async () => {
    getHomeDrive.mockResolvedValue({ id: 'home-1', kind: 'HOME', ownerId: 'user-1' });

    assert({
      given: 'a known reason, an unknown one, and one given twice',
      should: 'take only the known reason along',
      actual: [
        await destination({ inviteError: 'TOKEN_EXPIRED' }),
        await destination({ inviteError: 'made up' }),
        await destination({ inviteError: ['TOKEN_EXPIRED', 'EMAIL_MISMATCH'] }),
      ],
      expected: ['/d/home-1?scope=all&inviteError=TOKEN_EXPIRED', '/d/home-1?scope=all', '/d/home-1?scope=all'],
    });
  });

  test('a sign-in finishing here', async () => {
    getHomeDrive.mockResolvedValue({ id: 'home-1', kind: 'HOME', ownerId: 'user-1' });

    assert({
      given: 'the marker a sign-in returns with, and one that is not it',
      should: 'pass only the marker on, so iOS leaves the next address in the browser too',
      actual: [await destination({ auth: 'success' }), await destination({ auth: 'other' })],
      expected: ['/d/home-1?scope=all&auth=success', '/d/home-1?scope=all'],
    });
  });

  test('a viewer with a Home drive', async () => {
    getHomeDrive.mockResolvedValue({ id: 'home-1', kind: 'HOME', ownerId: 'user-1' });

    assert({
      given: 'a signed-in viewer who owns a Home drive',
      should: 'send them to that drive’s chat provisioning nothing',
      actual: [await destination(), getHomeDrive.mock.calls, provisionHomeDriveIfNeeded.mock.calls.length],
      expected: ['/d/home-1?scope=all', [['user-1']], 0],
    });
  });

  test('a viewer with no Home drive yet', async () => {
    getHomeDrive.mockResolvedValue(null);
    provisionHomeDriveIfNeeded.mockResolvedValue({ driveId: 'home-new', created: false });

    assert({
      given: 'a signed-in viewer whose session predates Home (every sign-in route provisions it, a device refresh does not)',
      should: 'provision their Home as sign-in would and open its chat, never bouncing to classic',
      actual: [await destination(), provisionHomeDriveIfNeeded.mock.calls],
      expected: ['/d/home-new?scope=all', [['user-1']]],
    });
  });

  test('nothing bounces back to classic', async () => {
    getHomeDrive.mockResolvedValue(null);
    const failure = new Error('database down');
    provisionHomeDriveIfNeeded.mockRejectedValue(failure);

    assert({
      given: 'a Home that cannot be provisioned',
      should: "fail on imago's error page rather than redirect to /dashboard, which may one day redirect back to /d",
      actual: await destination(),
      expected: { thrown: failure },
    });
  });

  test('no valid session', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), {
      digest: 'NEXT_REDIRECT;replace;/auth/signin?next=%2Fd;307;',
    });
    getViewer.mockRejectedValue(redirect);
    let thrown: unknown;
    try {
      await ImagoIndex({ searchParams: Promise.resolve({}) });
    } catch (error) {
      thrown = error;
    }

    assert({
      given: 'getViewer() redirecting to sign-in',
      should: 'let the redirect through without looking up a drive',
      actual: [thrown, getHomeDrive.mock.calls.length],
      expected: [redirect, 0],
    });
  });
});
