import {
  appendSessionCookie,
  authenticateRequestWithOptions,
  getBearerToken,
  isAuthError,
  SESSION_TOKEN_PREFIX,
} from '@/lib/auth';

export async function POST(request: Request) {
  const token = getBearerToken(request);
  // Cookie-only requests must never be able to install a session cookie here.
  if (!token?.startsWith(SESSION_TOKEN_PREFIX)) {
    return Response.json({ error: 'Session bearer required' }, { status: 401 });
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
