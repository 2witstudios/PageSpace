/**
 * Contract tests for POST /api/auth/passkey/register/account
 *
 * Read-only lookup of the account a desktop passkey handoff would add a passkey
 * to: display name + masked email, plus whether the browser is signed in as a
 * different user. It must NOT consume the handoff token.
 *
 * The session check runs through the REAL `checkPasskeyRegisterSession`; only
 * `sessionService.validateSessionWithReason` is mocked, and a real `session`
 * cookie is sent, so the different-account stop and the retryable-503-on-lookup-
 * failure are exercised end to end rather than against a stubbed result.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const findFirst = vi.fn();
vi.mock('@pagespace/db/db', () => ({
  db: { query: { users: { findFirst: (...a: unknown[]) => findFirst(...a) } } },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn(() => 'EQ') }));
vi.mock('@pagespace/db/schema/auth', () => ({ users: { id: 'users.id' } }));
vi.mock('@pagespace/lib/auth/user-repository', () => ({
  decryptUserRow: vi.fn(async (row: unknown) => row),
}));
vi.mock('@pagespace/lib/audit/mask-email', () => ({
  maskEmail: vi.fn((email: string) => `MASK(${email})`),
}));
vi.mock('@pagespace/lib/auth/passkey-register-handoff', () => ({
  peekPasskeyRegisterHandoff: vi.fn(),
  // Present so the test can assert the account route NEVER calls them — the
  // lookup must not consume the token or burn the one-time options marker.
  consumePasskeyRegisterHandoff: vi.fn(),
  markPasskeyRegisterOptionsIssued: vi.fn(),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { auth: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() } },
  logSecurityEvent: vi.fn(),
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({
  checkDistributedRateLimit: vi.fn(),
  DISTRIBUTED_RATE_LIMITS: { PASSKEY_OPTIONS: { maxAttempts: 30, windowMs: 1, progressiveDelay: false } },
}));

// Only the session-store lookup is stubbed. `checkPasskeyRegisterSession` (which
// reads the cookie and calls this) runs for real.
const validateSessionWithReason = vi.fn();
vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: {
    validateSessionWithReason: (...a: unknown[]) => validateSessionWithReason(...a),
  },
}));

// Keep the real barrel (so the real helper runs); only pin getClientIP.
vi.mock('@/lib/auth', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/auth')>();
  return { ...actual, getClientIP: vi.fn().mockReturnValue('127.0.0.1') };
});

import { POST } from '../route';
import {
  peekPasskeyRegisterHandoff,
  consumePasskeyRegisterHandoff,
  markPasskeyRegisterOptionsIssued,
} from '@pagespace/lib/auth/passkey-register-handoff';
import { checkDistributedRateLimit } from '@pagespace/lib/security/distributed-rate-limit';

const SESSION = 'ps_sess_cookievalue';

const req = (
  body: Record<string, unknown> = { handoffToken: 'tok' },
  opts: { cookie?: string } = {},
) =>
  new Request('http://localhost/api/auth/passkey/register/account', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
    },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: true } as never);
  vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue({ userId: 'user-1' } as never);
  findFirst.mockResolvedValue({ id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com', suspendedAt: null });
  // Default: no usable session (the common "browser isn't signed in" case).
  validateSessionWithReason.mockResolvedValue({ failureReason: 'not_found' });
});

describe('POST /api/auth/passkey/register/account', () => {
  it('returns the display name and masked email, and does not consume the token', async () => {
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      name: 'Ada Lovelace',
      maskedEmail: 'MASK(ada@example.com)',
      sessionMismatch: false,
    });
    // peek is non-destructive; the lookup must never consume the token nor burn
    // the one-time options marker.
    expect(peekPasskeyRegisterHandoff).toHaveBeenCalledWith('tok');
    expect(consumePasskeyRegisterHandoff).not.toHaveBeenCalled();
    expect(markPasskeyRegisterOptionsIssued).not.toHaveBeenCalled();
  });

  it('403s for a suspended account so it never reaches the confirm step', async () => {
    findFirst.mockResolvedValue({ id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com', suspendedAt: new Date() });
    const res = await POST(req());
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('USER_SUSPENDED');
  });

  it('401s when the handoff account no longer exists', async () => {
    findFirst.mockResolvedValue(undefined);
    const res = await POST(req());
    expect(res.status).toBe(401);
  });

  it('returns a retryable 503 when the session store lookup throws', async () => {
    validateSessionWithReason.mockRejectedValue(new Error('session store down'));
    const res = await POST(req({ handoffToken: 'tok' }, { cookie: `session=${SESSION}` }));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe('SESSION_CHECK_FAILED');
    expect(body.retryable).toBe(true);
    // A failed check must not be silently treated as a consumed/advanced handoff.
    expect(consumePasskeyRegisterHandoff).not.toHaveBeenCalled();
    expect(markPasskeyRegisterOptionsIssued).not.toHaveBeenCalled();
  });

  it('flags sessionMismatch when a VALID session is for a different user', async () => {
    validateSessionWithReason.mockResolvedValue({ claims: { userId: 'someone-else' } });
    const res = await POST(req({ handoffToken: 'tok' }, { cookie: `session=${SESSION}` }));
    expect(res.status).toBe(200);
    expect((await res.json()).sessionMismatch).toBe(true);
  });

  it('does not flag a mismatch when the session is for the same user', async () => {
    validateSessionWithReason.mockResolvedValue({ claims: { userId: 'user-1' } });
    const res = await POST(req({ handoffToken: 'tok' }, { cookie: `session=${SESSION}` }));
    expect(res.status).toBe(200);
    expect((await res.json()).sessionMismatch).toBe(false);
  });

  it('does not flag a mismatch for an expired/unknown session cookie (treated as signed out)', async () => {
    validateSessionWithReason.mockResolvedValue({ failureReason: 'expired' });
    const res = await POST(req({ handoffToken: 'tok' }, { cookie: `session=${SESSION}` }));
    expect(res.status).toBe(200);
    expect((await res.json()).sessionMismatch).toBe(false);
  });

  it('does not flag a mismatch and never looks up a session when no cookie is present', async () => {
    const res = await POST(req());
    expect((await res.json()).sessionMismatch).toBe(false);
    expect(validateSessionWithReason).not.toHaveBeenCalled();
  });

  it('401s on an invalid or expired handoff token', async () => {
    vi.mocked(peekPasskeyRegisterHandoff).mockResolvedValue(null as never);
    const res = await POST(req());
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe('HANDOFF_INVALID');
  });

  it('400s when no handoff token is supplied', async () => {
    const res = await POST(req({}));
    expect(res.status).toBe(400);
  });

  it('429s when rate limited', async () => {
    vi.mocked(checkDistributedRateLimit).mockResolvedValue({ allowed: false, retryAfter: 5 } as never);
    const res = await POST(req());
    expect(res.status).toBe(429);
  });
});
