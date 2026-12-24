import { NextResponse } from 'next/server';
import { createEdgeLogger } from '@/lib/logging/edge-logger';

// This module runs in the Edge runtime (imported by middleware.ts), so it
// must log through the edge-safe logger — @pagespace/lib's logger is Node-only.
const authLogger = createEdgeLogger('auth');

/**
 * Origin Header Validation for API Routes (Defense-in-Depth)
 *
 * This module provides Origin header validation as supplementary CSRF protection.
 * While SameSite=strict cookies provide the primary defense, Origin validation
 * adds an additional security layer against potential browser vulnerabilities
 * or misconfigurations.
 *
 * Key behaviors:
 * - Missing Origin header is ALLOWED (same-origin requests, non-browser clients like curl, MCP)
 * - Invalid Origin header returns 403 Forbidden
 * - Uses WEB_APP_URL environment variable for allowed origins
 *
 * Usage:
 * ```typescript
 * import { validateOrigin } from '@/lib/auth/origin-validation';
 *
 * export async function POST(request: Request) {
 *   const originError = validateOrigin(request);
 *   if (originError) return originError;
 *
 *   // Continue with request processing
 * }
 * ```
 */

/**
 * Safe methods that typically don't require origin validation
 * These methods should not modify server state per HTTP specification
 */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Extracts Origin header from request
 */
function getOriginFromRequest(request: Request): string | null {
  return request.headers.get('origin');
}

/**
 * Gets the list of allowed origins from environment configuration
 *
 * @returns Array of allowed origin URLs
 */
function getAllowedOrigins(): string[] {
  const origins: string[] = [];

  // Primary origin from WEB_APP_URL
  const webAppUrl = process.env.WEB_APP_URL;
  if (webAppUrl) {
    origins.push(normalizeOrigin(webAppUrl));
  }

  // Additional origins from ADDITIONAL_ALLOWED_ORIGINS (comma-separated)
  const additionalOrigins = process.env.ADDITIONAL_ALLOWED_ORIGINS;
  if (additionalOrigins) {
    const parsed = additionalOrigins
      .split(',')
      .map((o) => normalizeOrigin(o.trim()))
      .filter((o) => o.length > 0);
    origins.push(...parsed);
  }

  return origins;
}

/**
 * Normalizes an origin URL by extracting protocol, host, and port
 * This ensures consistent comparison between origins
 *
 * @param origin - The origin URL to normalize
 * @returns Normalized origin (protocol://host:port) or empty string if invalid
 */
function normalizeOrigin(origin: string): string {
  try {
    const url = new URL(origin);
    // Origin is scheme://host:port (port may be implicit for standard ports)
    return url.origin;
  } catch {
    return '';
  }
}

/**
 * Checks if the given origin is in the allowed list
 *
 * @param origin - The origin to validate
 * @param allowedOrigins - List of allowed origins
 * @returns true if origin is allowed, false otherwise
 */
function isOriginAllowed(origin: string, allowedOrigins: string[]): boolean {
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin) {
    return false;
  }

  return allowedOrigins.some((allowed) => allowed === normalizedOrigin);
}

/**
 * Validates the Origin header for the current request
 *
 * This function:
 * 1. Allows requests without Origin header (non-browser clients, same-origin)
 * 2. Validates Origin against configured allowed origins
 * 3. Logs security warnings for rejected origins
 * 4. Returns an error response if validation fails
 *
 * @param request - The incoming HTTP request
 * @returns NextResponse with 403 error if validation fails, null if valid
 */
export function validateOrigin(request: Request): NextResponse | null {
  const origin = getOriginFromRequest(request);

  // Allow requests without Origin header
  // This handles same-origin requests, non-browser clients (curl, MCP), and older browsers
  if (!origin) {
    authLogger.debug('Origin validation: no Origin header present (allowed)', {
      method: request.method,
      url: request.url,
    });
    return null;
  }

  const allowedOrigins = getAllowedOrigins();

  // If no allowed origins configured, log warning but allow request
  if (allowedOrigins.length === 0) {
    authLogger.warn('Origin validation: WEB_APP_URL not configured, skipping validation', {
      method: request.method,
      url: request.url,
      origin,
    });
    return null;
  }

  // Validate origin against allowed list
  if (isOriginAllowed(origin, allowedOrigins)) {
    authLogger.debug('Origin validation successful', {
      method: request.method,
      url: request.url,
      origin,
    });
    return null;
  }

  // Origin not in allowed list - reject with 403
  authLogger.warn('Origin validation failed: unexpected origin', {
    method: request.method,
    url: request.url,
    origin,
    allowedOrigins,
  });

  return NextResponse.json(
    {
      error: 'Origin not allowed',
      code: 'ORIGIN_INVALID',
      details: 'The request origin is not in the list of allowed origins',
    },
    { status: 403 }
  );
}

/**
 * Checks if a request requires origin validation
 * Origin validation is recommended for mutation methods (non-safe methods)
 *
 * @param request - The incoming HTTP request
 * @returns true if origin validation is recommended, false otherwise
 */
export function requiresOriginValidation(request: Request): boolean {
  return !SAFE_METHODS.has(request.method);
}

/**
 * Validation mode for middleware origin checks
 * - 'block': Block requests with invalid origins (default - secure by default)
 * - 'warn': Log warnings but don't block requests (opt-in for debugging)
 */
