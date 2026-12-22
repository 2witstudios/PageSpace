import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { isRedirectError } from 'next/dist/client/components/redirect-error';
import { getURLFromRedirectError } from 'next/dist/client/components/redirect';

// getViewer() and getHomeDrive() are proven against Postgres in
// page.integration.test.ts; here they are the page's seams.
const getViewer = vi.hoisted(() => vi.fn());
const getHomeDrive = vi.hoisted(() => vi.fn());
const provisionHomeDriveIfNeeded = vi.hoisted(() => vi.fn());
const hasLiveImagoAgent = vi.hoisted(() => vi.fn());
const provisionImagoAgents = vi.hoisted(() => vi.fn());
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('@/lib/auth/get-viewer', () => ({ getViewer }));
vi.mock('@pagespace/lib/services/drive-service', () => ({ getHomeDrive }));
vi.mock('@pagespace/lib/onboarding/home-drive', () => ({ provisionHomeDriveIfNeeded }));
vi.mock('@pagespace/lib/agents/provision-imago-agents', () => ({ hasLiveImagoAgent, provisionImagoAgents }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { ai: { error: vi.fn() } } }));
vi.mock('next/headers', () => ({ headers: async () => request.headers }));

const { default: ImagoIndex } = await import('./page');

const destination = async (): Promise<string | { thrown: unknown }> => {
  try {
    await ImagoIndex();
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
    hasLiveImagoAgent.mockReset().mockResolvedValue(true);
    provisionImagoAgents.mockReset();
    request.headers = new Headers({ host: 'pagespace.ai', 'x-forwarded-proto': 'https' });
    getViewer.mockResolvedValue({ userId: 'user-1', role: 'user', sessionId: 'session-1' });
    vi.stubEnv('WEB_APP_URL', 'https://pagespace.ai');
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
      expected: '/home-new?scope=all',
    });
  });

  test('a viewer with a Home drive', async () => {
    getHomeDrive.mockResolvedValue({ id: 'home-1', kind: 'HOME', ownerId: 'user-1' });

    assert({
      given: 'a signed-in viewer who owns a Home drive',
      should: 'send them to that drive’s chat (Next adds the /imago basePath), provisioning nothing',
      actual: [await destination(), getHomeDrive.mock.calls, provisionHomeDriveIfNeeded.mock.calls.length, provisionImagoAgents.mock.calls.length],
      expected: ['/home-1?scope=all', [['user-1']], 0, 0],
    });
  });

  test('a Home drive with no Imago in it', async () => {
    getHomeDrive.mockResolvedValue({ id: 'home-1', kind: 'HOME', ownerId: 'user-1' });
    hasLiveImagoAgent.mockResolvedValue(false);

    assert({
      given: 'a session older than the Imago agents, kept alive by a refresh that provisions nothing',
      should: 'give them Imago before opening the chat, which has no agent to open otherwise',
      actual: [await destination(), provisionImagoAgents.mock.calls],
      expected: ['/home-1?scope=all', [['user-1']]],
    });
  });

  test('an Imago that cannot be provisioned', async () => {
    getHomeDrive.mockResolvedValue({ id: 'home-1', kind: 'HOME', ownerId: 'user-1' });
    hasLiveImagoAgent.mockResolvedValue(false);
    provisionImagoAgents.mockRejectedValue(new Error('database down'));

    assert({
      given: 'a failure to add Imago to an existing Home',
      should: 'still open their Home, as sign-in does',
      actual: await destination(),
      expected: '/home-1?scope=all',
    });
  });

  test('a viewer with no Home drive yet', async () => {
    getHomeDrive.mockResolvedValue(null);
    provisionHomeDriveIfNeeded.mockResolvedValue({ driveId: 'home-new', created: false });

    assert({
      given: 'a signed-in viewer whose session predates Home (every sign-in route provisions it, a device refresh does not)',
      should: 'provision their Home as sign-in would and open its chat, never bouncing to classic',
      actual: [await destination(), provisionHomeDriveIfNeeded.mock.calls],
      expected: ['/home-new?scope=all', [['user-1']]],
    });
  });

  test('nothing bounces back to classic', async () => {
    getHomeDrive.mockResolvedValue(null);
    const failure = new Error('database down');
    provisionHomeDriveIfNeeded.mockRejectedValue(failure);

    assert({
      given: 'a Home that cannot be provisioned',
      should: "fail on imago's error page rather than redirect to /dashboard, which may one day redirect back to /imago",
      actual: await destination(),
      expected: { thrown: failure },
    });
  });

  test('no valid session', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), {
      digest: 'NEXT_REDIRECT;replace;https://pagespace.ai/auth/signin?next=%2Fimago;307;',
    });
    getViewer.mockRejectedValue(redirect);
    let thrown: unknown;
    try {
      await ImagoIndex();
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
