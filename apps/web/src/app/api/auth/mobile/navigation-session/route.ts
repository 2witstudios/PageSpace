import {
  appendSessionCookie,
  authenticateRequestWithOptions,
  getBearerToken,
  isAuthError,
  SESSION_TOKEN_PREFIX,
} from '@/lib/auth';
import { isSecureRequest } from '@/middleware/security-headers';

export async function POST(request: Request) {
  const token = getBearerToken(request);
  // Cookie-only requests must never be able to install a session cookie here.
  if (!token?.startsWith(SESSION_TOKEN_PREFIX)) {
    return Response.json({ error: 'Session bearer required' }, { status: 401 });
  }

  // Next can report the bind address in request.url behind Fly and standalone
  // deployments. Use the incoming Host and the proxy-aware scheme for the origin.
  const host = request.headers.get('host') ?? new URL(request.url).host;
  const scheme = isSecureRequest(request) ? 'https' : 'http';
  if (request.headers.get('origin') !== `${scheme}://${host}`) {
    return Response.json({ error: 'Same-origin POST required', code: 'ORIGIN_INVALID' }, { status: 403 });
  }

  const auth = await authenticateRequestWithOptions(request, {
    allow: ['session'],
    requireCSRF: true,
  });
  if (isAuthError(auth)) return auth.error;

  // Mirror the same validated session used by native sign-in. Its lifetime,
  // revocation, device association and authentication evidence stay on the same row.
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  appendSessionCookie(headers, token);
  return new Response(null, { status: 204, headers });
}
