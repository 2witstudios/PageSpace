/**
 * Tests for security headers middleware
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextResponse } from 'next/server';
import { API_CONTRACT_VERSION } from '@pagespace/lib/api-contract-version';
import {
  generateNonce,
  buildCSPPolicy,
  buildAPICSPPolicy,
  applySecurityHeaders,
  applyApiCorsHeaders,
  API_CORS_HEADERS,
  createSecureResponse,
  createSecureErrorResponse,
  isHandoffBridgeRoute,
  routeOwnsItsOwnCsp,
  isPublicPageRoute,
  isPublishedSiteHost,
  shouldDisableCOEP,
  NONCE_HEADER,
} from '../security-headers';

vi.mock('next/server', () => {
  // Create a class-like constructor for NextResponse
  const MockNextResponse = vi.fn((body?: string | null, init?: ResponseInit) => {
    const headers = new Map<string, string>();
    if (init?.headers) {
      Object.entries(init.headers).forEach(([key, value]) => {
        headers.set(key, value as string);
      });
    }
    return {
      status: init?.status ?? 200,
      headers: {
        set: (key: string, value: string) => headers.set(key, value),
        get: (key: string) => headers.get(key) ?? null,
        has: (key: string) => headers.has(key),
      },
    };
  }) as unknown as typeof NextResponse;

  // Add static methods
  (MockNextResponse as { next: typeof NextResponse.next }).next = vi.fn(() => ({
    headers: new Map(),
  })) as unknown as typeof NextResponse.next;

  return { NextResponse: MockNextResponse };
});

describe('Security Headers', () => {
  let lastRequestHeaders: Headers | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    lastRequestHeaders = undefined;

    // Reset the mock to return a fresh response with Map-based headers
    // and capture request headers passed via options
    vi.mocked(NextResponse.next).mockImplementation((options?: { request?: { headers?: Headers } }) => {
      lastRequestHeaders = options?.request?.headers;
      const headersMap = new Map<string, string>();
      return {
        headers: {
          set: (key: string, value: string) => headersMap.set(key, value),
          get: (key: string) => headersMap.get(key),
          has: (key: string) => headersMap.has(key),
        },
      } as unknown as NextResponse;
    });
  });

  // Helper to get the last request headers passed to NextResponse.next()
  const getLastRequestHeaders = () => lastRequestHeaders;

  describe('generateNonce', () => {
    it('generates unique nonces per call', () => {
      const nonce1 = generateNonce();
      const nonce2 = generateNonce();

      expect(nonce1).not.toBe(nonce2);
    });

    it('generates base64 encoded nonces', () => {
      const nonce = generateNonce();

      // Base64 pattern: alphanumeric, +, /, and = padding
      expect(nonce).toMatch(/^[A-Za-z0-9+/]+=*$/);
    });

    it('generates nonces of consistent format', () => {
      const nonce = generateNonce();

      // UUID base64 encoded should be ~48 chars
      expect(nonce.length).toBeGreaterThan(20);
      expect(nonce.length).toBeLessThan(60);
    });
  });

  describe('buildCSPPolicy', () => {
    it('includes nonce in script-src', () => {
      const nonce = 'test-nonce-123';
      const csp = buildCSPPolicy(nonce);

      expect(csp).toContain(`'nonce-${nonce}'`);
    });

    it('includes strict-dynamic in script-src', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain("'strict-dynamic'");
    });

    it('sets frame-ancestors to none', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain("frame-ancestors 'none'");
    });

    it('widens frame-src to exactly the preview wildcard ONLY when the flag is on AND an apex is configured', () => {
      const env = { ...process.env };
      try {
        delete process.env.DEV_PREVIEW_ENABLED;
        delete process.env.DEV_PREVIEW_APEX;
        const dark = buildCSPPolicy('n');
        process.env.DEV_PREVIEW_APEX = 'pagespace-preview.app';
        // Apex set, flag off: byte-identical to dark.
        expect(buildCSPPolicy('n')).toBe(dark);
        process.env.DEV_PREVIEW_ENABLED = 'true';
        const on = buildCSPPolicy('n');
        expect(on).toContain('https://*.preview.pagespace-preview.app');
        expect(on).not.toContain('sprites.app');
        expect(on.replace(' https://*.preview.pagespace-preview.app', '')).toBe(dark);
      } finally {
        process.env = { ...env };
      }
    });

    it('includes base-uri self for base tag protection', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain("base-uri 'self'");
    });

    it('includes form-action self for form protection', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain("form-action 'self'");
    });

    it('includes unsafe-inline fallback for older browsers', () => {
      const csp = buildCSPPolicy('test-nonce');

      // unsafe-inline is ignored when strict-dynamic is present
      // but included for backwards compatibility
      expect(csp).toContain("'unsafe-inline'");
    });

    it('allows websocket connections', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain('ws:');
      expect(csp).toContain('wss:');
    });

    it('allows same-origin and blob web workers', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain("worker-src 'self' blob:");
    });

    it('allows Google accounts domain for One Tap authentication', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain('https://accounts.google.com');
    });

    it('allows Google Fonts for canvas author stylesheets', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain('https://fonts.googleapis.com');
      expect(csp).toContain('https://fonts.gstatic.com');
    });

    it('does not allow jsDelivr CDN sources', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).not.toContain('https://cdn.jsdelivr.net');
    });

    it('does not use https: wildcard in connect-src', () => {
      const csp = buildCSPPolicy('test-nonce');

      // connect-src should list specific domains, not a blanket https: wildcard
      const connectSrc = csp.split(';').find((d: string) => d.trim().startsWith('connect-src'));
      expect(connectSrc).toBeDefined();
      // Ensure 'https:' as a standalone scheme-source is absent
      expect(connectSrc).not.toMatch(/\bhttps:\s/);
      expect(connectSrc).not.toMatch(/\bhttps:$/);
    });

    it('allows Stripe and Google connect-src in cloud mode', () => {
      const csp = buildCSPPolicy('test-nonce');

      const connectSrc = csp.split(';').find((d: string) => d.trim().startsWith('connect-src'));
      expect(connectSrc).toContain('https://accounts.google.com');
      expect(connectSrc).toContain('https://*.stripe.com');
    });

    it('allows Google accounts and Stripe iframes via frame-src', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain('https://accounts.google.com https://js.stripe.com');
    });

    /**
     * The in-app canvas view frames a real same-origin URL
     * (`/api/canvas/[pageId]/preview`), and `frame-src` does not fall back to
     * `default-src` once it is present. An allowlist carrying only the external
     * cloud origins therefore blocks every canvas page from rendering at all —
     * which is what shipped, because the directive only appeared in cloud mode.
     */
    it('keeps same-origin framing allowed alongside the external origins', () => {
      const frameSrc = buildCSPPolicy('test-nonce')
        .split(';')
        .map((directive: string) => directive.trim())
        .find((directive: string) => directive.startsWith('frame-src'));

      expect(frameSrc).toBeDefined();
      expect(frameSrc).toContain("'self'");
    });

    it('blocks plugins via object-src none', () => {
      const csp = buildCSPPolicy('test-nonce');

      expect(csp).toContain("object-src 'none'");
    });
  });

  describe('buildCSPPolicy — object-storage connect-src (direct-to-storage uploads/downloads)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('allowlists the literal endpoint origin plus the app bucket subdomain (default bucket name)', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', 'https://fly.storage.tigris.dev');

      const csp = buildCSPPolicy('test-nonce');
      const connectSrc = csp.split(';').find((d: string) => d.trim().startsWith('connect-src'));

      expect(connectSrc).toContain('https://fly.storage.tigris.dev');
      expect(connectSrc).toContain('https://pagespace-files.fly.storage.tigris.dev');
    });

    it('uses the configured BUCKET_NAME (not the default) for the bucket subdomain entry', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', 'https://fly.storage.tigris.dev');
      vi.stubEnv('BUCKET_NAME', 'acme-prod-bucket');

      const csp = buildCSPPolicy('test-nonce');
      const connectSrc = csp.split(';').find((d: string) => d.trim().startsWith('connect-src'));

      expect(connectSrc).toContain('https://acme-prod-bucket.fly.storage.tigris.dev');
      expect(connectSrc).not.toContain('pagespace-files');
    });

    // Security regression guard: a bare `*.<host>` wildcard would allow
    // connect-src to ANY other tenant's bucket on a shared multi-tenant
    // storage host (Tigris, AWS S3) — self-serve-provisionable by an
    // attacker — turning a future XSS into a CSP-permitted exfiltration path.
    it('never emits a bare wildcard subdomain over the whole storage provider', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', 'https://fly.storage.tigris.dev');

      const csp = buildCSPPolicy('test-nonce');
      const connectSrc = csp.split(';').find((d: string) => d.trim().startsWith('connect-src'));

      expect(connectSrc).not.toContain('*.fly.storage.tigris.dev');
    });

    it('given no AWS_ENDPOINT_URL_S3 configured, adds no extra or malformed connect-src entry', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', '');

      const csp = buildCSPPolicy('test-nonce');
      const connectSrc = csp.split(';').find((d: string) => d.trim().startsWith('connect-src'));

      expect(connectSrc).not.toContain('undefined');
      expect(connectSrc).not.toContain('tigris');
      expect(() => buildCSPPolicy('test-nonce')).not.toThrow();
    });

    it('given a bucket name that cannot be a host name, keeps the endpoint the SDK then uses path-style', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', 'http://s3.example.test:9000');
      vi.stubEnv('BUCKET_NAME', 'page_files');

      const directives = buildCSPPolicy('test-nonce').split('; ');

      for (const name of ['connect-src', 'media-src']) {
        const directive = directives.find((d) => d.startsWith(`${name} `)) ?? '';
        expect(directive).toContain(' http://s3.example.test:9000');
        expect(directive).not.toContain('page_files');
      }
    });

    it('given a malformed AWS_ENDPOINT_URL_S3 value, does not throw and omits the entry', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', 'not-a-valid-url');

      expect(() => buildCSPPolicy('test-nonce')).not.toThrow();
      const csp = buildCSPPolicy('test-nonce');
      const connectSrc = csp.split(';').find((d: string) => d.trim().startsWith('connect-src'));
      expect(connectSrc).not.toContain('not-a-valid-url');
    });
  });

  describe('buildCSPPolicy — media-src (video/audio playback redirected to storage)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('includes a media-src directive (absent previously fell back to default-src)', () => {
      const csp = buildCSPPolicy('test-nonce');
      const mediaSrc = csp.split(';').find((d: string) => d.trim().startsWith('media-src'));

      expect(mediaSrc).toBeDefined();
      expect(mediaSrc).toContain("'self'");
    });

    it('allowlists the literal endpoint origin plus the app bucket subdomain in media-src, same as connect-src', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', 'https://fly.storage.tigris.dev');

      const csp = buildCSPPolicy('test-nonce');
      const mediaSrc = csp.split(';').find((d: string) => d.trim().startsWith('media-src'));

      expect(mediaSrc).toContain('https://fly.storage.tigris.dev');
      expect(mediaSrc).toContain('https://pagespace-files.fly.storage.tigris.dev');
    });

    it('never emits a bare wildcard subdomain in media-src either', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', 'https://fly.storage.tigris.dev');

      const csp = buildCSPPolicy('test-nonce');
      const mediaSrc = csp.split(';').find((d: string) => d.trim().startsWith('media-src'));

      expect(mediaSrc).not.toContain('*.fly.storage.tigris.dev');
      expect(mediaSrc).not.toMatch(/https:\/\/\*\./);
    });

    it('given no AWS_ENDPOINT_URL_S3 configured, media-src has no extra or malformed entry', () => {
      vi.stubEnv('AWS_ENDPOINT_URL_S3', '');

      const csp = buildCSPPolicy('test-nonce');
      const mediaSrc = csp.split(';').find((d: string) => d.trim().startsWith('media-src'));

      expect(mediaSrc).not.toContain('undefined');
      expect(mediaSrc).not.toContain('tigris');
    });
  });

  describe('buildAPICSPPolicy', () => {
    it('has restrictive default-src none', () => {
      const csp = buildAPICSPPolicy();

      expect(csp).toContain("default-src 'none'");
    });

    it('sets frame-ancestors to none', () => {
      const csp = buildAPICSPPolicy();

      expect(csp).toContain("frame-ancestors 'none'");
    });

    it('does not include nonce (not needed for API responses)', () => {
      const csp = buildAPICSPPolicy();

      expect(csp).not.toContain('nonce-');
    });
  });

  describe('applySecurityHeaders', () => {
    it('sets CSP header on response', () => {
      const response = NextResponse.next();
      const nonce = 'test-nonce';

      applySecurityHeaders(response, { nonce, isProduction: false });

      expect(response.headers.get('Content-Security-Policy')).toContain(
        `'nonce-${nonce}'`
      );
    });

    it('sets X-Frame-Options to DENY', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false });

      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    });

    it('given sameOriginFrameable, should relax X-Frame-Options to SAMEORIGIN (never wider)', () => {
      // The canvas preview is framed by the dashboard itself, and DENY blocks
      // framing even same-origin — without this the preview renders blank.
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false, sameOriginFrameable: true });

      expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    });

    it('given sameOriginFrameable is absent, should keep DENY so no other route is framable', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false, isAPIRoute: true });

      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    });

    it('sets X-Content-Type-Options to nosniff', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false });

      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    });

    it('sets Referrer-Policy', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false });

      expect(response.headers.get('Referrer-Policy')).toBe(
        'strict-origin-when-cross-origin'
      );
    });

    it('sets Permissions-Policy', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false });

      expect(response.headers.get('Permissions-Policy')).toBe(
        'geolocation=(), microphone=(self), camera=(), payment=(self "https://js.stripe.com")'
      );
    });

    it('sets HSTS header in production', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: true });

      expect(response.headers.get('Strict-Transport-Security')).toBe(
        'max-age=63072000; includeSubDomains; preload'
      );
    });

    it('does not set HSTS header in development', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false });

      expect(response.headers.has('Strict-Transport-Security')).toBe(false);
    });

    it('uses API CSP policy for API routes', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, {
        nonce: 'test',
        isProduction: false,
        isAPIRoute: true,
      });

      const csp = response.headers.get('Content-Security-Policy');
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toContain('nonce-');
    });

    it('sets Cross-Origin-Embedder-Policy for standard page routes', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false });

      expect(response.headers.get('Cross-Origin-Embedder-Policy')).toBe('credentialless');
    });

    it('omits Cross-Origin-Embedder-Policy for Stripe routes (disableCOEP)', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false, disableCOEP: true });

      expect(response.headers.has('Cross-Origin-Embedder-Policy')).toBe(false);
    });

    it('omits Cross-Origin-Embedder-Policy for API routes', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false, isAPIRoute: true });

      expect(response.headers.has('Cross-Origin-Embedder-Policy')).toBe(false);
    });

    it('stamps X-PageSpace-API-Version on the 2xx pass-through path (ADR 0001 D2/D7#10)', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: false, isAPIRoute: true });

      expect(response.headers.get('X-PageSpace-API-Version')).toBe(API_CONTRACT_VERSION);
    });
  });

  describe('createSecureResponse', () => {
    it('passes nonce to request headers for layout access', () => {
      const { nonce } = createSecureResponse(false);

      const requestHeaders = getLastRequestHeaders();
      expect(requestHeaders?.get(NONCE_HEADER)).toBe(nonce);
    });

    it('returns response with security headers applied', () => {
      const { response } = createSecureResponse(false);

      expect(response.headers.has('Content-Security-Policy')).toBe(true);
      expect(response.headers.has('X-Frame-Options')).toBe(true);
    });

    it('returns unique nonce on each call', () => {
      const { nonce: nonce1 } = createSecureResponse(false);
      const { nonce: nonce2 } = createSecureResponse(false);

      expect(nonce1).not.toBe(nonce2);
    });

    it('clones existing request headers when provided', () => {
      const mockRequest = new Request('https://example.com', {
        headers: { 'x-custom-header': 'test-value' },
      });
      createSecureResponse(false, mockRequest);

      const requestHeaders = getLastRequestHeaders();
      expect(requestHeaders?.get('x-custom-header')).toBe('test-value');
    });

    it('uses API CSP policy when isAPIRoute is true', () => {
      const { response } = createSecureResponse(false, undefined, { isAPIRoute: true });

      const csp = response.headers.get('Content-Security-Policy');
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toContain('nonce-');
    });

    it('sets CSP in request headers for Next.js SSR nonce parsing', () => {
      const { nonce } = createSecureResponse(false);

      const requestHeaders = getLastRequestHeaders();
      const csp = requestHeaders?.get('Content-Security-Policy');
      expect(csp).toContain(`'nonce-${nonce}'`);
      expect(csp).toContain("'strict-dynamic'");
    });

    it('does not set CSP in request headers for API routes', () => {
      createSecureResponse(false, undefined, { isAPIRoute: true });

      const requestHeaders = getLastRequestHeaders();
      expect(requestHeaders?.get('Content-Security-Policy')).toBeNull();
    });

    it('omits the CSP header entirely when skipCSP is true (route owns its own CSP)', () => {
      const { response } = createSecureResponse(false, undefined, {
        isAPIRoute: true,
        skipCSP: true,
      });

      // No middleware CSP — so it can't intersect with the route's own policy.
      expect(response.headers.has('Content-Security-Policy')).toBe(false);
      // Every other security header is still applied.
      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    });

    it('does not set CSP in request headers when skipCSP is true', () => {
      createSecureResponse(false, undefined, { skipCSP: true });

      const requestHeaders = getLastRequestHeaders();
      expect(requestHeaders?.get('Content-Security-Policy')).toBeNull();
    });
  });

  describe('isHandoffBridgeRoute', () => {
    it('is true for the google and apple OAuth callback paths', () => {
      expect(isHandoffBridgeRoute('/api/auth/google/callback')).toBe(true);
      expect(isHandoffBridgeRoute('/api/auth/apple/callback')).toBe(true);
    });

    it('is false for other auth/API paths', () => {
      expect(isHandoffBridgeRoute('/api/auth/google/signin')).toBe(false);
      expect(isHandoffBridgeRoute('/api/auth/apple/native')).toBe(false);
      expect(isHandoffBridgeRoute('/api/auth/csrf')).toBe(false);
      expect(isHandoffBridgeRoute('/api/foo')).toBe(false);
    });
  });

  describe('routeOwnsItsOwnCsp', () => {
    it('covers the handoff bridges and the published-app router', () => {
      expect(routeOwnsItsOwnCsp('/api/auth/google/callback')).toBe(true);
      expect(routeOwnsItsOwnCsp('/api/auth/apple/callback')).toBe(true);
      expect(routeOwnsItsOwnCsp('/api/app-hosting/router')).toBe(true);
    });

    it('is false for everything else, including app-hosting siblings', () => {
      // The API CSP is the safe default; only a route that actually delivers its
      // own policy may opt out, and only by exact path.
      expect(routeOwnsItsOwnCsp('/api/app-hosting')).toBe(false);
      expect(routeOwnsItsOwnCsp('/api/app-hosting/router/x')).toBe(false);
      expect(routeOwnsItsOwnCsp('/api/auth/csrf')).toBe(false);
      expect(routeOwnsItsOwnCsp('/api/foo')).toBe(false);
    });
  });

  describe('createSecureErrorResponse', () => {
    it('returns response with correct status code', () => {
      const response = createSecureErrorResponse('Error', 401);

      expect(response.status).toBe(401);
    });

    it('returns JSON response for object body', () => {
      const response = createSecureErrorResponse({ error: 'Not allowed' }, 403);

      expect(response.headers.get('Content-Type')).toBe('application/json');
    });

    it('returns text response for string body', () => {
      const response = createSecureErrorResponse('Error message', 401);

      expect(response.headers.get('Content-Type')).toBe('text/plain');
    });

    it('includes security headers', () => {
      const response = createSecureErrorResponse('Error', 500);

      expect(response.headers.get('Content-Security-Policy')).toContain(
        "default-src 'none'"
      );
      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('Referrer-Policy')).toBe(
        'strict-origin-when-cross-origin'
      );
      expect(response.headers.get('Permissions-Policy')).toBe(
        'geolocation=(), microphone=(self), camera=(), payment=(self "https://js.stripe.com")'
      );
    });

    it('includes HSTS in production', () => {
      const response = createSecureErrorResponse('Error', 500, true);

      expect(response.headers.get('Strict-Transport-Security')).toBe(
        'max-age=63072000; includeSubDomains; preload'
      );
    });

    it('excludes HSTS in development', () => {
      const response = createSecureErrorResponse('Error', 500, false);

      expect(response.headers.get('Strict-Transport-Security')).toBeNull();
    });

    it('stamps X-PageSpace-API-Version on the 401/403 early-rejection path (ADR 0001 D2/D7#10)', () => {
      const response = createSecureErrorResponse({ error: 'Authentication required' }, 401);

      expect(response.headers.get('X-PageSpace-API-Version')).toBe(API_CONTRACT_VERSION);
    });
  });

  describe('route classification', () => {
    it('isPublicPageRoute identifies auth routes as public (root is not public)', () => {
      expect(isPublicPageRoute('/')).toBe(false);
      expect(isPublicPageRoute('/auth/signin')).toBe(true);
      expect(isPublicPageRoute('/auth/signup')).toBe(true);
      expect(isPublicPageRoute('/auth')).toBe(true);
      expect(isPublicPageRoute('/dashboard')).toBe(false);
      expect(isPublicPageRoute('/authorize')).toBe(false);
    });

    it('isPublicPageRoute keeps the unsubscribe pages reachable without a session', () => {
      // These are reached from a link in an email, where the reader is normally
      // logged out. Auth-gating them would bounce recipients to a sign-in page —
      // and since /unsubscribe is not an allowed `next=` target, the token would
      // be dropped and the opt-out would become impossible to complete.
      expect(isPublicPageRoute('/unsubscribe')).toBe(true);
      expect(isPublicPageRoute('/unsubscribe-success')).toBe(true);
    });

    it('isPublicPageRoute keeps the content report page reachable without an account', () => {
      expect(isPublicPageRoute('/report')).toBe(true);
      expect(isPublicPageRoute('/reports')).toBe(false);
      expect(isPublicPageRoute('/report/anything')).toBe(false);
    });

    it("isPublicPageRoute lets a signed-out browser update the service worker", () => {
      expect(isPublicPageRoute('/sw.js')).toBe(true);
      expect(isPublicPageRoute('/sw-router.js')).toBe(true);
      expect(isPublicPageRoute('/sw.js/anything')).toBe(false);
    });

    it('shouldDisableCOEP returns true for auth and Stripe routes', () => {
      expect(shouldDisableCOEP('/auth/signin')).toBe(true);
      expect(shouldDisableCOEP('/auth')).toBe(true);
      expect(shouldDisableCOEP('/settings/plan')).toBe(true);
      expect(shouldDisableCOEP('/settings/billing')).toBe(true);
      expect(shouldDisableCOEP('/dashboard')).toBe(false);
      expect(shouldDisableCOEP('/authentication')).toBe(false);
      expect(shouldDisableCOEP('/auth-callback')).toBe(false);
    });

    it('UI-6 (partial): only the routes that mount the Stripe Payment Element skip COEP, path-exact', () => {
      // /settings mounts the create-organization dialog's payment step; an org's Plan & seats page mounts Reactivate.
      expect(shouldDisableCOEP('/settings')).toBe(true);
      expect(shouldDisableCOEP('/orgs/org_1/settings/billing')).toBe(true);
      for (const path of ['/settings/account', '/settings/', '/orgs/org_1/settings', '/orgs/org_1/settings/members', '/orgs/org_1/settings/billing/x', '/organizations']) {
        expect(shouldDisableCOEP(path), path).toBe(false);
      }
    });

    it('isPublishedSiteHost identifies *.pagespace.site published hosts', () => {
      // Published-page hosts: must be treated as public (caller returns 404, never auth)
      expect(isPublishedSiteHost('getting-started.pagespace.site')).toBe(true);
      expect(isPublishedSiteHost('pagespace.site')).toBe(true);
      expect(isPublishedSiteHost('getting-started.pagespace.site:443')).toBe(true);
      expect(isPublishedSiteHost('GETTING-STARTED.PAGESPACE.SITE')).toBe(true);
      // App / unrelated hosts: not published
      expect(isPublishedSiteHost('pagespace.ai')).toBe(false);
      expect(isPublishedSiteHost('admin.pagespace.ai')).toBe(false);
      // Suffix-spoofing must not match
      expect(isPublishedSiteHost('evil-pagespace.site.attacker.com')).toBe(false);
      expect(isPublishedSiteHost('notpagespace.site')).toBe(false);
      expect(isPublishedSiteHost(null)).toBe(false);
      expect(isPublishedSiteHost(undefined)).toBe(false);
      expect(isPublishedSiteHost('')).toBe(false);
    });

    it('auth routes receive CSP headers with valid nonce', () => {
      const mockRequest = new Request('https://example.com/auth/signin');
      const { response, nonce } = createSecureResponse(false, mockRequest, { disableCOEP: true });

      const csp = response.headers.get('Content-Security-Policy');
      expect(csp).toContain(`nonce-${nonce}`);
      expect(csp).toContain('strict-dynamic');
    });

    it('auth routes receive all security headers but disable COEP', () => {
      const response = NextResponse.next();

      applySecurityHeaders(response, { nonce: 'test', isProduction: true, disableCOEP: true });

      expect(response.headers.get('X-Frame-Options')).toBe('DENY');
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
      expect(response.headers.has('Strict-Transport-Security')).toBe(true);
      expect(response.headers.has('Cross-Origin-Embedder-Policy')).toBe(false);
    });

    it('createSecureResponse accepts options object and always returns security headers', () => {
      // With disableCOEP: true
      const { response: r1 } = createSecureResponse(false, undefined, { disableCOEP: true });
      expect(r1.headers.has('Content-Security-Policy')).toBe(true);
      expect(r1.headers.has('X-Frame-Options')).toBe(true);
      expect(r1.headers.has('X-Content-Type-Options')).toBe(true);
      expect(r1.headers.has('Referrer-Policy')).toBe(true);
      expect(r1.headers.has('Cross-Origin-Embedder-Policy')).toBe(false);

      // With disableCOEP: false
      const { response: r2 } = createSecureResponse(false, undefined, { disableCOEP: false });
      expect(r2.headers.has('Content-Security-Policy')).toBe(true);
      expect(r2.headers.has('X-Frame-Options')).toBe(true);
      expect(r2.headers.has('Cross-Origin-Embedder-Policy')).toBe(true);

      // With isAPIRoute: true
      const { response: r3 } = createSecureResponse(false, undefined, { isAPIRoute: true });
      const csp = r3.headers.get('Content-Security-Policy');
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toContain('nonce-');
    });
  });

  describe('applyApiCorsHeaders', () => {
    it('sets a wildcard origin, matching the existing Bearer-token CORS precedent (forms/submit route)', () => {
      const response = NextResponse.next();
      applyApiCorsHeaders(response);

      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    });

    it('exposes X-PageSpace-API-Version and Retry-After — required for the SDK to read them cross-origin', () => {
      // Neither header is in the CORS default-safelisted response-header set, so
      // without this a cross-origin call succeeds at the network/CORS layer but
      // the SDK still throws IncompatibleServerError reading a null version header.
      const response = NextResponse.next();
      applyApiCorsHeaders(response);

      const exposed = response.headers.get('Access-Control-Expose-Headers');
      expect(exposed).toContain('X-PageSpace-API-Version');
      expect(exposed).toContain('Retry-After');
    });

    it('SPEND-4 (partial) exposes the spend-fallback headers, so a browser caller of v1 can read a fallback', () => {
      const response = NextResponse.next();
      applyApiCorsHeaders(response);
      const exposed = response.headers.get('Access-Control-Expose-Headers') ?? '';
      for (const header of ['X-Spend-Fallback-From', 'X-Spend-Fallback-To', 'X-Spend-Fallback-Wallet']) expect(exposed).toContain(header);
    });

    it('allows Authorization in preflight — the one header a Bearer-token caller must send', () => {
      const response = NextResponse.next();
      applyApiCorsHeaders(response);

      expect(response.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    });

    it('every declared header in API_CORS_HEADERS is actually applied to the response', () => {
      const response = NextResponse.next();
      applyApiCorsHeaders(response);

      for (const [key, value] of Object.entries(API_CORS_HEADERS)) {
        expect(response.headers.get(key)).toBe(value);
      }
    });
  });
});