export type OriginValidationMode = 'warn' | 'block';

/**
 * Gets the origin validation mode from environment configuration
 * Defaults to 'block' - misconfigured origins must not silently pass
 *
 * @returns The configured validation mode
 */
function getOriginValidationMode(): OriginValidationMode {
  const mode = process.env.ORIGIN_VALIDATION_MODE;
  if (mode === 'warn') {
    return 'warn';
  }
  return 'block';
}

/**
 * Result of middleware origin validation
 */
export interface MiddlewareOriginValidationResult {
  /** Whether the origin is valid */
  valid: boolean;
  /** The origin that was checked (null if not present) */
  origin: string | null;
  /** Whether validation was skipped (safe method, no origin, etc.) */
  skipped: boolean;
  /** Reason for the validation result */
  reason: string;
}

/**
 * Validates origin for middleware with configurable mode (warn-only or blocking)
 *
 * This is designed for use in Next.js middleware to provide application-wide
 * origin validation as an additional security layer. By default, it blocks
 * requests with invalid origins. Set ORIGIN_VALIDATION_MODE=warn to log-only.
 *
 * Key behaviors:
 * - Skips validation for safe methods (GET, HEAD, OPTIONS)
 * - Skips validation for requests without Origin header (non-browser clients)
 * - Returns validation result without automatically blocking (caller decides)
 * - Logs all validation events for security monitoring
 *
 * @param request - The incoming HTTP request
 * @returns Validation result with metadata for the caller to act upon
 */
export function validateOriginForMiddleware(request: Request): MiddlewareOriginValidationResult {
  const method = request.method;
  const url = request.url;

  // Skip validation for safe methods
  if (SAFE_METHODS.has(method)) {
    return {
      valid: true,
      origin: null,
      skipped: true,
      reason: 'Safe HTTP method',
    };
  }

  const origin = getOriginFromRequest(request);

  // Skip validation if no Origin header
  // Non-browser clients (curl, MCP, mobile apps) may not send Origin
  if (!origin) {
    authLogger.debug('Middleware origin validation: no Origin header (skipped)', {
      method,
      url,
    });
    return {
      valid: true,
      origin: null,
      skipped: true,
      reason: 'No Origin header present',
    };
  }

  const allowedOrigins = getAllowedOrigins();

  // If no allowed origins configured, skip validation but log warning
  if (allowedOrigins.length === 0) {
    authLogger.warn('Middleware origin validation: WEB_APP_URL not configured', {
      method,
      url,
      origin,
    });
    return {
      valid: true,
      origin,
      skipped: true,
      reason: 'WEB_APP_URL not configured',
    };
  }

  // Check if origin is allowed
  if (isOriginAllowed(origin, allowedOrigins)) {
    authLogger.debug('Middleware origin validation: valid origin', {
      method,
      url,
      origin,
    });
    return {
      valid: true,
      origin,
      skipped: false,
      reason: 'Origin in allowed list',
    };
  }

  // Origin not allowed - determine action based on mode
  const mode = getOriginValidationMode();
  const logContext = {
    method,
    url,
    origin,
    allowedOrigins,
    mode,
  };

  if (mode === 'warn') {
    authLogger.warn('Middleware origin validation: unexpected origin (warn mode)', logContext);
    return {
      valid: false,
      origin,
      skipped: false,
      reason: 'Origin not in allowed list (warn mode - request allowed)',
    };
  } else {
    authLogger.warn('Middleware origin validation: unexpected origin (block mode)', logContext);
    return {
      valid: false,
      origin,
      skipped: false,
      reason: 'Origin not in allowed list (block mode - request rejected)',
    };
  }
}

/**
 * Checks if the origin validation mode is set to blocking
 *
 * @returns true if mode is 'block', false if 'warn'
 */
export function isOriginValidationBlocking(): boolean {
  return getOriginValidationMode() === 'block';
}

/**
 * The single legitimate cross-origin POST the middleware lets past the Origin
 * gate: Sign in with Apple returns via response_mode=form_post, a top-level
 * cross-site form POST made from Apple's own page straight to the exact
 * callback path, so the browser sends `Origin: https://appleid.apple.com`.
 * That request is required by the protocol and can never be same-origin, so the
 * generic Origin check (which only knows our own origins) rejects it.
 *
 * This matches on method + exact path + exact origin, and nothing else: every
 * other method, path and origin stays subject to the normal check. The callback
 * itself still enforces the signed OAuth state, the browser-binding nonce and
 * Apple's ID token, so relaxing the defense-in-depth Origin layer here grants no
 * access on its own.
 *
 * Apple is deliberately NOT added to the allowed-origins list
 * (ADDITIONAL_ALLOWED_ORIGINS): that list is matched on every cookie-bearing API
 * route, so adding Apple there would accept its origin far beyond this one path.
 */
const APPLE_FORM_POST_ORIGIN = 'https://appleid.apple.com';
const APPLE_CALLBACK_PATH = '/api/auth/apple/callback';

export function isAppleFormPostCallback(request: Request, pathname: string): boolean {
  return (
    request.method === 'POST' &&
    pathname === APPLE_CALLBACK_PATH &&
    getOriginFromRequest(request) === APPLE_FORM_POST_ORIGIN
  );
}
