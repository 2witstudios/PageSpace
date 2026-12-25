/**
 * Mobile Refresh Route Tests
 *
 * Comprehensive test coverage for /api/auth/mobile/refresh:
 * - Device token validation
 * - Session token renewal
 * - Device token rotation
 * - Rate limiting
 * - Error handling
 * - Device ID verification
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '../mobile/refresh/route';

// Mock dependencies
vi.mock('@/lib/repositories/auth-repository', () => ({
  authRepository: {
    findUserById: vi.fn(),
  },
}));

vi.mock('@pagespace/db/transactions/auth-transactions', () => ({
  atomicDeviceTokenRotation: vi.fn().mockResolvedValue({
    success: true,
    newToken: 'new-device-token',
    deviceTokenId: 'dfh0haxfpzowht3oi213dtk1',
  }),
}));

vi.mock('@pagespace/lib/auth/device-auth-utils', () => ({
  validateDeviceToken: vi.fn(),
  updateDeviceTokenActivity: vi.fn().mockResolvedValue(undefined),
  generateDeviceToken: vi.fn().mockReturnValue('new-device-token'),
}));
vi.mock('@pagespace/lib/auth/csrf-utils', () => ({
  generateCSRFToken: vi.fn().mockReturnValue('mock-csrf-token'),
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

vi.mock('@pagespace/lib/auth/token-utils', () => ({
  hashToken: vi.fn((token) => `hashed-${token}`),
  getTokenPrefix: vi.fn((token) => token.substring(0, 8)),
}));
vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: {
    createSessionForDevice: vi.fn().mockResolvedValue('ps_sess_refreshed-token'),
    validateSession: vi.fn().mockResolvedValue({
      sessionId: 'nfh0haxfpzowht3oi213ses2',
      userId: 'rfh0haxfpzowht3oi213ref1',
      userRole: 'user',
      tokenVersion: 0,
      type: 'user',
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
    }),
  },
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn().mockResolvedValue({
    allowed: true,
    attemptsRemaining: 9,
    retryAfter: undefined,
  }),
  resetDistributedRateLimit: vi.fn().mockResolvedValue(undefined),
  DISTRIBUTED_RATE_LIMITS: {
    LOGIN: { maxAttempts: 5, windowMs: 900000, progressiveDelay: true },
    SIGNUP: { maxAttempts: 3, windowMs: 3600000, progressiveDelay: false },
    REFRESH: { maxAttempts: 10, windowMs: 300000, progressiveDelay: false },
  },
}));

vi.mock('@/lib/auth', () => ({
  getClientIP: vi.fn().mockReturnValue('192.168.1.1'),
  appendSessionCookie: vi.fn(),
}));

import { authRepository } from '@/lib/repositories/auth-repository';
import { atomicDeviceTokenRotation } from '@pagespace/db/transactions/auth-transactions';
import { validateDeviceToken, updateDeviceTokenActivity } from '@pagespace/lib/auth/device-auth-utils';
import {
  checkDistributedRateLimit,
  resetDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { getClientIP } from '@/lib/auth';

describe('/api/auth/mobile/refresh', () => {
  const mockUser = {
    id: 'rfh0haxfpzowht3oi213ref1',
    tokenVersion: 0,
    role: 'user' as const,
  };

  const mockDeviceRecord = {
    id: 'dfh0haxfpzowht3oi213dtk1',
    userId: 'rfh0haxfpzowht3oi213ref1',
    deviceId: 'ios-device-123',
    platform: 'ios',
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days from now
  };

  const validRefreshPayload = {
    deviceToken: 'dt_valid-device-token',
    deviceId: 'ios-device-123',
    platform: 'ios' as const,
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Reset all mocks to their default implementations
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({
      allowed: true,
      attemptsRemaining: 9,
      retryAfter: undefined,
    });
    vi.mocked(resetDistributedRateLimit).mockResolvedValue(undefined);
    vi.mocked(validateDeviceToken).mockResolvedValue(mockDeviceRecord as never);
    vi.mocked(authRepository.findUserById).mockResolvedValue(mockUser as never);
    vi.mocked(updateDeviceTokenActivity).mockResolvedValue(undefined);
    vi.mocked(sessionService.createSessionForDevice).mockResolvedValue('ps_sess_refreshed-token');
    vi.mocked(sessionService.validateSession).mockResolvedValue({
      sessionId: 'nfh0haxfpzowht3oi213ses2',
      userId: 'rfh0haxfpzowht3oi213ref1',
      userRole: 'user',
      tokenVersion: 0,
      type: 'user',
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
    } as never);
    vi.mocked(atomicDeviceTokenRotation).mockResolvedValue({
      success: true,
      newToken: 'new-device-token',
      deviceTokenId: 'dfh0haxfpzowht3oi213dtk1',
    });
    vi.mocked(getClientIP).mockReturnValue('192.168.1.1');
  });

  it.each([false, true])('SEC-3 (partial) mobile refresh preserves original evidence with rotation=%s', async (rotate) => {
    const authenticatedAtMs = Date.now() - 3600000;
    vi.mocked(validateDeviceToken).mockResolvedValue({ ...mockDeviceRecord,
      expiresAt: new Date(Date.now() + (rotate ? 1 : 30) * 86400000),
      authenticatedAt: new Date(authenticatedAtMs), authenticationAssurance: 'single_factor',
    } as never);
    const response = await POST(new Request('http://localhost/api/auth/mobile/refresh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validRefreshPayload),
    }));
    expect(response.status).toBe(200);
    expect(sessionService.createSessionForDevice).toHaveBeenCalledWith(expect.objectContaining({
      authentication: { authenticatedAtMs, assurance: 'single_factor' },
    }), 'dfh0haxfpzowht3oi213dtk1');
  });

  describe('successful mobile refresh', () => {
    it('returns 200 with new tokens', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.sessionToken).toBe('ps_sess_refreshed-token');
      expect(body.csrfToken).toBe('mock-csrf-token');
      expect(body.deviceToken).toBe(validRefreshPayload.deviceToken);
    });

    it('updates device token activity', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      await POST(request);

      expect(updateDeviceTokenActivity).toHaveBeenCalledWith(
        mockDeviceRecord.id,
        '192.168.1.1'
      );
    });

    it('resets rate limit on successful refresh', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '192.168.1.1',
        },
        body: JSON.stringify(validRefreshPayload),
      });

      await POST(request);

      expect(resetDistributedRateLimit).toHaveBeenCalledWith(
        'refresh:device:ip:192.168.1.1'
      );
    });

    it('includes X-RateLimit headers on success', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);

      expect(response.headers.get('X-RateLimit-Limit')).toBe('10');
      expect(response.headers.get('X-RateLimit-Remaining')).toBe('10');
    });
  });

  describe('device token rotation', () => {
    it('rotates device token when within 7 days of expiration', async () => {
      const expiringDeviceRecord = {
        ...mockDeviceRecord,
        expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000), // 5 days from now
      };
      vi.mocked(validateDeviceToken).mockResolvedValue(expiringDeviceRecord as never);

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      const { hashToken, getTokenPrefix } = await import('@pagespace/lib/auth/token-utils');
      const { generateDeviceToken } = await import('@pagespace/lib/auth/device-auth-utils');
      expect(atomicDeviceTokenRotation).toHaveBeenCalledWith(
        validRefreshPayload.deviceToken,
        {
          userAgent: undefined,
          ipAddress: '192.168.1.1',
        },
        hashToken,
        getTokenPrefix,
        generateDeviceToken,
      );
      expect(body.deviceToken).toBe('new-device-token');
    });

    it('does not rotate device token when not near expiration', async () => {
      const freshDeviceRecord = {
        ...mockDeviceRecord,
        expiresAt: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000), // 60 days from now
      };
      vi.mocked(validateDeviceToken).mockResolvedValue(freshDeviceRecord as never);

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      await POST(request);

      expect(atomicDeviceTokenRotation).not.toHaveBeenCalled();
    });

    it('returns 401 when rotation fails', async () => {
      const expiringDeviceRecord = {
        ...mockDeviceRecord,
        expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000), // 3 days from now
      };
      vi.mocked(validateDeviceToken).mockResolvedValue(expiringDeviceRecord as never);
      vi.mocked(atomicDeviceTokenRotation).mockResolvedValue({
        success: false,
        error: 'Token already rotated',
      } as never);

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toContain('Token already rotated');
    });

    it('handles grace period retry correctly', async () => {
      const expiringDeviceRecord = {
        ...mockDeviceRecord,
        expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000), // 2 days from now
      };
      vi.mocked(validateDeviceToken).mockResolvedValue(expiringDeviceRecord as never);
      vi.mocked(atomicDeviceTokenRotation).mockResolvedValue({
        success: true,
        gracePeriodRetry: true,
        deviceTokenId: 'replacement-token-id',
      } as never);

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      // Should return original token during grace period
      expect(body.deviceToken).toBe(validRefreshPayload.deviceToken);
    });
  });

  describe('device token validation', () => {
    it('returns 401 for invalid device token', async () => {
      vi.mocked(validateDeviceToken).mockResolvedValue(null);

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toBe('Invalid or expired device token.');
    });

    it('returns 401 for device ID mismatch', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...validRefreshPayload,
          deviceId: 'different-device-456',
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toBe('Device token does not match this device.');
    });

    it('returns 401 when user not found', async () => {
      vi.mocked(authRepository.findUserById).mockResolvedValue(null as never);

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toBe('Invalid or expired device token.');
    });
  });

  describe('input validation', () => {
    it('returns 400 for missing deviceToken', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'device-123',
          platform: 'ios',
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.errors.deviceToken).toEqual(['Invalid input: expected string, received undefined']);
    });

    it('returns 400 for missing deviceId', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceToken: 'dt_some-token',
          platform: 'ios',
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.errors.deviceId).toEqual(['Invalid input: expected string, received undefined']);
    });

    it('returns 400 for invalid platform', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...validRefreshPayload,
          platform: 'windows',
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.errors.platform).toEqual(['Invalid option: expected one of "ios"|"android"|"desktop"']);
    });

    it('accepts empty deviceToken string with validation error', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceToken: '',
          deviceId: 'device-123',
          platform: 'ios',
        }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.errors.deviceToken).toEqual(['Device token is required']);
    });
  });

  describe('rate limiting', () => {
    it('returns 429 when rate limit exceeded', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        retryAfter: 300,
        attemptsRemaining: 0,
      });

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(429);
      expect(body.error).toContain('Too many refresh attempts');
      expect(response.headers.get('Retry-After')).toBe('300');
    });

    it('includes X-RateLimit headers on 429 response', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        retryAfter: 300,
        attemptsRemaining: 0,
      });

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);

      expect(response.headers.get('X-RateLimit-Limit')).toBe('10');
      expect(response.headers.get('X-RateLimit-Remaining')).toBe('0');
    });

    it('uses refresh:device:ip rate limit key', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      await POST(request);

      // IP is resolved by getClientIP mock (returns '192.168.1.1')
      expect(checkDistributedRateLimit).toHaveBeenCalledWith(
        'refresh:device:ip:192.168.1.1',
        DISTRIBUTED_RATE_LIMITS.REFRESH
      );
    });
  });

  describe('session creation', () => {
    it('creates 90-day session for mobile refresh', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      await POST(request);

      expect(sessionService.createSessionForDevice).toHaveBeenCalledWith({
        authentication: null,
        userId: mockUser.id,
        type: 'user',
        scopes: ['*'],
        expiresInMs: 90 * 24 * 60 * 60 * 1000,
        deviceId: 'ios-device-123',
        createdByService: 'mobile-refresh',
        createdByIp: '192.168.1.1',
      }, mockDeviceRecord.id);
    });

    it('returns 401 when the device is signed out before the session is made', async () => {
      vi.mocked(sessionService.createSessionForDevice).mockResolvedValue(null);
      const response = await POST(new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      }));

      expect(response.status).toBe(401);
      expect(await response.json()).not.toHaveProperty('sessionToken');
    });

    it('returns 401 when the new session has already ended', async () => {
      vi.mocked(sessionService.validateSession).mockResolvedValue(null);

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toBe('Invalid or expired device token.');
    });
  });

  describe('error handling', () => {
    it('returns 500 on unexpected error', async () => {
      vi.mocked(validateDeviceToken).mockRejectedValueOnce(new Error('Database error'));

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('An unexpected error occurred.');
    });

    it('logs device ID mismatch warning', async () => {
      const { loggers } = await import('@pagespace/lib/logging/logger-config');

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...validRefreshPayload,
          deviceId: 'mismatched-device',
        }),
      });

      await POST(request);

      expect(loggers.auth.warn).toHaveBeenCalledWith(
        'Device token mismatch detected',
        {
          tokenDeviceId: mockDeviceRecord.deviceId,
          providedDeviceId: 'mismatched-device',
          userId: mockDeviceRecord.userId,
        }
      );
    });

    it('handles rate limit reset failure gracefully', async () => {
      vi.mocked(resetDistributedRateLimit).mockRejectedValueOnce(
        new Error('Redis error')
      );

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      const response = await POST(request);

      // Should still succeed even if rate limit reset fails
      expect(response.status).toBe(200);
    });
  });

  describe('platform support', () => {
    it('supports iOS platform', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validRefreshPayload, platform: 'ios' }),
      });

      const response = await POST(request);
      expect(response.status).toBe(200);
    });

    it('supports Android platform', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validRefreshPayload, platform: 'android' }),
      });

      const response = await POST(request);
      expect(response.status).toBe(200);
    });

    it('supports desktop platform', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validRefreshPayload, platform: 'desktop' }),
      });

      const response = await POST(request);
      expect(response.status).toBe(200);
    });

    it('defaults platform to ios', async () => {
      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceToken: validRefreshPayload.deviceToken,
          deviceId: validRefreshPayload.deviceId,
        }),
      });

      const response = await POST(request);
      expect(response.status).toBe(200);
    });
  });

  describe('IP address handling', () => {
    it('normalizes unknown IP to undefined for activity tracking', async () => {
      const { getClientIP } = await import('@/lib/auth');
      vi.mocked(getClientIP).mockReturnValue('unknown');

      const request = new Request('http://localhost/api/auth/mobile/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validRefreshPayload),
      });

      await POST(request);

      expect(updateDeviceTokenActivity).toHaveBeenCalledWith(
        mockDeviceRecord.id,
        undefined
      );
    });
  });
});
