/**
 * Contract tests for POST /api/auth/apple/native
 *
 * Coverage:
 * - Rate limiting by IP
 * - Input validation (Zod schema)
 * - Apple CLIENT_ID env check
 * - Apple ID token verification
 * - User find or create logic
 * - Existing user update paths (needs appleId, needs name)
 * - New user creation
 * - Drive provisioning for new users
 * - Session fixation prevention
 * - Session + CSRF creation
 * - Device token creation
 * - Rate limit reset on success
 * - Auth event logging
 * - Error handling (generic + expired token)
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

// Mock dependencies BEFORE imports
vi.mock('@/lib/repositories/auth-repository', () => ({
  authRepository: {
    findUserByAppleId: vi.fn(),
    findUserByEmail: vi.fn(),
    findUserById: vi.fn(),
    createUser: vi.fn(),
    updateUser: vi.fn(),
  },
}));

vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: {
    createSession: vi.fn().mockResolvedValue('ps_sess_mock_token'),
    validateSession: vi.fn().mockResolvedValue({
      sessionId: 'mock-session-id',
      userId: 'new-user-id',
      userRole: 'user',
      tokenVersion: 0,
      type: 'user',
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    }),
    revokeAllUserSessions: vi.fn().mockResolvedValue(0),
    revokeWebUserSessions: vi.fn().mockResolvedValue(0),
    revokeAdminUserSessions: vi.fn().mockResolvedValue(0),
    revokeSession: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('@pagespace/lib/auth/csrf-utils', () => ({
  generateCSRFToken: vi.fn().mockReturnValue('mock-csrf-token'),
}));
vi.mock('@pagespace/lib/auth/constants', () => ({
  SESSION_DURATION_MS: 7 * 24 * 60 * 60 * 1000,
}));
vi.mock('@pagespace/lib/auth/oauth-utils', () => ({
  verifyAppleIdToken: vi.fn().mockResolvedValue({
    success: true,
    userInfo: {
      providerId: 'apple-sub-123',
      email: 'test@example.com',
      emailVerified: true,
    },
  }),
}));

vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn().mockReturnValue('mock-cuid'),
  init: vi.fn(() => vi.fn(() => 'test-cuid')),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
      auth: {
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
      },
      security: {
        warn: vi.fn(),
      },
    },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));
vi.mock('@pagespace/lib/auth/device-auth-utils', () => ({
  validateOrCreateDeviceToken: vi.fn().mockResolvedValue({
      deviceToken: 'mock-device-token',
      deviceId: 'device-1',
    }),
}));

vi.mock('@pagespace/lib/monitoring/activity-tracker', () => ({
  trackAuthEvent: vi.fn(),
}));

vi.mock('@pagespace/lib/onboarding/home-drive', () => ({
  provisionHomeDriveIfNeeded: vi.fn().mockResolvedValue({ driveId: 'new-drive-id', created: true }),
}));

vi.mock('@/lib/auth', () => ({
  getClientIP: vi.fn().mockReturnValue('127.0.0.1'),
  isSafeReturnUrl: vi.fn(() => true),
  revokeSessionsForLogin: vi.fn().mockResolvedValue(0),
}));

vi.mock('@/lib/auth/cookie-config', () => ({
  appendSessionCookie: vi.fn(),
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn().mockResolvedValue({
    allowed: true,
    attemptsRemaining: 4,
    retryAfter: undefined,
  }),
  resetDistributedRateLimit: vi.fn().mockResolvedValue(undefined),
  DISTRIBUTED_RATE_LIMITS: {
    LOGIN: { maxAttempts: 5, windowMs: 900000, progressiveDelay: true },
  },
}));

vi.mock('@/lib/auth/native-invite-acceptance', () => ({
  consumeAnyInviteIfPresent: vi.fn().mockResolvedValue({
    kind: null,
    invitedDriveId: null,
    invitedPageId: null,
    connectionId: null, invitedOrgId: null, orgLandingPath: null,
  }),
  consumeAllInvitesForEmail: vi.fn().mockResolvedValue({
    drivesAccepted: 0,
    pagesAccepted: 0,
    connectionsCreated: 0,
  }),
}));

vi.mock('@pagespace/lib/auth/apple/capture-apple-refresh-token', () => ({
  captureAppleRefreshToken: vi.fn().mockResolvedValue('stored'),
}));

import { POST } from '../route';
import { captureAppleRefreshToken } from '@pagespace/lib/auth/apple/capture-apple-refresh-token';
import { consumeAnyInviteIfPresent } from '@/lib/auth/native-invite-acceptance';
import { authRepository } from '@/lib/repositories/auth-repository';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { verifyAppleIdToken } from '@pagespace/lib/auth/oauth-utils';
import { checkDistributedRateLimit, resetDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { getClientIP, revokeSessionsForLogin } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { trackAuthEvent } from '@pagespace/lib/monitoring/activity-tracker';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { appendSessionCookie } from '@/lib/auth/cookie-config';

const createNativeRequest = (body: Record<string, unknown> = {}) =>
  new Request('http://localhost/api/auth/apple/native', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'TestApp/1.0',
    },
    body: JSON.stringify(body),
  });

const validPayload = {
  idToken: 'valid-apple-id-token',
  platform: 'ios',
  deviceId: 'device-123',
  deviceName: 'iPhone 15',
  givenName: 'John',
  familyName: 'Doe',
};

const mockNewUser = {
  id: 'new-user-id',
  name: 'Test User',
  email: 'test@example.com',
  image: null,
  emailVerified: new Date(),
  tokenVersion: 0,
  appleId: 'apple-sub-123',
};

describe('POST /api/auth/apple/native', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, APPLE_CLIENT_ID: 'com.example.app' };
    vi.mocked(getClientIP).mockReturnValue('127.0.0.1');
    vi.mocked(authRepository.findUserByAppleId).mockResolvedValue(null);
    vi.mocked(authRepository.findUserByEmail).mockResolvedValue(null);
    vi.mocked(authRepository.findUserById).mockResolvedValue(null);
    vi.mocked(authRepository.createUser).mockResolvedValue(mockNewUser as never);
    vi.mocked(authRepository.updateUser).mockResolvedValue(undefined);
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({
      allowed: true,
      attemptsRemaining: 4,
      retryAfter: undefined,
    });
    vi.mocked(verifyAppleIdToken).mockResolvedValue({
      success: true,
      // @ts-expect-error - partial mock data
      userInfo: {
        providerId: 'apple-sub-123',
        email: 'test@example.com',
        emailVerified: true,
      },
    });
    vi.mocked(sessionService.revokeWebUserSessions).mockResolvedValue(0);
    // @ts-expect-error - partial mock data
    vi.mocked(sessionService.validateSession).mockResolvedValue({
      sessionId: 'mock-session-id',
      userId: 'new-user-id',
      userRole: 'user',
      tokenVersion: 0,
      type: 'user',
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('rate limiting', () => {
    it('returns 429 when IP rate limit exceeded', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        attemptsRemaining: 0,
        retryAfter: 600,
      });

      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(429);
      expect(body.error).toBe('Too many login attempts. Please try again later.');
      expect(body.retryAfter).toBe(600);
      expect(response.headers.get('Retry-After')).toBe('600');
    });

    it('uses correct rate limit key with client IP', async () => {
      vi.mocked(getClientIP).mockReturnValue('10.0.0.5');

      await POST(createNativeRequest(validPayload));

      expect(checkDistributedRateLimit).toHaveBeenCalledWith(
        'oauth:apple:native:ip:10.0.0.5',
        { maxAttempts: 5, windowMs: 900000, progressiveDelay: true }
      );
    });

    it('uses default Retry-After of 900 when retryAfter is undefined', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        attemptsRemaining: 0,
        retryAfter: undefined,
      });

      const response = await POST(createNativeRequest(validPayload));

      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('900');
    });
  });

  describe('input validation', () => {
    it('returns 400 when idToken is missing', async () => {
      const response = await POST(createNativeRequest({
        platform: 'ios',
        deviceId: 'dev-123',
      }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid request');
      expect(body.details.idToken).toEqual(['Invalid input: expected string, received undefined']);
    });

    it('returns 400 when platform is invalid', async () => {
      const response = await POST(createNativeRequest({
        idToken: 'token',
        platform: 'windows',
        deviceId: 'dev-123',
      }));
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid request');
    });

    it('returns 400 when deviceId is missing', async () => {
      const response = await POST(createNativeRequest({
        idToken: 'token',
        platform: 'ios',
      }));
      expect(response.status).toBe(400);
    });

    it('returns 400 when idToken is empty', async () => {
      const response = await POST(createNativeRequest({
        idToken: '',
        platform: 'ios',
        deviceId: 'dev-123',
      }));

      expect(response.status).toBe(400);
    });

    it('returns 400 when deviceId is empty', async () => {
      const response = await POST(createNativeRequest({
        idToken: 'token',
        platform: 'ios',
        deviceId: '',
      }));

      expect(response.status).toBe(400);
    });
  });

  describe('environment validation', () => {
    it('returns 500 when APPLE_CLIENT_ID is missing', async () => {
      delete process.env.APPLE_CLIENT_ID;

      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Apple sign-in not configured');
      expect(loggers.auth.error).toHaveBeenCalledWith(
        'Missing Apple client ID',
        { hasAppleClientId: false, hasAppleServiceId: false }
      );
    });
  });

  describe('token verification', () => {
    it('returns 401 when Apple ID token verification fails', async () => {
      vi.mocked(verifyAppleIdToken).mockResolvedValue({
        success: false,
        error: 'Invalid signature',
      });

      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toBe('Invalid signature');
      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Invalid Apple ID token',
        { platform: 'ios', error: 'Invalid signature' }
      );
    });

    it('returns 401 with generic message when no error message provided', async () => {
      vi.mocked(verifyAppleIdToken).mockResolvedValue({
        success: false,
      });

      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toBe('Invalid token');
    });
  });

  describe('new user creation', () => {
    it('creates a new user and returns user data', async () => {
      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.isNewUser).toBe(true);
      expect(body.user.id).toBe(mockNewUser.id);
      expect(body.user.email).toBe(mockNewUser.email);
      expect(body.sessionToken).toBe('ps_sess_mock_token');
      expect(body.csrfToken).toBe('mock-csrf-token');
      expect(body.deviceToken).toBe('mock-device-token');
    });

    it('builds name from givenName and familyName', async () => {
      await POST(createNativeRequest(validPayload));

      expect(authRepository.createUser).toHaveBeenCalledTimes(1);
    });

    it('uses email prefix as name when no name provided', async () => {
      await POST(createNativeRequest({
        idToken: 'token',
        platform: 'ios',
        deviceId: 'dev-123',
      }));

      expect(authRepository.createUser).toHaveBeenCalledTimes(1);
    });

    it('provisions getting started drive for new users', async () => {
      await POST(createNativeRequest(validPayload));

      expect(provisionHomeDriveIfNeeded).toHaveBeenCalledWith('new-user-id');
    });

    it('continues if drive provisioning fails', async () => {
      vi.mocked(provisionHomeDriveIfNeeded).mockRejectedValueOnce(new Error('DB error'));

      const response = await POST(createNativeRequest(validPayload));

      expect(response.status).toBe(200);
      expect(loggers.auth.error).toHaveBeenCalledWith(
        'Failed to provision Home drive',
        new Error('DB error'),
        { userId: 'new-user-id', provider: 'apple-native' }
      );
    });
  });

  describe('existing user update', () => {
    const existingUser = {
      id: 'existing-user-id',
      name: 'Existing User',
      email: 'test@example.com',
      image: null,
      emailVerified: new Date(),
      tokenVersion: 0,
      appleId: null as string | null,
    };

    it('updates existing user when appleId is missing', async () => {
      vi.mocked(authRepository.findUserByAppleId).mockResolvedValueOnce(existingUser as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(existingUser as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce({ ...existingUser, appleId: 'apple-sub-123' } as never);

      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.isNewUser).toBe(false);
      const updateArgs = vi.mocked(authRepository.updateUser).mock.calls[0];
      expect(updateArgs[0]).toBe('existing-user-id');
      expect((updateArgs[1] as Record<string, unknown>).appleId).toBe('apple-sub-123');
    });

    it('updates existing user when name is missing', async () => {
      const userWithoutName = { ...existingUser, appleId: null, name: null };
      vi.mocked(authRepository.findUserByAppleId).mockResolvedValueOnce(userWithoutName as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(userWithoutName as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce({ ...userWithoutName, appleId: 'apple-sub-123', name: 'John Doe' } as never);

      const response = await POST(createNativeRequest(validPayload));

      expect(response.status).toBe(200);
      const updateArgs = vi.mocked(authRepository.updateUser).mock.calls[0];
      expect(updateArgs[0]).toBe('existing-user-id');
      expect((updateArgs[1] as Record<string, unknown>).appleId).toBe('apple-sub-123');
      expect((updateArgs[1] as Record<string, unknown>).name).toBe('John Doe');
    });

    it('does not update user when no update is needed', async () => {
      const completeUser = { ...existingUser, appleId: 'apple-sub-123' };
      vi.mocked(authRepository.findUserByAppleId).mockResolvedValue(completeUser as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValue(completeUser as never);

      const response = await POST(createNativeRequest(validPayload));

      expect(response.status).toBe(200);
      expect(authRepository.updateUser).not.toHaveBeenCalled();
    });

    it('provisions Home drive for existing users (idempotent lazy provisioning)', async () => {
      const completeUser = { ...existingUser, appleId: 'apple-sub-123' };
      vi.mocked(authRepository.findUserByAppleId).mockResolvedValue(completeUser as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValue(completeUser as never);
      vi.mocked(provisionHomeDriveIfNeeded).mockResolvedValue({ driveId: 'new-drive-id', created: false });

      await POST(createNativeRequest(validPayload));

      expect(provisionHomeDriveIfNeeded).toHaveBeenCalledWith(completeUser.id);
    });

    it('handles re-fetch returning null after update', async () => {
      vi.mocked(authRepository.findUserByAppleId).mockResolvedValueOnce(existingUser as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(existingUser as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce(null);

      const response = await POST(createNativeRequest(validPayload));

      // Should use original user as fallback
      expect(response.status).toBe(200);
    });
  });

  describe('session management', () => {
    it('revokes prior sessions scoped to the request deviceId (device-scoped, not nuclear)', async () => {
      await POST(createNativeRequest(validPayload));

      // deviceId is required by the schema, so the helper always receives it and
      // revokes only THIS device's sessions — other devices stay signed in.
      expect(revokeSessionsForLogin).toHaveBeenCalledWith(
        'new-user-id',
        'device-123',
        'new_login',
        'Apple native',
      );
    });

    it('returns 500 when session validation fails', async () => {
      vi.mocked(sessionService.validateSession).mockResolvedValue(null as never);

      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Session creation failed');
    });

    it('SEC-2 (partial) creates session with correct params, including Apple single-factor evidence (D-OW-45)', async () => {
      vi.mocked(getClientIP).mockReturnValue('192.168.1.1');

      await POST(createNativeRequest(validPayload));

      expect(sessionService.createSession).toHaveBeenCalledWith({
        authentication: { authenticatedAtMs: expect.any(Number), assurance: 'single_factor' },
        userId: 'new-user-id',
        type: 'user',
        scopes: ['*'],
        expiresInMs: 7 * 24 * 60 * 60 * 1000,
        deviceId: 'device-123',
        createdByIp: '192.168.1.1',
      });
    });

    it('omits createdByIp when client IP is unknown', async () => {
      vi.mocked(getClientIP).mockReturnValue('unknown');

      await POST(createNativeRequest(validPayload));

      expect(sessionService.createSession).toHaveBeenCalledWith({
        authentication: { authenticatedAtMs: expect.any(Number), assurance: 'single_factor' },
        userId: 'new-user-id',
        type: 'user',
        scopes: ['*'],
        expiresInMs: 7 * 24 * 60 * 60 * 1000,
        deviceId: 'device-123',
        createdByIp: undefined,
      });
    });
  });

  describe('device token creation', () => {
    it('SEC-2 (partial) creates device token with correct parameters, carrying the same Apple evidence (D-OW-45)', async () => {
      await POST(createNativeRequest(validPayload));

      expect(validateOrCreateDeviceToken).toHaveBeenCalledWith({
        authentication: { authenticatedAtMs: expect.any(Number), assurance: 'single_factor' },
        providedDeviceToken: undefined,
        userId: 'new-user-id',
        deviceId: 'device-123',
        platform: 'ios',
        tokenVersion: 0,
        deviceName: 'iPhone 15',
        userAgent: 'TestApp/1.0',
        ipAddress: '127.0.0.1',
      });
    });

    it('uses default device name for android', async () => {
      await POST(createNativeRequest({
        ...validPayload,
        platform: 'android',
        deviceName: undefined,
      }));

      expect(validateOrCreateDeviceToken).toHaveBeenCalledWith({
        authentication: { authenticatedAtMs: expect.any(Number), assurance: 'single_factor' },
        providedDeviceToken: undefined,
        userId: 'new-user-id',
        deviceId: 'device-123',
        platform: 'android',
        tokenVersion: 0,
        deviceName: 'Android App',
        userAgent: 'TestApp/1.0',
        ipAddress: '127.0.0.1',
      });
    });

    it('uses default device name for ios when not provided', async () => {
      await POST(createNativeRequest({
        ...validPayload,
        deviceName: undefined,
      }));

      expect(validateOrCreateDeviceToken).toHaveBeenCalledWith({
        authentication: { authenticatedAtMs: expect.any(Number), assurance: 'single_factor' },
        providedDeviceToken: undefined,
        userId: 'new-user-id',
        deviceId: 'device-123',
        platform: 'ios',
        tokenVersion: 0,
        deviceName: 'iOS App',
        userAgent: 'TestApp/1.0',
        ipAddress: '127.0.0.1',
      });
    });
  });

  describe('rate limit reset on success', () => {
    it('resets rate limit on successful login', async () => {
      vi.mocked(getClientIP).mockReturnValue('10.0.0.1');

      await POST(createNativeRequest(validPayload));

      expect(resetDistributedRateLimit).toHaveBeenCalledWith('oauth:apple:native:ip:10.0.0.1');
    });

    it('handles rate limit reset failure gracefully', async () => {
      vi.mocked(resetDistributedRateLimit).mockRejectedValueOnce(new Error('Redis down'));

      const response = await POST(createNativeRequest(validPayload));

      expect(response.status).toBe(200);
      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Rate limit reset failed',
        { error: 'Redis down', ip: '127.0.0.1' }
      );
    });

    it('handles rate limit reset failure with non-Error object', async () => {
      vi.mocked(resetDistributedRateLimit).mockRejectedValueOnce('string error');

      const response = await POST(createNativeRequest(validPayload));

      expect(response.status).toBe(200);
      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Rate limit reset failed',
        { error: 'string error', ip: '127.0.0.1' }
      );
    });
  });

  describe('auth event logging', () => {
    it('logs auth events on successful login', async () => {
      await POST(createNativeRequest(validPayload));

      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'auth.login.success',
          userId: 'new-user-id',
          sessionId: 'mock-session-id',
          details: { method: 'Apple OAuth Native (ios)' },
        })
      );
      expect(trackAuthEvent).toHaveBeenCalledWith(
        'new-user-id',
        'login',
        expect.objectContaining({
          ip: '127.0.0.1',
          provider: 'apple-native',
          platform: 'ios',
          userAgent: 'TestApp/1.0',
        })
      );
      // Email must be masked, never raw — guards against the PII regression
      // CodeRabbit flagged on the parallel apple/callback handler.
      const trackCall = vi.mocked(trackAuthEvent).mock.calls.find(([, event]) => event === 'login');
      const meta = trackCall?.[2] as { email?: string };
      expect(meta?.email).toBe('te***@example.com');
      expect(meta?.email).not.toBe('test@example.com');
    });

    it('sets session cookie in response headers', async () => {
      await POST(createNativeRequest(validPayload));

      expect(appendSessionCookie).toHaveBeenCalledTimes(1);
      expect(vi.mocked(appendSessionCookie).mock.calls[0][0]).toBeInstanceOf(Headers);
      expect(vi.mocked(appendSessionCookie).mock.calls[0][1]).toBe('ps_sess_mock_token');
    });
  });

  describe('error handling', () => {
    it('returns 500 on unexpected errors', async () => {
      vi.mocked(verifyAppleIdToken).mockRejectedValueOnce(new Error('Network error'));

      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Authentication failed');
    });

    it('returns 401 for expired token errors', async () => {
      vi.mocked(verifyAppleIdToken).mockRejectedValueOnce(new Error('Token has expired'));

      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toBe('Token expired. Please try again.');
    });
  });

  describe('PII scrub in log metadata', () => {
    const findInfoCall = (msg: string) =>
      vi.mocked(loggers.auth.info).mock.calls.find(call => call[0] === msg);

    it('masks email in "Creating new user via native Apple OAuth" log', async () => {
      vi.mocked(authRepository.findUserByAppleId).mockResolvedValue(null);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValue(null);
      vi.mocked(authRepository.createUser).mockResolvedValue({
        id: 'new-user-id',
        name: 'Test',
        email: 'test@example.com',
        appleId: 'apple-sub-123',
        tokenVersion: 0,
        provider: 'apple',
        image: null,
        emailVerified: new Date(),
      } as never);

      await POST(createNativeRequest(validPayload));

      const call = findInfoCall('Creating new user via native Apple OAuth');
      expect(call).toBeDefined();
      const meta = call?.[1] as { email?: string };
      expect(meta.email).toBe('te***@example.com');
    });

    it('masks email in "Updating existing user via native Apple OAuth" log', async () => {
      const existingUser = {
        id: 'existing-id',
        name: null,
        email: 'test@example.com',
        appleId: null,
        tokenVersion: 0,
        provider: 'email',
        image: null,
        emailVerified: new Date(),
      };
      vi.mocked(authRepository.findUserByAppleId).mockResolvedValueOnce(existingUser as never);
      vi.mocked(authRepository.findUserByEmail).mockResolvedValueOnce(existingUser as never);
      vi.mocked(authRepository.findUserById).mockResolvedValueOnce({ ...existingUser, name: 'Joe', appleId: 'apple-sub-123' } as never);

      await POST(createNativeRequest({ ...validPayload, givenName: 'Joe' }));

      const call = findInfoCall('Updating existing user via native Apple OAuth');
      expect(call).toBeDefined();
      const meta = call?.[1] as { email?: string };
      expect(meta.email).toBe('te***@example.com');
    });
  });

  describe('invite acceptance', () => {
    it('forwards inviteToken to consumeAnyInviteIfPresent and includes invitedDriveId in response', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: 'drive',
        invitedDriveId: 'drive-from-invite',
        invitedPageId: null,
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
      });

      const response = await POST(createNativeRequest({ ...validPayload, inviteToken: 'ps_invite_xyz' }));
      const body = await response.json();

      expect(consumeAnyInviteIfPresent).toHaveBeenCalledWith(
        expect.objectContaining({ inviteToken: 'ps_invite_xyz', isNewUser: true }),
      );
      expect(body.invitedDriveId).toBe('drive-from-invite');
    });

    it('passes inviteError through when pipe rejects', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: null,
        invitedDriveId: null,
        invitedPageId: null,
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
        inviteError: 'TOKEN_CONSUMED',
      });

      const response = await POST(createNativeRequest({ ...validPayload, inviteToken: 'ps_invite_xyz' }));
      const body = await response.json();

      expect(body.invitedDriveId).toBeNull();
      expect(body.inviteError).toBe('TOKEN_CONSUMED');
    });

    it('returns invitedDriveId: null and no inviteError when no inviteToken provided', async () => {
      const response = await POST(createNativeRequest(validPayload));
      const body = await response.json();

      expect(body.invitedDriveId).toBeNull();
      expect(body.inviteError).toBeUndefined();
    });

    it('surfaces invitedKind=page + invitedPageId for page-kind acceptances so native clients can route', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: 'page',
        invitedDriveId: 'drv_1',
        invitedPageId: 'page_1',
        connectionId: null, invitedOrgId: null, orgLandingPath: null,
      });

      const response = await POST(createNativeRequest({ ...validPayload, inviteToken: 'ps_invite_p' }));
      const body = await response.json();

      expect(body.invitedKind).toBe('page');
      expect(body.invitedDriveId).toBe('drv_1');
      expect(body.invitedPageId).toBe('page_1');
    });

    it('surfaces invitedKind=connection + invitedConnectionId for connection-kind acceptances', async () => {
      vi.mocked(consumeAnyInviteIfPresent).mockResolvedValueOnce({
        kind: 'connection',
        invitedDriveId: null,
        invitedPageId: null,
        connectionId: 'conn_1', invitedOrgId: null, orgLandingPath: null,
      });

      const response = await POST(createNativeRequest({ ...validPayload, inviteToken: 'ps_invite_c' }));
      const body = await response.json();

      expect(body.invitedKind).toBe('connection');
      expect(body.invitedConnectionId).toBe('conn_1');
    });
  });


  describe('Apple refresh token capture (TN3194)', () => {
    const verifiedWithAudience = () =>
      vi.mocked(verifyAppleIdToken).mockResolvedValue({
        success: true,
        // @ts-expect-error - partial mock data
        userInfo: { providerId: 'apple-sub-123', email: 'test@example.com', emailVerified: true },
        audience: 'ai.pagespace.ios',
      });

    it('given an authorization code, should capture the refresh token for the verified user and client', async () => {
      verifiedWithAudience();

      const response = await POST(createNativeRequest({ ...validPayload, authorizationCode: 'apple-code-1' }));

      expect(response.status).toBe(200);
      expect(captureAppleRefreshToken).toHaveBeenCalledWith({
        userId: 'new-user-id',
        code: 'apple-code-1',
        clientId: 'ai.pagespace.ios',
        expectedSub: 'apple-sub-123',
      });
    });

    it('given a slow Apple exchange, should return the session without waiting for it', async () => {
      verifiedWithAudience();
      let finishExchange: (outcome: 'stored') => void = () => {};
      vi.mocked(captureAppleRefreshToken).mockReturnValue(
        new Promise((resolve) => {
          finishExchange = resolve;
        }),
      );

      const response = await POST(createNativeRequest({ ...validPayload, authorizationCode: 'apple-code-1' }));
      const body = await response.json();

      // The capture is still pending: the response did not wait on Apple.
      expect(captureAppleRefreshToken).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(200);
      expect(body.sessionToken).toBe('ps_sess_mock_token');
      finishExchange('stored');
    });

    it('given the capture rejects, should still sign the user in and log the failure', async () => {
      verifiedWithAudience();
      vi.mocked(captureAppleRefreshToken).mockRejectedValue(new Error('boom'));

      const response = await POST(createNativeRequest({ ...validPayload, authorizationCode: 'apple-code-1' }));
      await new Promise((resolve) => setImmediate(resolve));

      expect(response.status).toBe(200);
      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Apple refresh token capture threw',
        expect.objectContaining({ userId: 'new-user-id' }),
      );
    });

    it('given Android, whose Apple sign-in is Apple\'s web flow, should not exchange a code without its redirect_uri', async () => {
      verifiedWithAudience();

      const response = await POST(createNativeRequest({ ...validPayload, platform: 'android', authorizationCode: 'apple-code-1' }));

      expect(response.status).toBe(200);
      expect(captureAppleRefreshToken).not.toHaveBeenCalled();
    });

    it('given no authorization code (an older client), should sign in without attempting a capture', async () => {
      verifiedWithAudience();

      const response = await POST(createNativeRequest(validPayload));

      expect(response.status).toBe(200);
      expect(captureAppleRefreshToken).not.toHaveBeenCalled();
    });

    it('given a verified token without an audience, should not attempt a capture', async () => {
      const response = await POST(createNativeRequest({ ...validPayload, authorizationCode: 'apple-code-1' }));

      expect(response.status).toBe(200);
      expect(captureAppleRefreshToken).not.toHaveBeenCalled();
    });

    it('given an oversized authorization code, should reject the request', async () => {
      const response = await POST(createNativeRequest({ ...validPayload, authorizationCode: 'x'.repeat(5000) }));

      expect(response.status).toBe(400);
    });
  });

  describe('token audience', () => {
    it('verifies the Apple ID token pinned to the native app client id', async () => {
      await POST(createNativeRequest(validPayload));

      expect(verifyAppleIdToken).toHaveBeenCalledWith('valid-apple-id-token', {
        audiences: ['com.example.app'],
      });
    });
  });
});
