import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { middleware } from '@/middleware';
import { NextRequest } from 'next/server';

const validateSessionWithReason = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/auth/session-service', () => ({
  sessionService: { validateSessionWithReason },
}));

// The Vitest NextResponse stub has rewrite and redirect but no middleware passthrough.
vi.mock('next/server', async (importOriginal) => {
  const original = await importOriginal<typeof import('next/server')>();
  return {
    ...original,
    NextResponse: class extends original.NextResponse {
      static next() {
        return new this(null, { headers: { 'x-middleware-next': '1' } });
      }
    },
  };
});
vi.mock('@/middleware/monitoring', () => ({
  monitoringMiddleware: (_request: NextRequest, handle: () => Promise<Response>) => handle(),
}));

const origin = 'https://pagespace.ai';
const endpoint = `${origin}/api/auth/mobile/navigation-session`;
const token = 'ps_sess_saved';
const authorization = { Authorization: `Bearer ${token}` };

describe('iOS navigation session', () => {
  beforeEach(() => {
    validateSessionWithReason.mockReset();
    validateSessionWithReason.mockResolvedValue({
      claims: {
        userId: 'user-1',
        userRole: 'user',
        tokenVersion: 1,
        adminRoleVersion: 0,
        sessionId: 'session-1',
      },
    });
  });

  it('restores the cookie for the exact validated bearer and passes the original deep link through middleware', async () => {
    const deepLink = `${origin}/dashboard/drv_1/pg_1?tab=chat`;
    const before = await middleware(new NextRequest(deepLink));
    expect(before.headers.get('x-middleware-rewrite')).toBe(`${origin}/auth/signin`);

    const request = new NextRequest(endpoint, { method: 'POST', headers: authorization });
    expect((await middleware(request)).headers.get('x-middleware-next')).toBe('1');
    const response = await POST(request);

    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(validateSessionWithReason).toHaveBeenCalledWith(token, { expectedType: 'user' });
    const sessionCookie = response.headers.getSetCookie().find((cookie) => cookie.startsWith('session='));
    expect(sessionCookie).toContain(`session=${token}; Max-Age=604800; Path=/; HttpOnly`);
    const cookie = sessionCookie?.split(';')[0] ?? '';
    const after = await middleware(new NextRequest(deepLink, { headers: { Cookie: cookie } }));
    expect(after.headers.get('x-middleware-rewrite')).toBeNull();
    expect(after.headers.get('x-middleware-next')).toBe('1');
  });

  it.each([
    undefined,
    'Bearer mcp_scoped',
    'Bearer ps_at_oauth',
    'Bearer device-token',
  ])('refuses %s even when a session cookie is present', async (bearer) => {
    const headers = new Headers({ Cookie: `session=${token}` });
    if (bearer) headers.set('Authorization', bearer);
    const response = await POST(new Request(endpoint, { method: 'POST', headers }));

    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(validateSessionWithReason).not.toHaveBeenCalled();
  });

  it.each(['expired', 'revoked', 'wrong_type', 'user_suspended', 'token_version_mismatch'])(
    'does not install the cookie when session validation reports %s',
    async (failureReason) => {
      validateSessionWithReason.mockResolvedValue({ failureReason });
      const headers = { ...authorization, Cookie: 'session=ps_sess_other' };
      const response = await POST(new Request(endpoint, { method: 'POST', headers }));

      expect(response.status).toBe(401);
      expect(response.headers.get('set-cookie')).toBeNull();
    },
  );

  it('refuses a cross-origin request with an otherwise valid bearer', async () => {
    vi.stubEnv('WEB_APP_URL', origin);
    vi.stubEnv('ADDITIONAL_ALLOWED_ORIGINS', '');
    try {
      const headers = { ...authorization, Origin: 'https://other.example' };
      const response = await POST(new Request(endpoint, { method: 'POST', headers }));

      expect(response.status).toBe(403);
      expect(response.headers.get('set-cookie')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
