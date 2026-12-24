import { NextResponse } from 'next/server';
import { isElectronShell } from '@/lib/auth/native-shell';

/**
 * Desktop sign-in completes in the system browser. Helpers for the page that
 * points there.
 */
export function isDesktopShellRequest(req: Request): boolean {
  return isElectronShell(req.headers.get('user-agent'));
}

/** Answer code the in-app redeem page shows its "open in your browser" state for. */
export const OPEN_IN_BROWSER_CODE = 'open_in_browser';

// No inline styles or scripts, so the page renders under any CSP.
const OPEN_IN_BROWSER_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Open in your browser</title>
  </head>
  <body>
    <main>
      <h1>Open PageSpace in your browser</h1>
      <p>This sign-in link needs your web browser. Open PageSpace there to finish signing in.</p>
      <p><a href="/">Go to PageSpace</a></p>
    </main>
  </body>
</html>`;

export function openInBrowserResponse(): NextResponse {
  return new NextResponse(OPEN_IN_BROWSER_HTML, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
