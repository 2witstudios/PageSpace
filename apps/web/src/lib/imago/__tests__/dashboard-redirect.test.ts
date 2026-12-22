import { describe, it, expect } from 'vitest';
import {
  decideDashboardRoute,
  isEmbeddedMobileWebView,
  REAUTHENTICATE_PATH,
  type DashboardRequest,
} from '../dashboard-redirect';

const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAFARI_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
const SAFARI_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const CHROME_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';
const CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IOS_SHELL =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const IPAD_SHELL_DESKTOP_MODE =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const ANDROID_SHELL =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36';
const DESKTOP_SHELL =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) PageSpace/1.4.0 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36';
const CODER_SHELL = DESKTOP_SHELL.replace('PageSpace/', 'PageSpaceCoder/');

const request = (overrides: Partial<DashboardRequest> = {}): DashboardRequest => ({
  pathname: '/dashboard',
  search: '',
  method: 'GET',
  userAgent: CHROME_MAC,
  imagoServed: true,
  ...overrides,
});

describe('isEmbeddedMobileWebView', () => {
  it.each([
    ['the iOS shell (WKWebView)', IOS_SHELL],
    ['the iPad shell in desktop mode', IPAD_SHELL_DESKTOP_MODE],
    ['the Android shell (WebView)', ANDROID_SHELL],
  ])('given %s, should be true', (_name, ua) => {
    expect(isEmbeddedMobileWebView(ua)).toBe(true);
  });

  it.each([
    ['Chrome on macOS', CHROME_MAC],
    ['Safari on macOS', SAFARI_MAC],
    ['Safari on iPhone', SAFARI_IPHONE],
    ['Chrome on iPhone', CHROME_IPHONE],
    ['Chrome on Android', CHROME_ANDROID],
    ['no user agent', null],
  ])('given %s, should be false', (_name, ua) => {
    expect(isEmbeddedMobileWebView(ua)).toBe(false);
  });
});

describe('decideDashboardRoute', () => {
  it.each([
    ['/dashboard', '', '/imago'],
    ['/dashboard/drive1/page1', '?conversationId=c1', '/imago/drive1/files/page1?conversationId=c1'],
    ['/settings/billing', '?success=1', '/imago/account/billing?success=1'],
    ['/orgs/org1/settings/billing', '', '/imago/orgs/org1/settings/billing'],
    ['/notifications', '', '/imago/notifications'],
    ['/account', '', '/imago/account/profile'],
  ])('given %s%s with Imago served, should redirect to %s', (pathname, search, location) => {
    expect(decideDashboardRoute(request({ pathname, search }))).toEqual({ kind: 'redirect', location });
  });

  it.each([
    ['a path with no screen of its own', '/dashboard/drive1/settings/unknown', '', '/imago/drive1/settings'],
    ['a Global Assistant conversation', '/dashboard', '?c=conv1', '/imago'],
    ['a leftover Classic link', '/dashboard', '?ui=classic', '/imago?ui=classic'],
  ])('given %s, should still leave classic', (_name, pathname, search, location) => {
    expect(decideDashboardRoute(request({ pathname, search }))).toEqual({ kind: 'redirect', location });
  });

  it.each([
    ['Imago is not served here', { imagoServed: false }],
    ['the path is not a classic page', { pathname: '/auth/signin' }],
    ['it asks for a file\'s bytes', { pathname: '/dashboard/drive1/file1/view' }],
    ['it is a POST', { method: 'POST' }],
    ['it is the iOS shell', { userAgent: IOS_SHELL }],
    ['it is the Android shell', { userAgent: ANDROID_SHELL }],
  ])('given %s, should pass', (_name, overrides: Partial<DashboardRequest>) => {
    expect(decideDashboardRoute(request(overrides))).toEqual({ kind: 'pass' });
  });

  it.each([
    ['PageSpace', DESKTOP_SHELL, '/dashboard', '/imago'],
    ['PageSpace Coder', CODER_SHELL, '/dashboard/agents', '/imago/account/agents'],
    ['a deep link in PageSpace', DESKTOP_SHELL, '/dashboard/drive1/page1', '/imago/drive1/files/page1'],
  ])('given the desktop app (%s), should send it to Imago (IMX-2.1)', (_name, userAgent, pathname, location) => {
    expect(decideDashboardRoute(request({ userAgent, pathname }))).toEqual({ kind: 'redirect', location });
  });

  it('given the desktop menu\'s "Edit permissions" page, should open the computer in Imago', () => {
    expect(
      decideDashboardRoute(request({ userAgent: DESKTOP_SHELL, pathname: '/dashboard/drive1/settings/environments', search: '?env=env1' })),
    ).toEqual({ kind: 'redirect', location: '/imago/account/local-envs?env=env1' });
  });

  it.each([
    ['Imago is served', {}],
    ['Imago is not served', { imagoServed: false }],
    ['it is a mobile shell', { userAgent: IOS_SHELL }],
  ])('given an emailed step-up link on /dashboard and %s, should finish it on its edge page', (_name, overrides: Partial<DashboardRequest>) => {
    expect(decideDashboardRoute(request({ search: '?reauthenticate=1', ...overrides }))).toEqual({
      kind: 'redirect',
      location: REAUTHENTICATE_PATH,
    });
  });
});
