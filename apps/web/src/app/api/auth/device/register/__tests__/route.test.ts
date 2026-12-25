import { describe, it, expect, beforeEach, vi } from 'vitest';

const { CallingSessionEndedError, DeviceIdInUseError } = vi.hoisted(() => ({ CallingSessionEndedError: class extends Error {}, DeviceIdInUseError: class extends Error {} }));
vi.mock('@pagespace/db/transactions/auth-transactions', () => ({ CallingSessionEndedError, DeviceIdInUseError }));
vi.mock('@pagespace/lib/auth/device-auth-utils', () => ({ validateOrCreateDeviceToken: vi.fn() }));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: { error?: unknown }) => 'error' in result),
  getClientIP: vi.fn().mockReturnValue('127.0.0.1'),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    auth: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    security: {
      warn: vi.fn(),
    },
  },
}));
vi.mock('@pagespace/lib/audit/security-audit', () => ({
  securityAudit: {
    logAuthSuccess: vi.fn().mockResolvedValue(undefined),
    logAuthFailure: vi.fn().mockResolvedValue(undefined),
    logTokenCreated: vi.fn().mockResolvedValue(undefined),
    logTokenRevoked: vi.fn().mockResolvedValue(undefined),
    logDataAccess: vi.fn().mockResolvedValue(undefined),
    logEvent: vi.fn().mockResolvedValue(undefined),
    logLogout: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn(),
  resetDistributedRateLimit: vi.fn().mockResolvedValue(undefined),
  DISTRIBUTED_RATE_LIMITS: {
    REFRESH: { maxAttempts: 10, windowMs: 300000 },
  },
}));

vi.mock('@/lib/repositories/auth-repository', () => ({
  authRepository: {
    findUserById: vi.fn(),
  },
}));

import { POST } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { authRepository } from '@/lib/repositories/auth-repository';

function createRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/auth/device/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/auth/device/register', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
      userId: 'user-123',
      tokenType: 'session' as const,
      tokenVersion: 0,
      adminRoleVersion: 0,
      scopes: ['*'],
      sessionId: 'session-123',
      expiresAt: new Date(Date.now() + 86400000),
    } as never);

    vi.mocked(checkDistributedRateLimit).mockResolvedValue({
      allowed: true,
      retryAfter: undefined,
      attemptsRemaining: 9,
    });

    vi.mocked(authRepository.findUserById).mockResolvedValue({
      id: 'user-123',
      tokenVersion: 0,
    } as never);

    vi.mocked(validateOrCreateDeviceToken).mockResolvedValue({ deviceToken: 'ps_dev_mock_device_token', deviceId: 'device-named', deviceTokenRecordId: 'row-1', isNew: true });
  });

  it('returns 200 with deviceToken on success', async () => {
    const response = await POST(createRequest({ deviceId: 'device-abc', deviceName: 'Chrome' }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ deviceToken: 'ps_dev_mock_device_token', deviceId: 'device-named' });
  });

  it('returns 401 when unauthenticated', async () => {
    const errorResponse = Response.json({ error: 'Unauthorized' }, { status: 401 });
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ error: errorResponse as never });

    const response = await POST(createRequest({ deviceId: 'device-abc' }));

    expect(response.status).toBe(401);
  });

  it('returns 400 when deviceId is missing', async () => {
    const response = await POST(createRequest({}));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe('Invalid request');
  });

  it('returns 400 when deviceId exceeds max length', async () => {
    const longId = 'a'.repeat(129);
    const response = await POST(createRequest({ deviceId: longId }));

    expect(response.status).toBe(400);
  });

  it('returns 429 when rate limited', async () => {
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({
      allowed: false,
      retryAfter: 300,
      attemptsRemaining: 0,
    });

    const response = await POST(createRequest({ deviceId: 'device-abc' }));

    expect(response.status).toBe(429);
  });

  it('returns 404 when user not found', async () => {
    vi.mocked(authRepository.findUserById).mockResolvedValue(undefined as never);

    const response = await POST(createRequest({ deviceId: 'device-abc' }));
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.error).toBe('User not found');
  });

  it('calls validateOrCreateDeviceToken with correct params', async () => {
    await POST(createRequest({ deviceId: 'device-abc', deviceName: 'Firefox' }));

    expect(validateOrCreateDeviceToken).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-123',
        deviceId: 'device-abc',
        tokenVersion: 0,
        callingSessionId: 'session-123',
        platform: 'web',
        providedDeviceToken: null,
      }),
    );
  });

  it('returns 401 when the session that asks has ended', async () => {
    vi.mocked(validateOrCreateDeviceToken).mockRejectedValue(new CallingSessionEndedError());
    expect((await POST(createRequest({ deviceId: 'device-abc' }))).status).toBe(401);
  });

  it('returns 409 when the session may not have the id it asks for', async () => {
    vi.mocked(validateOrCreateDeviceToken).mockRejectedValue(new DeviceIdInUseError());
    expect((await POST(createRequest({ deviceId: 'device-abc' }))).status).toBe(409);
  });

  it.each([
    [{ authenticatedAtMs: 1_700_000_000_000, assurance: 'user_verified_passkey' as const }, { authenticatedAtMs: 1_700_000_000_000, assurance: 'user_verified_passkey' }],
    [undefined, null],
  ])('SEC-2 (partial) the device token carries the registering session\'s evidence unchanged (D-OW-45)', async (authentication, expected) => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
      userId: 'user-123', tokenType: 'session', sessionId: 'session-123', authentication,
    } as never);

    await POST(createRequest({ deviceId: 'device-abc' }));

    expect(validateOrCreateDeviceToken).toHaveBeenCalledWith(expect.objectContaining({ authentication: expected }));
  });
});
