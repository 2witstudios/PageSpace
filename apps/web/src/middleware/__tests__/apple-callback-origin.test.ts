import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Mock the runtime infra so middleware() can run without a real DB/session, but
// deliberately use the REAL '@/lib/auth/origin-validation' module: this suite
// exercises the Origin gate (and its Sign in with Apple carve-out) through the
// middleware itself, so mocking origin validation would defeat the test.
vi.mock('@/lib/logging/edge-logger', () => ({
  logSecurityEvent: vi.fn(),
  createEdgeLogger: vi.fn(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })),
}));
vi.mock('@/middleware/monitoring', () => ({
  monitoringMiddleware: vi.fn((_req, handler: () => unknown) => handler()),
}));
const createSecureResponse = vi.fn(() => ({ response: { status: 200, headers: new Headers() } }));
const createSecureErrorResponse = vi.fn(
  (body: unknown, status: number) => new Response(JSON.stringify(body), { status }),
);
vi.mock('@/middleware/security-headers', () => ({
  createSecureResponse,
  createSecureErrorResponse,
  APP_ROUTER_ROUTE_PATH: '/api/app-hosting/router',
  isHandoffBridgeRoute: vi.fn(() => false),
  routeOwnsItsOwnCsp: vi.fn(() => false),
  isPublicPageRoute: vi.fn(() => false),
  isPublishedSiteHost: vi.fn(() => false),
  isSecureRequest: vi.fn(() => true),
  shouldDisableCOEP: vi.fn(() => false),
}));
vi.mock('@/lib/auth/cookie-config', () => ({ getSessionFromCookies: vi.fn(() => null) }));

const { middleware } = await import('../../middleware');

const APPLE_ORIGIN = 'https://appleid.apple.com';
const APPLE_CALLBACK = 'https://pagespace.ai/api/auth/apple/callback';

function originInvalidCalls() {
  return createSecureErrorResponse.mock.calls.filter(
    ([body]) => (body as { code?: string } | undefined)?.code === 'ORIGIN_INVALID',
  );
}

describe('middleware — Sign in with Apple form_post Origin carve-out', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      WEB_APP_URL: 'https://pagespace.ai',
      ORIGIN_VALIDATION_MODE: 'block',
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('lets the Apple-origin POST reach the Apple callback (not blocked as ORIGIN_INVALID)', async () => {
    const req = new NextRequest(APPLE_CALLBACK, {
      method: 'POST',
      headers: { origin: APPLE_ORIGIN },
    });

    const response = await middleware(req);

    expect(originInvalidCalls()).toHaveLength(0);
    expect(response.status).not.toBe(403);
  });

  it('refuses another origin on the same callback path with 403 ORIGIN_INVALID', async () => {
    const req = new NextRequest(APPLE_CALLBACK, {
      method: 'POST',
      headers: { origin: 'https://evil.example.com' },
    });

    const response = await middleware(req);

    expect(originInvalidCalls()).toHaveLength(1);
    expect(response.status).toBe(403);
  });

  it('refuses a literal "null" Origin on the callback path (carve-out is the Apple origin only)', async () => {
    const req = new NextRequest(APPLE_CALLBACK, {
      method: 'POST',
      headers: { origin: 'null' },
    });

    const response = await middleware(req);

    expect(originInvalidCalls()).toHaveLength(1);
    expect(response.status).toBe(403);
  });

  it('refuses the Apple origin on a different API path (carve-out is the callback path only)', async () => {
    const req = new NextRequest('https://pagespace.ai/api/auth/google/callback', {
      method: 'POST',
      headers: { origin: APPLE_ORIGIN },
    });

    const response = await middleware(req);

    expect(originInvalidCalls()).toHaveLength(1);
    expect(response.status).toBe(403);
  });

  it('refuses a non-POST Apple-origin request on the callback path', async () => {
    // PUT is an unsafe method, so the Origin gate still runs; only POST is
    // carved out, matching Apple's response_mode=form_post.
    const req = new NextRequest(APPLE_CALLBACK, {
      method: 'PUT',
      headers: { origin: APPLE_ORIGIN },
    });

    const response = await middleware(req);

    expect(originInvalidCalls()).toHaveLength(1);
    expect(response.status).toBe(403);
  });
});
