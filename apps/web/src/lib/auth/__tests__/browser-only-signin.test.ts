// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { isDesktopShellRequest, openInBrowserResponse } from '../browser-only-signin';

const withUA = (ua: string | null) =>
  new Request('http://localhost/api/auth/magic-link/verify?token=t', {
    headers: ua === null ? {} : { 'user-agent': ua },
  });

const PAGESPACE_UA =
  'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) PageSpace/1.0.32 Chrome/130.0.0.0 Electron/33.4.11 Safari/537.36';
const CODER_UA = PAGESPACE_UA.replace('PageSpace/1.0.32', 'PageSpaceCoder/1.0.3');
const DEV_UA = PAGESPACE_UA.replace('PageSpace/1.0.32', 'desktop/0.0.0');
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const THIRD_PARTY_ELECTRON_UA =
  'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) SomeApp/1.0 Chrome/130.0.0.0 Electron/33.4.11 Safari/537.36';

describe('isDesktopShellRequest', () => {
  it.each([
    ['PageSpace', PAGESPACE_UA],
    ['PageSpace Coder', CODER_UA],
    ['dev shell', DEV_UA],
  ])('is true for the %s shell', (_name, ua) => {
    expect(isDesktopShellRequest(withUA(ua))).toBe(true);
  });

  it.each([
    ['an ordinary browser', BROWSER_UA],
    ['a third-party Electron app', THIRD_PARTY_ELECTRON_UA],
    ['a missing user-agent', null],
  ])('is false for %s', (_name, ua) => {
    expect(isDesktopShellRequest(withUA(ua))).toBe(false);
  });
});

describe('openInBrowserResponse', () => {
  it('is a 200 HTML page that is not cached and sets no cookie', async () => {
    const response = openInBrowserResponse();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await response.text()).toLowerCase()).toContain('open this link in your browser');
  });
});
