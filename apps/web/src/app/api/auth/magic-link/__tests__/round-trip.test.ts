/**
 * Round-trip integration test for magic-link next= honouring.
 *
 * Exercises the full chain: POST /send → real pipe → real adapter →
 * captured email URL → GET /verify → redirect.
 *
 * Mocks only the IO boundaries: database (token persist + read), email
 * transport, session service, and verification utilities. The pipe,
 * adapter URL composition, send route, and verify route all run for real
 * so a plumbing break anywhere in the chain fails this test.
 */

// @vitest-environment node
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

const dbInsertMock = vi.hoisted(() =>
  vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
);
const sendEmailMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const generateTokenMock = vi.hoisted(() =>
  vi.fn(() => ({ token: 'tok_round_trip', hash: 'tok_hash', tokenPrefix: 'tok_' })),
);
const verifyMagicLinkTokenMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    ok: true,
    data: { userId: 'user_test', isNewUser: false },
  }),
);
const loadUserAccountByEmailMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ id: 'user_test', suspendedAt: null }),
);

vi.mock('@pagespace/db/db', () => ({ db: { insert: dbInsertMock } }));
vi.mock('@pagespace/db/schema/auth', () => ({ verificationTokens: {} }));
vi.mock('@pagespace/lib/services/email-service', async () => {
  const actual = await vi.importActual<typeof import('@pagespace/lib/services/email-service')>('@pagespace/lib/services/email-service');
  return { ...actual, sendEmail: sendEmailMock };
});
vi.mock('@pagespace/lib/email-templates/MagicLinkEmail', () => ({
  MagicLinkEmail: () => null,
}));
vi.mock('@pagespace/lib/auth/token-utils', () => ({ generateToken: generateTokenMock }));
vi.mock('@pagespace/lib/auth/magic-link-service', () => ({
  verifyMagicLinkToken: verifyMagicLinkTokenMock,
}));
vi.mock('@/lib/repositories/drive-invite-repository', () => ({
  driveInviteRepository: { loadUserAccountByEmail: loadUserAccountByEmailMock },
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn().mockResolvedValue({
    allowed: true,
    attemptsRemaining: 4,
    retryAfter: undefined,
  }),
  DISTRIBUTED_RATE_LIMITS: {
    MAGIC_LINK: { maxAttempts: 5, windowMs: 900000, progressiveDelay: false },
  },
}));

vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: {
    createSession: vi.fn().mockResolvedValue('ps_sess_round_trip'),
    validateSession: vi.fn().mockResolvedValue({
      sessionId: 'sess_round_trip',
      userId: 'user_test',
      userRole: 'user',
      tokenVersion: 0,
      type: 'user',
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    }),
    revokeAllUserSessions: vi.fn().mockResolvedValue(0),
    revokeWebUserSessions: vi.fn().mockResolvedValue(0),
    revokeAdminUserSessions: vi.fn().mockResolvedValue(0),
  },
}));
vi.mock('@pagespace/lib/auth/csrf-utils', () => ({
  generateCSRFToken: vi.fn().mockReturnValue('mock-csrf-token'),
}));
vi.mock('@pagespace/lib/auth/constants', () => ({
  SESSION_DURATION_MS: 7 * 24 * 60 * 60 * 1000,
}));
vi.mock('@pagespace/lib/auth/device-auth-utils', () => ({
  validateOrCreateDeviceToken: vi.fn().mockResolvedValue({
    deviceToken: 'ps_dev_round_trip',
    deviceTokenRecordId: 'dt-1',
    isNew: true,
  }),
}));
vi.mock('@pagespace/lib/auth/exchange-codes', () => ({
  createExchangeCode: vi.fn().mockResolvedValue('exchange-code-round-trip'),
}));
vi.mock('@/lib/repositories/auth-repository', () => ({
  authRepository: {
    findUserById: vi.fn().mockResolvedValue({
      id: 'user_test',
      name: 'Test User',
      email: 'user@example.com',
      image: null,
      emailVerified: null,
      tokenVersion: 3,
    }),
  },
}));
vi.mock('@pagespace/lib/auth/account-lockout', () => ({
  resetFailedLoginAttempts: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@pagespace/lib/auth/verification-utils', () => ({
  markEmailVerified: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@pagespace/lib/monitoring/activity-tracker', () => ({
  trackAuthEvent: vi.fn(),
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    auth: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    security: { warn: vi.fn() },
  },
}));
vi.mock('@/lib/auth', () => ({
  validateLoginCSRFToken: vi.fn().mockReturnValue(true),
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
vi.mock('@/lib/auth/native-invite-acceptance', () => ({
  consumeAnyInviteIfPresent: vi.fn().mockResolvedValue({ kind: null, invitedDriveId: null, invitedPageId: null, connectionId: null, invitedOrgId: null, orgLandingPath: null }),
  consumeAllInvitesForEmail: vi.fn().mockResolvedValue({ drivesAccepted: 0, pagesAccepted: 0, connectionsCreated: 0 }),
}));
vi.mock('@/lib/auth/invite-resolver', () => ({
  resolveInviteContext: vi.fn().mockResolvedValue({ ok: false, error: 'NOT_FOUND' }),
}));
vi.mock('cookie', () => ({
  parse: vi.fn().mockReturnValue({ login_csrf: 'valid-csrf-token' }),
}));

import { POST as sendPost } from '../send/route';
import { GET as verifyGet, POST as verifyPost } from '../verify/route';
import { createExchangeCode } from '@pagespace/lib/auth/exchange-codes';

const buildSendRequest = (body: Record<string, unknown>) =>
  new Request('http://localhost/api/auth/magic-link/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Login-CSRF-Token': 'valid-csrf-token',
      Cookie: 'login_csrf=valid-csrf-token',
    },
    body: JSON.stringify(body),
  });

const extractUrlFromEmailCall = (): string => {
  expect(sendEmailMock).toHaveBeenCalledOnce();
  const args = sendEmailMock.mock.calls[0][0] as {
    react: { props: { magicLinkUrl: string } };
  };
  return args.react.props.magicLinkUrl;
};

describe('magic-link round-trip — next honoured end-to-end', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEB_APP_URL', 'https://example.com');
    vi.stubEnv('NODE_ENV', 'test');
    sendEmailMock.mockResolvedValue(undefined);
    generateTokenMock.mockReturnValue({
      token: 'tok_round_trip',
      hash: 'tok_hash',
      tokenPrefix: 'tok_',
    });
    verifyMagicLinkTokenMock.mockResolvedValue({
      ok: true,
      data: { userId: 'user_test', isNewUser: false },
    });
    loadUserAccountByEmailMock.mockResolvedValue({ id: 'user_test', suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('safe next on send body lands the user on that path after verify', async () => {
    const sendResp = await sendPost(
      buildSendRequest({
        email: 'user@example.com',
        next: '/d/drive_abc',
        tosAccepted: true,
      }),
    );
    expect(sendResp.status).toBe(200);

    const url = extractUrlFromEmailCall();
    expect(url).toContain('token=tok_round_trip');
    expect(url).toContain('next=%2Fd%2Fdrive_abc');

    const verifyResp = await verifyGet(new Request(url, { method: 'GET' }));
    expect(verifyResp.status).toBe(302);
    const location = verifyResp.headers.get('Location')!;
    expect(location).toContain('/d/drive_abc');
    expect(location).toContain('auth=success');
  });

  it('unsafe next on send body is stripped at the boundary; verify URL has no next', async () => {
    const sendResp = await sendPost(
      buildSendRequest({
        email: 'user@example.com',
        next: '//evil.com/phish',
        tosAccepted: true,
      }),
    );
    expect(sendResp.status).toBe(200);

    const url = extractUrlFromEmailCall();
    expect(url).not.toContain('next=');
    expect(url).not.toContain('evil.com');

    const verifyResp = await verifyGet(new Request(url, { method: 'GET' }));
    const location = verifyResp.headers.get('Location')!;
    expect(location).toContain('/d');
    expect(location).not.toContain('evil.com');
  });

  it('safe next on send body, but tampered to unsafe in the email link, is rejected at verify', async () => {
    const sendResp = await sendPost(
      buildSendRequest({
        email: 'user@example.com',
        next: '/d/drive_abc',
        tosAccepted: true,
      }),
    );
    expect(sendResp.status).toBe(200);
    extractUrlFromEmailCall();

    // Simulate a tampered email link — attacker swaps next= for an open
    // redirect target after the email is sent. Verify route must catch it.
    const tamperedUrl =
      'https://example.com/api/auth/magic-link/verify?token=tok_round_trip&next=' +
      encodeURIComponent('//evil.com/phish');

    const verifyResp = await verifyGet(new Request(tamperedUrl, { method: 'GET' }));
    const location = verifyResp.headers.get('Location')!;
    expect(location).toContain('/d');
    expect(location).not.toContain('evil.com');
  });
});

describe('magic-link round-trip — the desktop app that asked', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEB_APP_URL', 'https://example.com');
    loadUserAccountByEmailMock.mockResolvedValue({ id: 'user_test', suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['coder', 'pagespace'],
    ['pagespace', 'coder'],
  ])('a link %s asked for stays its own, and the email says nothing a person could change to %s', async (shell, other) => {
    let metadata: string | undefined;
    dbInsertMock.mockReturnValueOnce({
      values: vi.fn((row: { metadata?: string }) => {
        metadata = row.metadata;
        return Promise.resolve(undefined);
      }),
    });
    await sendPost(
      buildSendRequest({ email: 'user@example.com', tosAccepted: true, platform: 'desktop', deviceId: 'dev_1', deviceName: 'Mac', shell }),
    );
    const url = extractUrlFromEmailCall();
    expect([...new URL(url).searchParams.keys()]).toEqual(['token']);

    verifyMagicLinkTokenMock.mockResolvedValueOnce({
      ok: true,
      data: { userId: 'user_test', isNewUser: false, metadata },
    });
    const response = await verifyGet(new Request(`${url}&shell=${other}`));
    expect(createExchangeCode).toHaveBeenCalledWith(expect.objectContaining({ shell }));
    expect(response.headers.get('Location')).not.toContain('shell');
  });
});

describe('magic-link round-trip — inviteToken metadata binding end-to-end', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEB_APP_URL', 'https://example.com');
    vi.stubEnv('NODE_ENV', 'test');
    sendEmailMock.mockResolvedValue(undefined);
    generateTokenMock.mockReturnValue({
      token: 'tok_round_trip',
      hash: 'tok_hash',
      tokenPrefix: 'tok_',
    });
    loadUserAccountByEmailMock.mockResolvedValue({ id: 'user_test', suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('inviteToken survives send → adapter → metadata → verify and lands on the invited drive', async () => {
    const { resolveInviteContext } = await import('@/lib/auth/invite-resolver');
    const { consumeAnyInviteIfPresent } = await import('@/lib/auth/native-invite-acceptance');
    const { driveInviteRepository } = await import('@/lib/repositories/drive-invite-repository');
    vi.mocked(driveInviteRepository).findUserVerificationStatusById = vi
      .fn()
      .mockResolvedValue({ email: 'invitee@example.com', emailVerified: null, suspendedAt: null });

    vi.mocked(resolveInviteContext).mockResolvedValueOnce({
      ok: true,
      data: {
        kind: 'drive',
        driveName: 'Acme',
        inviterName: 'Jane',
        inviterAccountType: 'human' as const,
        role: 'MEMBER',
        email: 'invitee@example.com',
        isExistingUser: true,
      },
    });

    // Drive the send route — capture the metadata the adapter persists.
    let persistedMetadata: string | undefined;
    dbInsertMock.mockReturnValueOnce({
      values: vi.fn((row: { metadata?: string }) => {
        persistedMetadata = row.metadata;
        return Promise.resolve(undefined);
      }),
    });

    const sendResp = await sendPost(
      buildSendRequest({
        email: 'invitee@example.com',
        inviteToken: 'ps_invite_abc',
        tosAccepted: true,
      }),
    );
    expect(sendResp.status).toBe(200);

    // Adapter persisted the inviteToken in metadata, not in next= on the URL.
    expect(persistedMetadata).toBeDefined();
    expect(JSON.parse(persistedMetadata!)).toEqual({ inviteToken: 'ps_invite_abc' });

    const url = extractUrlFromEmailCall();
    expect(url).toContain('token=tok_round_trip');
    expect(url).not.toContain('next=');
    expect(url).not.toContain('inviteToken');

    // Feed the captured metadata back via verifyMagicLinkToken — the verify
    // route must read it, consume the invite via consumeAnyInviteIfPresent, and
    // land the user on the invited drive.
    verifyMagicLinkTokenMock.mockResolvedValueOnce({
      ok: true,
      data: { userId: 'user_test', isNewUser: false, metadata: persistedMetadata },
    });
    vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
      kind: 'drive', invitedDriveId: 'drive_invited_abc', invitedPageId: null, connectionId: null, invitedOrgId: null, orgLandingPath: null,
    });

    const verifyResp = await verifyGet(new Request(url, { method: 'GET' }));
    expect(verifyResp.status).toBe(302);

    expect(consumeAnyInviteIfPresent).toHaveBeenCalledWith(
      expect.objectContaining({ inviteToken: 'ps_invite_abc' }),
    );

    const location = verifyResp.headers.get('Location')!;
    expect(location).toContain('/d/drive_invited_abc');
    expect(location).toContain('invited=1');
    expect(location).toContain('auth=success');
  });
});

