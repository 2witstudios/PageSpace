/**
 * Contract tests for POST /api/auth/passkey/register/options
 *
 * Tests the Request -> Response contract for generating WebAuthn registration options.
 * Requires session authentication and CSRF token.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock dependencies before imports
vi.mock('@pagespace/lib/auth/passkey-service', () => ({
  generateRegistrationOptions: vi.fn(),
}));
vi.mock('@pagespace/lib/auth/csrf-utils', () => ({
  validateCSRFToken: vi.fn(),
}));
vi.mock('@pagespace/lib/auth/passkey-register-handoff', () => ({
  peekPasskeyRegisterHandoff: vi.fn(),
  markPasskeyRegisterOptionsIssued: vi.fn(),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    auth: {
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    },
  },
  logSecurityEvent: vi.fn(),
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  auditRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn(),
  DISTRIBUTED_RATE_LIMITS: {
    PASSKEY_REGISTER: { maxAttempts: 5, windowMs: 300000, progressiveDelay: false },
  },
}));

// Let the REAL '@/lib/auth' barrel load (so the real handoff-branch helper
// `checkPasskeyRegisterSession` runs), but keep the session-auth entry points
// the non-handoff path uses as controllable stubs. Mock the db client so the
// barrel doesn't open a real pool at import.
vi.mock('@pagespace/db/db', () => ({ db: { query: { users: { findFirst: vi.fn() } } } }));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn(() => 'EQ'), and: vi.fn(() => 'AND'), isNull: vi.fn(() => 'ISNULL') }));
vi.mock('@pagespace/db/schema/auth', () => ({ users: { id: 'users.id' }, mcpTokens: { id: 'mcpTokens.id' } }));

// Only the session-store lookup is stubbed; `checkPasskeyRegisterSession` reads
// the cookie and calls this for real.
const validateSessionWithReason = vi.fn();
vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: {
    validateSessionWithReason: (...a: unknown[]) => validateSessionWithReason(...a),
  },
}));

vi.mock('@/lib/auth', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/auth')>();
  return {
    ...actual,
    authenticateSessionRequest: vi.fn(),
    isAuthError: vi.fn(),
    isSessionAuthResult: vi.fn(),
    getClientIP: vi.fn().mockReturnValue('127.0.0.1'),
    getBearerToken: vi.fn((req: Request) => {
      const header = req.headers.get('authorization');
      return header && header.startsWith('Bearer ') ? header.slice(7) : null;
    }),
  };
});

import { POST } from '../route';
import { generateRegistrationOptions } from '@pagespace/lib/auth/passkey-service';
import { validateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { peekPasskeyRegisterHandoff, markPasskeyRegisterOptionsIssued } from '@pagespace/lib/auth/passkey-register-handoff';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';
import { authenticateSessionRequest, isAuthError, isSessionAuthResult, getClientIP } from '@/lib/auth';
import { NextResponse } from 'next/server';

const SESSION = 'ps_sess_cookievalue';
const withCookie = (body: Record<string, unknown>) =>
  new Request('http://localhost/api/auth/passkey/register/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `session=${SESSION}` },
    body: JSON.stringify(body),
  });

const createRequest = (
  headers: Record<string, string> = {},
  body: Record<string, unknown> = {},
) =>
  new Request('http://localhost/api/auth/passkey/register/options', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-csrf-token': 'valid-csrf-token',
      ...headers,
    },
    body: JSON.stringify(body),
  });

describe('POST /api/auth/passkey/register/options', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(getClientIP).mockReturnValue('127.0.0.1');
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(isSessionAuthResult).mockReturnValue(true);
    vi.mocked(authenticateSessionRequest).mockResolvedValue({
      userId: 'user-1',
      role: 'user',
      tokenVersion: 0,
      adminRoleVersion: 0,
      tokenType: 'session',
      sessionId: 'session-1',
    });
    vi.mocked(validateCSRFToken).mockReturnValue(true);
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({
      allowed: true,
      attemptsRemaining: 4,
    });
    vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue(null);
    vi.mocked(markPasskeyRegisterOptionsIssued).mockResolvedValue(true);
    // Default for the real handoff-branch session check: no usable session.
    validateSessionWithReason.mockResolvedValue({ failureReason: 'not_found' });
  });

  describe('successful options generation', () => {
    it('returns 200 with registration options', async () => {
      const mockOptions = { challenge: 'xyz', rp: { name: 'PageSpace' } };
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: mockOptions },
      });

      const response = await POST(createRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.options).toEqual(mockOptions);
      expect(response.headers.get('Cache-Control')).toBe('no-store, no-cache, must-revalidate');
    });

    it('calls generateRegistrationOptions with userId', async () => {
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      await POST(createRequest());

      expect(generateRegistrationOptions).toHaveBeenCalledWith({ userId: 'user-1' });
    });

    it('logs options generation', async () => {
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      await POST(createRequest());

      expect(loggers.auth.info).toHaveBeenCalledWith('Passkey registration options generated', expect.objectContaining({
        userId: 'user-1',
      }));
    });
  });

  describe('authentication errors', () => {
    it('returns auth error when not authenticated', async () => {
      const authErrorResponse = NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      vi.mocked(isAuthError).mockReturnValue(true);
      vi.mocked(authenticateSessionRequest).mockResolvedValue({ error: authErrorResponse });

      const response = await POST(createRequest());
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toBe('Authentication required');
    });
  });

  describe('CSRF validation', () => {
    it('returns 403 when CSRF token is invalid', async () => {
      vi.mocked(validateCSRFToken).mockReturnValue(false);

      const response = await POST(createRequest({ 'x-csrf-token': 'bad' }));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe('Invalid CSRF token');
      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'security.suspicious.activity',
          details: expect.objectContaining({ reason: 'passkey_csrf_invalid', flow: 'register_options' }),
          riskScore: 0.6,
        })
      );
    });

    it('returns 403 when CSRF token is missing', async () => {
      vi.mocked(validateCSRFToken).mockReturnValue(false);

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe('Invalid CSRF token');
    });

    it('does NOT skip CSRF when Authorization uses a non-Bearer scheme (e.g. Basic)', async () => {
      vi.mocked(validateCSRFToken).mockReturnValue(false);

      const response = await POST(createRequest({
        Authorization: 'Basic dXNlcjpwYXNz',
        'x-csrf-token': 'bad',
      }));
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.error).toBe('Invalid CSRF token');
    });

    it('skips CSRF validation for Bearer token auth', async () => {
      vi.mocked(isSessionAuthResult).mockReturnValue(true);
      vi.mocked(validateCSRFToken).mockReturnValue(false);
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      const response = await POST(createRequest({ 'Authorization': 'Bearer ps_sess_token' }));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(typeof body.options).toBe('object');
    });

    it('skips CSRF validation when auth result has no session (e.g. MCP token)', async () => {
      vi.mocked(isSessionAuthResult).mockReturnValue(false);
      vi.mocked(authenticateSessionRequest).mockResolvedValue({
        userId: 'user-1',
        role: 'user',
        tokenVersion: 0,
        adminRoleVersion: 0,
        tokenType: 'mcp',
        scopes: ['*'],
        tokenId: 'token-1',
        allowedDriveIds: [],
        isScoped: false,
      } as never);
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(typeof body.options).toBe('object');
      expect(validateCSRFToken).not.toHaveBeenCalled();
    });
  });

  describe('rate limiting', () => {
    it('returns 429 when rate limited', async () => {
      vi.mocked(checkDistributedRateLimit).mockResolvedValue({
        allowed: false,
        attemptsRemaining: 0,
        retryAfter: 300,
      });

      const response = await POST(createRequest());
      const body = await response.json();

      expect(response.status).toBe(429);
      expect(body.error).toBe('Too many requests');
      expect(body.retryAfter).toBe(300);
      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'security.rate.limited',
          userId: 'user-1',
          details: expect.objectContaining({ reason: 'passkey_rate_limit_register' }),
          riskScore: 0.5,
        })
      );
    });

    it('session-authed path calls checkDistributedRateLimit exactly once with passkey_register:<userId>', async () => {
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      await POST(createRequest());

      expect(checkDistributedRateLimit).toHaveBeenCalledTimes(1);
      expect(checkDistributedRateLimit).toHaveBeenCalledWith(
        'passkey_register:user-1',
        expect.any(Object)
      );
    });
  });

  describe('service errors', () => {
    const errorCases = [
      { code: 'USER_NOT_FOUND', status: 404, message: 'User not found' },
      { code: 'USER_SUSPENDED', status: 403, message: 'Account suspended' },
      { code: 'MAX_PASSKEYS_REACHED', status: 400, message: 'Maximum passkeys limit reached' },
      { code: 'VALIDATION_FAILED', status: 400, message: 'Validation failed' },
    ];

    errorCases.forEach(({ code, status, message }) => {
      it(`returns ${status} for ${code}`, async () => {
        vi.mocked(generateRegistrationOptions).mockResolvedValue({
          ok: false,
          // @ts-expect-error - partial mock data
          error: { code, message: 'Error' },
        });

        const response = await POST(createRequest());
        const body = await response.json();

        expect(response.status).toBe(status);
        expect(body.error).toBe(message);
        expect(body.code).toBe(code);
      });
    });

    it('returns 500 for unknown error code', async () => {
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: false,
        // @ts-expect-error - partial mock data
        error: { code: 'UNKNOWN_ERROR', message: 'Something' },
      });

      const response = await POST(createRequest());
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Internal server error');
      expect(body.code).toBe('UNKNOWN_ERROR');
    });

    it('logs service failures', async () => {
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: false,
        // @ts-expect-error - partial mock data
        error: { code: 'DB_ERROR', message: 'Database error' },
      });

      await POST(createRequest());

      expect(loggers.auth.warn).toHaveBeenCalledWith('Passkey registration options failed', expect.objectContaining({
        error: 'DB_ERROR',
      }));
    });
  });

  describe('desktop handoff-token branch', () => {
    // The browser the desktop app opened for a handoff usually has no session;
    // the handoff branch now checks for one only to stop a DIFFERENT signed-in
    // user, so the realistic default here is "no valid session".
    beforeEach(() => {
      vi.mocked(isSessionAuthResult).mockReturnValue(false);
    });

    it('accepts a valid handoff token without requiring session auth or CSRF', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: { challenge: 'h-chal' } },
      });

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoffToken: 'good-token' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.options).toEqual({ challenge: 'h-chal' });
      expect(peekPasskeyRegisterHandoff).toHaveBeenCalledWith('good-token');
      // The branch no longer REQUIRES session auth, but it does look for a
      // signed-in different user — so with no session it proceeds, and CSRF is
      // still never demanded.
      expect(validateCSRFToken).not.toHaveBeenCalled();
      expect(generateRegistrationOptions).toHaveBeenCalledWith({ userId: 'user-handoff' });
    });

    it('refuses a browser whose VALID session is a different user, before the options marker is set', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      // A real session cookie, resolving (through the real helper) to a VALID
      // session for someone other than the handoff's account.
      validateSessionWithReason.mockResolvedValue({ claims: { userId: 'someone-else' } });

      const response = await POST(withCookie({ handoffToken: 'good-token' }));
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe('SESSION_MISMATCH');
      // The refusal must leave the one-time options call unspent, so a correct
      // retry still works.
      expect(markPasskeyRegisterOptionsIssued).not.toHaveBeenCalled();
      expect(generateRegistrationOptions).not.toHaveBeenCalled();
    });

    it('proceeds when the VALID session is the same user as the handoff', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      validateSessionWithReason.mockResolvedValue({ claims: { userId: 'user-handoff' } });
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: { challenge: 'same-user' } },
      });

      const response = await POST(withCookie({ handoffToken: 'good-token' }));
      expect(response.status).toBe(200);
      expect(markPasskeyRegisterOptionsIssued).toHaveBeenCalledWith('good-token');
    });

    it('proceeds for an expired/unknown session cookie (treated as signed out)', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      validateSessionWithReason.mockResolvedValue({ failureReason: 'expired' });
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: { challenge: 'expired-ok' } },
      });

      const response = await POST(withCookie({ handoffToken: 'good-token' }));
      expect(response.status).toBe(200);
      expect(markPasskeyRegisterOptionsIssued).toHaveBeenCalledWith('good-token');
    });

    it('returns a retryable 503 when the session store lookup throws, before the options marker is set', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      validateSessionWithReason.mockRejectedValue(new Error('session store down'));

      const response = await POST(withCookie({ handoffToken: 'good-token' }));
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body.code).toBe('SESSION_CHECK_FAILED');
      expect(body.retryable).toBe(true);
      expect(markPasskeyRegisterOptionsIssued).not.toHaveBeenCalled();
      expect(generateRegistrationOptions).not.toHaveBeenCalled();
    });

    it('returns 401 with HANDOFF_INVALID and audits when handoff token is invalid/expired', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue(null);

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoffToken: 'expired-token' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.code).toBe('HANDOFF_INVALID');
      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'security.suspicious.activity',
          details: expect.objectContaining({
            reason: 'passkey_handoff_invalid',
            flow: 'register_options',
          }),
        })
      );
      expect(generateRegistrationOptions).not.toHaveBeenCalled();
    });

    it('does NOT call checkDistributedRateLimit on the handoff path (mint + TTL + one-time-use is the rate bound)', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoffToken: 'good-token' }),
      });

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(checkDistributedRateLimit).not.toHaveBeenCalled();
    });

    it('does NOT call checkDistributedRateLimit when handoff token is invalid', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue(null);

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoffToken: 'expired-token' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.code).toBe('HANDOFF_INVALID');
      expect(checkDistributedRateLimit).not.toHaveBeenCalled();
    });

    it('treats a JSON "null" body as empty and falls through to the session path (not 500)', async () => {
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-csrf-token': 'valid-csrf-token',
        },
        body: 'null',
      });

      const response = await POST(request);
      expect(response.status).toBe(200);
      // Handoff never engaged; session auth path ran instead.
      expect(peekPasskeyRegisterHandoff).not.toHaveBeenCalled();
      expect(authenticateSessionRequest).toHaveBeenCalled();
    });

    it('returns 400 (not 500, not session fallthrough) when body is malformed JSON', async () => {
      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-csrf-token': 'valid-csrf-token',
        },
        body: 'not-json{',
      });

      const response = await POST(request);
      const body = await response.json();
      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid request body');
      // Parse error surfaced before auth, so session auth never ran and no
      // handoff token was consulted — matches register/route.ts behavior.
      expect(authenticateSessionRequest).not.toHaveBeenCalled();
      expect(peekPasskeyRegisterHandoff).not.toHaveBeenCalled();
    });

    it('uses peek (not consume) so the verify step still finds the token', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-1',
        createdAt: Date.now(),
      });
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoffToken: 'good-token' }),
      });

      await POST(request);

      expect(peekPasskeyRegisterHandoff).toHaveBeenCalledTimes(1);
    });

    it('marks the handoff token as options-issued on the happy path', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoffToken: 'good-token' }),
      });

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(markPasskeyRegisterOptionsIssued).toHaveBeenCalledWith('good-token');
    });

    it('returns 401 OPTIONS_ALREADY_ISSUED when marker indicates replay', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      vi.mocked(markPasskeyRegisterOptionsIssued).mockResolvedValue(false);

      const request = new Request('http://localhost/api/auth/passkey/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoffToken: 'replayed-token' }),
      });

      const response = await POST(request);
      const body = await response.json();

      expect(response.status).toBe(401);
      expect(body.code).toBe('OPTIONS_ALREADY_ISSUED');
      expect(generateRegistrationOptions).not.toHaveBeenCalled();
      expect(auditRequest).toHaveBeenCalledWith(
        expect.any(Request),
        expect.objectContaining({
          eventType: 'security.suspicious.activity',
          userId: 'user-handoff',
          details: expect.objectContaining({
            reason: 'passkey_handoff_options_replayed',
            flow: 'register_options',
          }),
        })
      );
    });

    it('two calls with the same handoff token: first 200, second 401 OPTIONS_ALREADY_ISSUED', async () => {
      vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({
        userId: 'user-handoff',
        createdAt: Date.now(),
      });
      vi.mocked(markPasskeyRegisterOptionsIssued)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: { challenge: 'c1' } },
      });

      const makeReq = () =>
        new Request('http://localhost/api/auth/passkey/register/options', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ handoffToken: 'replay-target' }),
        });

      const first = await POST(makeReq());
      const second = await POST(makeReq());

      expect(first.status).toBe(200);
      expect(second.status).toBe(401);
      const body = await second.json();
      expect(body.code).toBe('OPTIONS_ALREADY_ISSUED');
      expect(generateRegistrationOptions).toHaveBeenCalledTimes(1);
    });

    it('session-authed path does NOT call markPasskeyRegisterOptionsIssued', async () => {
      vi.mocked(generateRegistrationOptions).mockResolvedValue({
        ok: true,
        // @ts-expect-error - partial mock data
        data: { options: {} },
      });

      await POST(createRequest());

      expect(markPasskeyRegisterOptionsIssued).not.toHaveBeenCalled();
    });
  });

  describe('unexpected errors', () => {
    it('returns 500 on unexpected throw', async () => {
      vi.mocked(authenticateSessionRequest).mockRejectedValueOnce(new Error('Unexpected'));

      const response = await POST(createRequest());
      const body = await response.json();

      expect(response.status).toBe(500);
      expect(body.error).toBe('Internal server error');
      expect(loggers.auth.error).toHaveBeenCalledWith('Passkey registration options error', new Error('Unexpected'));
    });
  });
});
