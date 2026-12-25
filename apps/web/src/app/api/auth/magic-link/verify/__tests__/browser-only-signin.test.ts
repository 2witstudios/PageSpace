// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from 'vitest';

// so the HTML page renders
vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: {
    createSession: vi.fn().mockResolvedValue('ps_sess_mock'),
    validateSession: vi.fn().mockResolvedValue({
      sessionId: 'mock-sid',
      userId: 'user-1',
      type: 'user',
      scopes: ['*'],
      userRole: 'user',
      tokenVersion: 0,
      adminRoleVersion: 0,
      expiresAt: new Date(Date.now() + 86400000),
    }),
    revokeAllUserSessions: vi.fn().mockResolvedValue(0),
    revokeWebUserSessions: vi.fn().mockResolvedValue(0),
    revokeAdminUserSessions: vi.fn().mockResolvedValue(0),
  },
}));
vi.mock('@pagespace/lib/auth/csrf-utils', () => ({
  generateCSRFToken: vi.fn().mockReturnValue('mock-csrf'),
}));
vi.mock('@pagespace/lib/auth/constants', () => ({
  SESSION_DURATION_MS: 604800000,
}));
vi.mock('@pagespace/lib/auth/exchange-codes', () => ({
  createExchangeCode: vi.fn().mockResolvedValue('exchange-code-abc'),
}));
vi.mock('@pagespace/lib/auth/device-auth-utils', () => ({
  validateOrCreateDeviceToken: vi.fn().mockResolvedValue({
    deviceToken: 'ps_dev_desktop',
    deviceTokenRecordId: 'dt-1',
    deviceId: 'device-1',
    isNew: true,
  }),
}));

vi.mock('@pagespace/lib/auth/magic-link-service', () => ({
  verifyMagicLinkToken: vi.fn(),
}));

vi.mock('@pagespace/lib/auth/account-lockout', () => ({
  resetFailedLoginAttempts: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@pagespace/lib/auth/verification-utils', () => ({
  markEmailVerified: vi.fn(),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    auth: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    security: {
      warn: vi.fn(),
    },
  },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/monitoring/activity-tracker', () => ({
  trackAuthEvent: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  getClientIP: vi.fn().mockReturnValue('127.0.0.1'),
  revokeSessionsForLogin: vi.fn().mockResolvedValue(0),
}));

vi.mock('@/lib/auth/cookie-config', () => ({
  appendSessionCookie: vi.fn(),
}));

vi.mock('@pagespace/lib/onboarding/home-drive', () => ({
  // Shape matters: the route reads `.created`, so a bare null would make every
  // test here take the provisioning catch instead of the real path.
  provisionHomeDriveIfNeeded: vi.fn().mockResolvedValue({ driveId: 'home-drive', created: false }),
}));

vi.mock('@/lib/repositories/auth-repository', () => ({
  authRepository: {
    findUserById: vi.fn().mockResolvedValue({
      id: 'user-1',
      tokenVersion: 7,
    }),
  },
}));

vi.mock('@/lib/repositories/drive-invite-repository', () => ({
  driveInviteRepository: {
    findUserVerificationStatusById: vi
      .fn()
      .mockResolvedValue({ email: 'user@example.com', emailVerified: null, suspendedAt: null }),
  },
}));

vi.mock('@/lib/auth/native-invite-acceptance', () => ({
  consumeAnyInviteIfPresent: vi.fn().mockResolvedValue({ kind: null, invitedDriveId: null, invitedPageId: null, connectionId: null }),
  consumeAllInvitesForEmail: vi.fn().mockResolvedValue({ drivesAccepted: 0, pagesAccepted: 0, connectionsCreated: 0 }),
}));

import { GET, POST } from '../route';
import { verifyMagicLinkToken } from '@pagespace/lib/auth/magic-link-service';
import { appendSessionCookie } from '@/lib/auth/cookie-config';

const PAGESPACE_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PageSpace/1.0.32 Chrome/130.0.0.0 Electron/33.4.11 Safari/537.36';
const CODER_UA = PAGESPACE_UA.replace('PageSpace/1.0.32', 'PageSpaceCoder/1.0.3');
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const getRequest = (ua: string) =>
  new Request('http://localhost/api/auth/magic-link/verify?token=ps_magic_validtoken', {
    method: 'GET',
    headers: { 'user-agent': ua },
  });

const postRequest = (ua: string) =>
  new Request('http://localhost/api/auth/magic-link/verify', {
    method: 'POST',
    headers: { 'user-agent': ua, 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'ps_magic_validtoken' }),
  });

describe('magic-link sign-in completes in the system browser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyMagicLinkToken).mockResolvedValue({
      ok: true,
      data: { userId: 'user-1', isNewUser: false, metadata: null },
    });
  });

  it.each([
    ['PageSpace', PAGESPACE_UA],
    ['PageSpace Coder', CODER_UA],
  ])('GET serves the system-browser page to the %s shell', async (_name, ua) => {
    const response = await GET(getRequest(ua));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await response.text()).toLowerCase()).toContain('open pagespace in your browser');
    expect(verifyMagicLinkToken).not.toHaveBeenCalled();
    expect(appendSessionCookie).not.toHaveBeenCalled();
  });

  it('GET signs in an ordinary browser', async () => {
    const response = await GET(getRequest(BROWSER_UA));

    expect(response.status).toBe(302);
    expect(verifyMagicLinkToken).toHaveBeenCalledTimes(1);
    expect(appendSessionCookie).toHaveBeenCalled();
  });

  it.each([
    ['PageSpace', PAGESPACE_UA],
    ['PageSpace Coder', CODER_UA],
  ])('POST points the %s shell to the system browser', async (_name, ua) => {
    const response = await POST(postRequest(ua));

    expect(response.status).toBe(403);
    expect(((await response.json()) as { error?: string }).error).toBe('open_in_browser');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(verifyMagicLinkToken).not.toHaveBeenCalled();
    expect(appendSessionCookie).not.toHaveBeenCalled();
  });

  it('POST signs in a mobile web view', async () => {
    const IOS_UA =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
    const response = await POST(postRequest(IOS_UA));

    expect(response.status).toBe(200);
    expect(verifyMagicLinkToken).toHaveBeenCalledTimes(1);
    expect(appendSessionCookie).toHaveBeenCalled();
  });
});