describe('magic-link round-trip — requested from the iOS app', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEB_APP_URL', 'https://example.com');
    vi.stubEnv('NODE_ENV', 'test');
    sendEmailMock.mockResolvedValue(undefined);
    generateTokenMock.mockReturnValue({
      token: 'tok_round_trip',
      hash: 'tok_hash',
      tokenPrefix: 'tok_',
    });
    loadUserAccountByEmailMock.mockResolvedValue({ id: 'user_test', suspendedAt: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** The metadata the adapter actually persisted, fed back through verify. */
  const persistedMetadata = (): string | undefined => {
    const insert = dbInsertMock.mock.results[0]?.value as { values: ReturnType<typeof vi.fn> };
    const row = insert.values.mock.calls[0]?.[0] as { metadata?: string };
    return row.metadata;
  };

  it('mints a universal link, binds the device, and redeems into bearer tokens on that device', async () => {
    const sendResp = await sendPost(
      buildSendRequest({
        email: 'user@example.com',
        tosAccepted: true,
        platform: 'ios',
        deviceId: 'dev_iphone',
        deviceName: 'iOS App',
        next: '/d/drive_abc',
      }),
    );
    expect(sendResp.status).toBe(200);

    // The email carries the claimed page, not the API endpoint.
    const url = extractUrlFromEmailCall();
    expect(url).toBe('https://example.com/auth/magic-link/tok_round_trip?next=%2Fd%2Fdrive_abc');

    // The row remembers which device asked.
    const metadata = persistedMetadata();
    expect(metadata).toBeDefined();
    expect(JSON.parse(metadata!)).toEqual({ platform: 'ios', deviceId: 'dev_iphone', deviceName: 'iOS App' });

    verifyMagicLinkTokenMock.mockResolvedValue({
      ok: true,
      data: { userId: 'user_test', isNewUser: false, metadata },
    });

    // What the in-app page does with that URL.
    const parsed = new URL(url);
    const token = parsed.pathname.split('/').pop()!;
    const next = parsed.searchParams.get('next')!;
    const redeemResp = await verifyPost(
      new Request('https://example.com/api/auth/magic-link/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, next, deviceId: 'dev_iphone' }),
      }),
    );
    expect(redeemResp.status).toBe(200);
    const body = (await redeemResp.json()) as Record<string, unknown>;
    expect(body).toEqual(
      expect.objectContaining({
        sessionToken: 'ps_sess_round_trip',
        csrfToken: 'mock-csrf-token',
        deviceToken: 'ps_dev_round_trip',
        redirectTo: '/d/drive_abc?auth=success',
      }),
    );
  });

  it('the same link opened in a browser signs that browser in by cookie, with no bearer tokens', async () => {
    await sendPost(
      buildSendRequest({
        email: 'user@example.com',
        tosAccepted: true,
        platform: 'ios',
        deviceId: 'dev_iphone',
        deviceName: 'iOS App',
      }),
    );
    const url = extractUrlFromEmailCall();
    expect(url).toBe('https://example.com/auth/magic-link/tok_round_trip');
    verifyMagicLinkTokenMock.mockResolvedValue({
      ok: true,
      data: { userId: 'user_test', isNewUser: false, metadata: persistedMetadata() },
    });

    const redeemResp = await verifyPost(
      new Request('https://example.com/api/auth/magic-link/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'tok_round_trip' }),
      }),
    );
    const body = (await redeemResp.json()) as Record<string, unknown>;
    expect(body.redirectTo).toBe('/d?auth=success');
    expect(body).not.toHaveProperty('sessionToken');
    expect(body).not.toHaveProperty('deviceToken');
  });

  it('a link requested from a browser keeps the plain verify URL, which the app does not claim', async () => {
    await sendPost(buildSendRequest({ email: 'user@example.com', tosAccepted: true }));

    expect(extractUrlFromEmailCall()).toBe(
      'https://example.com/api/auth/magic-link/verify?token=tok_round_trip',
    );
    expect(persistedMetadata()).toBeUndefined();
  });
});
