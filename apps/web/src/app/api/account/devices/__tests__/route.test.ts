import { describe, it, expect, beforeEach, vi, beforeAll, afterAll } from 'vitest';
import { NextResponse } from 'next/server';
import type { SessionAuthResult, AuthError } from '@/lib/auth';

// Mock at the service seam level
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
  getBearerToken: (request: Request) => request.headers.get('authorization')?.slice('Bearer '.length) ?? null,
}));

const findSession = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/db/db', () => ({ db: { query: { sessions: { findFirst: findSession } } } }));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    auth: {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
    },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  audit: vi.fn(),
  auditRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/auth/token-utils', () => ({
  hashToken: vi.fn((token: string) => `hashed_${token}`),
}));
vi.mock('@pagespace/lib/auth/secure-compare', () => ({
  secureCompare: vi.fn(),
}));

vi.mock('@pagespace/lib/auth/device-auth-utils', () => ({
  getUserDeviceTokens: vi.fn(),
  signOutOtherDevices: vi.fn(),
}));

import { GET, DELETE } from '../route';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { CallingSessionEndedError } from '@pagespace/db/transactions/auth-transactions';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { secureCompare } from '@pagespace/lib/auth/secure-compare';
import { getUserDeviceTokens, signOutOtherDevices } from '@pagespace/lib/auth/device-auth-utils';

// Test helpers
const mockSessionAuth = (userId: string, tokenVersion = 0): SessionAuthResult => ({
  userId,
  tokenVersion,
  tokenType: 'session',
  sessionId: 'test-session-id',
  role: 'user',
  adminRoleVersion: 0,
});

const mockAuthError = (status = 401): AuthError => ({
  error: NextResponse.json({ error: 'Unauthorized' }, { status }),
});

const createGetRequest = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/account/devices', {
    method: 'GET',
    headers,
  });

const createDeleteRequest = (headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/account/devices', {
    method: 'DELETE',
    headers,
  });

const mockDeviceToken = (overrides: Record<string, unknown> = {}) => ({
  id: 'device-1',
  platform: 'desktop' as const,
  deviceName: 'My MacBook',
  deviceId: 'dev-abc123',
  lastUsedAt: new Date('2024-06-01'),
  trustScore: 100,
  suspiciousActivityCount: 0,
  ipAddress: '192.168.1.1',
  lastIpAddress: '192.168.1.1',
  location: 'Home',
  userAgent: 'Mozilla/5.0',
  createdAt: new Date('2024-01-01'),
  expiresAt: new Date('2025-01-01'),
  tokenHash: 'hashed_device_token_123',
  ...overrides,
});

// ============================================================================
// GET /api/account/devices
// ============================================================================

// Modelled behind ONE trusted reverse proxy: off Fly, x-forwarded-for and
// x-real-ip are default-deny unless TRUSTED_PROXY_HOPS declares the proxies
// in front (Agent Signup Phase 2b, security/client-ip.ts).
const ORIGINAL_TRUSTED_PROXY_HOPS = process.env.TRUSTED_PROXY_HOPS;
beforeAll(() => {
  process.env.TRUSTED_PROXY_HOPS = '1';
});
afterAll(() => {
  if (ORIGINAL_TRUSTED_PROXY_HOPS === undefined) delete process.env.TRUSTED_PROXY_HOPS;
  else process.env.TRUSTED_PROXY_HOPS = ORIGINAL_TRUSTED_PROXY_HOPS;
});

