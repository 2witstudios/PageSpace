import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
  session: { defaultSession: { cookies: { get: vi.fn(), set: vi.fn(), remove: vi.fn() }, clearStorageData: vi.fn() } },
}));
vi.mock('../app-url', () => ({ getAppOrigin: vi.fn(() => 'https://pagespace.ai') }));
vi.mock('../logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../auth-storage', () => ({ loadAuthSession: vi.fn() }));
vi.mock('node-machine-id', () => ({ default: { machineIdSync: vi.fn(() => 'machine') } }));

import { session } from 'electron';
import { loadAuthSession } from '../auth-storage';
import { setCachedSession } from '../state';
import { getAppOrigin } from '../app-url';
import {
  buildSessionCookie,
  clearCookiesKeepingUiChoice,
  setSessionCookie,
  restoreSessionCookie,
  SESSION_COOKIE_MAX_AGE_SECONDS,
} from '../session-cookie';

const NOW_MS = 1_800_000_000_000;
const DAY_SECONDS = 24 * 60 * 60;

describe('buildSessionCookie', () => {
  it('given an https origin, should build the secure, http-only session cookie', () => {
    expect(buildSessionCookie('https://pagespace.ai', 'ps_sess_a', NOW_MS)).toEqual({
      url: 'https://pagespace.ai',
      name: 'session',
      value: 'ps_sess_a',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      expirationDate: NOW_MS / 1000 + SESSION_COOKIE_MAX_AGE_SECONDS,
    });
  });

  it('given a plain-http origin, should build a non-secure cookie', () => {
    expect(buildSessionCookie('http://localhost:3000', 't', NOW_MS).secure).toBe(false);
  });

  it('should outlive a 90-day desktop session, not expire after 7 days', () => {
    const { expirationDate } = buildSessionCookie('https://pagespace.ai', 't', NOW_MS);
    expect(expirationDate! - NOW_MS / 1000).toBe(90 * DAY_SECONDS);
  });
});

describe('setSessionCookie', () => {
  beforeEach(() => vi.clearAllMocks());

  it('should write the cookie for the app origin', async () => {
    vi.mocked(session.defaultSession.cookies.set).mockResolvedValue(undefined);
    await setSessionCookie('ps_sess_b');
    expect(session.defaultSession.cookies.set).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://pagespace.ai', name: 'session', value: 'ps_sess_b' }),
    );
  });

  it('given the cookie jar rejects, should not throw', async () => {
    vi.mocked(session.defaultSession.cookies.set).mockRejectedValue(new Error('jar'));
    await expect(setSessionCookie('x')).resolves.toBeUndefined();
  });
});

describe('clearCookiesKeepingUiChoice (IMX-2.1)', () => {
  const { cookies } = session.defaultSession;
  const choice = { name: 'ps_ui', value: 'classic', path: '/', secure: true, httpOnly: true, sameSite: 'lax' as const, expirationDate: 1_900_000_000 };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cookies.set).mockResolvedValue(undefined);
  });

  it('given someone who chose Classic, should clear every cookie, then put only that choice back', async () => {
    vi.mocked(cookies.get).mockResolvedValue([{ ...choice, domain: 'pagespace.ai', hostOnly: true, session: false }]);
    await clearCookiesKeepingUiChoice();
    expect(cookies.get).toHaveBeenCalledWith({ url: 'https://pagespace.ai', name: 'ps_ui' });
    expect(session.defaultSession.clearStorageData).toHaveBeenCalledWith({ storages: ['cookies'] });
    expect(vi.mocked(cookies.set).mock.calls).toEqual([[{ url: 'https://pagespace.ai', ...choice }]]);
    expect(vi.mocked(session.defaultSession.clearStorageData).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(cookies.set).mock.invocationCallOrder[0]);
  });

  it('given no choice, should only clear', async () => {
    vi.mocked(cookies.get).mockResolvedValue([]);
    await clearCookiesKeepingUiChoice();
    expect(session.defaultSession.clearStorageData).toHaveBeenCalledOnce();
    expect(cookies.set).not.toHaveBeenCalled();
  });

  it('given a cookie jar that cannot be read, should still clear it', async () => {
    vi.mocked(cookies.get).mockRejectedValue(new Error('jar'));
    await clearCookiesKeepingUiChoice();
    expect(session.defaultSession.clearStorageData).toHaveBeenCalledOnce();
  });

  it('given a clear that fails, should say so rather than report a sign-out', async () => {
    vi.mocked(cookies.get).mockResolvedValue([]);
    vi.mocked(session.defaultSession.clearStorageData).mockRejectedValueOnce(new Error('jar'));
    await expect(clearCookiesKeepingUiChoice()).rejects.toThrow('jar');
  });
});

describe('restoreSessionCookie', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setCachedSession(undefined);
    vi.mocked(getAppOrigin).mockReturnValue('https://pagespace.ai');
    vi.mocked(session.defaultSession.cookies.set).mockResolvedValue(undefined);
  });

  it('given a stored session, should re-write its cookie at startup', async () => {
    vi.mocked(loadAuthSession).mockResolvedValue({
      origin: 'https://pagespace.ai',
      sessionToken: 'ps_sess_stored',
      csrfToken: 'c',
      deviceToken: 'd',
    });
    await restoreSessionCookie();
    expect(session.defaultSession.cookies.set).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'ps_sess_stored' }),
    );
  });

  it('does not restore a saved session after switching deployments and restarting', async () => {
    vi.mocked(getAppOrigin).mockReturnValue('http://localhost:3000');
    vi.mocked(loadAuthSession).mockResolvedValue({ origin: 'https://pagespace.ai', sessionToken: 'ps_sess_original' });

    await restoreSessionCookie();

    expect(session.defaultSession.cookies.set).not.toHaveBeenCalled();
  });

  it('removes the navigation cookie when an upgraded session has no issuing origin', async () => {
    vi.mocked(loadAuthSession).mockResolvedValue({ sessionToken: 'ps_sess_legacy' });

    await restoreSessionCookie();

    expect(session.defaultSession.cookies.set).not.toHaveBeenCalled();
    expect(session.defaultSession.cookies.remove).toHaveBeenCalledWith(
      'https://pagespace.ai', 'session',
    );
  });

  it('given no stored session, should write no cookie', async () => {
    vi.mocked(loadAuthSession).mockResolvedValue(null);
    await restoreSessionCookie();
    expect(session.defaultSession.cookies.set).not.toHaveBeenCalled();
  });
});