describe('GET /api/account/devices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSessionAuth('user-1'));
    vi.mocked(isAuthError).mockReturnValue(false);
  });

  describe('authentication', () => {
    it('returns auth error when not authenticated', async () => {
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

      const response = await GET(createGetRequest());

      expect(response.status).toBe(401);
    });

    it('uses session-only auth without CSRF for reads', async () => {
      vi.mocked(getUserDeviceTokens).mockResolvedValue([]);

      const request = createGetRequest();
      await GET(request);

      expect(authenticateRequestWithOptions).toHaveBeenCalledWith(
        request,
        { allow: ['session'], requireCSRF: false }
      );
    });
  });

  describe('device listing', () => {
    it('returns empty array when no devices', async () => {
      vi.mocked(getUserDeviceTokens).mockResolvedValue([]);

      const response = await GET(createGetRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual([]);
    });

    it('returns formatted device list', async () => {
      vi.mocked(getUserDeviceTokens).mockResolvedValue([mockDeviceToken()] as never);
      vi.mocked(secureCompare).mockReturnValue(false);

      const response = await GET(createGetRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toHaveLength(1);
      expect(body[0]).toEqual({
        id: 'device-1',
        platform: 'desktop',
        deviceName: 'My MacBook',
        deviceId: 'dev-abc123',
        lastUsedAt: '2024-06-01T00:00:00.000Z',
        trustScore: 100,
        suspiciousActivityCount: 0,
        ipAddress: '192.168.1.1',
        lastIpAddress: '192.168.1.1',
        location: 'Home',
        userAgent: 'Mozilla/5.0',
        createdAt: '2024-01-01T00:00:00.000Z',
        expiresAt: '2025-01-01T00:00:00.000Z',
        isCurrent: false,
      });
    });

    it('uses createdAt as fallback when lastUsedAt is null', async () => {
      vi.mocked(getUserDeviceTokens).mockResolvedValue([
        // @ts-expect-error - partial mock data
        mockDeviceToken({ lastUsedAt: null }),
      ]);
      vi.mocked(secureCompare).mockReturnValue(false);

      const response = await GET(createGetRequest());
      const body = await response.json();

      expect(body[0].lastUsedAt).toBe('2024-01-01T00:00:00.000Z');
    });

    it('marks current device with isCurrent=true', async () => {
      vi.mocked(getUserDeviceTokens).mockResolvedValue([
        // @ts-expect-error - partial mock data
        mockDeviceToken({ tokenHash: 'hashed_my-device-token' }),
      ]);
      vi.mocked(secureCompare).mockReturnValue(true);

      const response = await GET(
        createGetRequest({ 'x-device-token': 'my-device-token' })
      );
      const body = await response.json();

      expect(body[0].isCurrent).toBe(true);
      expect(hashToken).toHaveBeenCalledWith('my-device-token');
    });

    it('sets isCurrent=false when no x-device-token header', async () => {
      vi.mocked(getUserDeviceTokens).mockResolvedValue([mockDeviceToken()] as never);

      const response = await GET(createGetRequest());
      const body = await response.json();

      expect(body[0].isCurrent).toBe(false);
    });

    it.each([
      ['its session names, on its platform', 'dev-abc123', 'dev-abc123', 'desktop', true],
      ['its session names, but a browser token holds', 'dev-abc123', 'dev-abc123', 'web', false],
      ['another session names', 'dev-other', 'dev-abc123', 'desktop', false],
      ['an id that devices share names', 'unknown', 'unknown', 'desktop', false],
    ] as const)('marks for a native client, which sends no token, the device %s: %s, %s, %s', async (_, named, deviceId, platform, isCurrent) => {
      findSession.mockResolvedValueOnce({ deviceId: named });
      vi.mocked(getUserDeviceTokens).mockResolvedValue([mockDeviceToken({ deviceId, platform })] as never);

      const response = await GET(createGetRequest({
        authorization: 'Bearer ps_sess_x', 'user-agent': 'Mozilla/5.0 (Macintosh) PageSpace/1.0 Chrome/130 Electron/33.0 Safari/537.36',
      }));

      expect((await response.json())[0].isCurrent).toBe(isCurrent);
    });

    it('sets isCurrent=false when device has no tokenHash', async () => {
      vi.mocked(getUserDeviceTokens).mockResolvedValue([
        // @ts-expect-error - partial mock data
        mockDeviceToken({ tokenHash: null }),
      ]);

      const response = await GET(
        createGetRequest({ 'x-device-token': 'some-token' })
      );
      const body = await response.json();

      expect(body[0].isCurrent).toBe(false);
    });
  });

  describe('error handling', () => {
    it('returns 500 when getUserDeviceTokens throws', async () => {
      vi.mocked(getUserDeviceTokens).mockRejectedValueOnce(new Error('DB error'));

      const response = await GET(createGetRequest());
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Failed to fetch devices');
    });
  });
});

// ============================================================================
// DELETE /api/account/devices
// ============================================================================

describe('DELETE /api/account/devices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSessionAuth('user-1'));
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(signOutOtherDevices).mockResolvedValue({});
  });

  it('returns auth error when not authenticated', async () => {
    vi.mocked(isAuthError).mockReturnValue(true);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockAuthError(401));

    expect((await DELETE(createDeleteRequest())).status).toBe(401);
    expect(signOutOtherDevices).not.toHaveBeenCalled();
  });

  it('uses session-only auth with CSRF for writes', async () => {
    const request = createDeleteRequest();
    await DELETE(request);

    expect(authenticateRequestWithOptions).toHaveBeenCalledWith(request, { allow: ['session'], requireCSRF: true });
  });

  it('signs out the others for the asking session, and answers no token where none was made', async () => {
    const response = await DELETE(createDeleteRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'All other devices have been logged out' });
    expect(signOutOtherDevices).toHaveBeenCalledWith({
      userId: 'user-1', sessionId: 'test-session-id', platform: 'web', deviceToken: null, userAgent: undefined, ipAddress: 'unknown',
    });
  });

  it('passes on the device token, user agent and address of the request, and answers the new token', async () => {
    vi.mocked(signOutOtherDevices).mockResolvedValue({ renewed: { deviceToken: 'new_device_token_xyz', deviceId: 'dev-1' } });
    const response = await DELETE(createDeleteRequest({
      'x-device-token': 'ps_dev_current_token', 'user-agent': 'TestAgent/1.0', 'x-forwarded-for': '10.0.0.1,10.0.0.2',
    }));

    expect(await response.json()).toMatchObject({ deviceToken: 'new_device_token_xyz', deviceId: 'dev-1' });
    expect(signOutOtherDevices).toHaveBeenCalledWith({
      userId: 'user-1', sessionId: 'test-session-id', platform: 'web', deviceToken: 'ps_dev_current_token', userAgent: 'TestAgent/1.0', ipAddress: '10.0.0.2',
    });
  });

  it.each([
    ['desktop', 'Mozilla/5.0 (Macintosh) PageSpace/1.0 Chrome/130 Electron/33.0 Safari/537.36'],
    ['android', 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36'],
    ['ios', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'],
  ])('knows a native client by its bearer session (%s)', async (platform, userAgent) => {
    await DELETE(createDeleteRequest({ authorization: 'Bearer ps_sess_x', 'user-agent': userAgent }));

    expect(signOutOtherDevices).toHaveBeenCalledWith(expect.objectContaining({ platform }));
  });

  it('returns 401 when the asking session has ended meanwhile', async () => {
    vi.mocked(signOutOtherDevices).mockRejectedValueOnce(new CallingSessionEndedError());

    expect((await DELETE(createDeleteRequest())).status).toBe(401);
  });

  it('returns 500 when signing out fails', async () => {
    vi.mocked(signOutOtherDevices).mockRejectedValueOnce(new Error('DB error'));
    const response = await DELETE(createDeleteRequest());

    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe('Failed to revoke devices');
  });
});
