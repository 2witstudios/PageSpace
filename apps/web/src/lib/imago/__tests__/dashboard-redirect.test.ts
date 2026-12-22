import { describe, it, expect } from 'vitest';
import {
  decideDashboardRoute,
  isEmbeddedMobileWebView,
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
  fetchDest: 'document',
  userAgent: CHROME_MAC,
  accept: null,
  uiChoice: null,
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
  it('given a browser page load of /dashboard with Imago served, should send it to /imago', () => {
    expect(decideDashboardRoute(request())).toEqual({ kind: 'imago', location: '/imago' });
  });

  it('given a deep link with a query, should send it to the Imago equivalent with the query kept', () => {
    expect(
      decideDashboardRoute(request({ pathname: '/dashboard/drive1/page1', search: '?conversationId=c1' })),
    ).toEqual({ kind: 'imago', location: '/imago/drive1/files/page1?conversationId=c1' });
  });

  it('given an App Router soft navigation (Sec-Fetch-Dest: empty; Next strips RSC before middleware), should pass', () => {
    expect(decideDashboardRoute(request({ fetchDest: 'empty' }))).toEqual({ kind: 'pass' });
  });

  it.each([
    ['Imago is not served here', { imagoServed: false }],
    ['the path is not under /dashboard', { pathname: '/settings' }],
    ['it is a fetch, not a navigation', { fetchDest: 'empty' }],
    ['it has neither Sec-Fetch-Dest nor an HTML Accept', { fetchDest: null, accept: '*/*' }],
    ['it is a fetch that accepts HTML', { fetchDest: 'empty', accept: 'text/html' }],
    ['it is a POST', { method: 'POST' }],
    ['it is an iframe load', { fetchDest: 'iframe' }],
    ['it is the iOS shell', { userAgent: IOS_SHELL }],
    ['it is the Android shell', { userAgent: ANDROID_SHELL }],
    ['the person chose Classic', { uiChoice: 'classic' }],
    ['Imago has no equivalent', { pathname: '/dashboard/drive1/settings/environments' }],
    ['it opens a Global Assistant conversation', { search: '?c=conv1' }],
    ['it finishes a desktop magic-link sign-in', { pathname: '/dashboard/drive1', search: '?desktopExchange=code1' }],
    ['it carries an emailed step-up', { search: '?reauthenticate=1' }],
  ])('given %s, should pass', (_name, overrides: Partial<DashboardRequest>) => {
    expect(decideDashboardRoute(request(overrides))).toEqual({ kind: 'pass' });
  });

  it.each([
    ['PageSpace', DESKTOP_SHELL, '/dashboard', '/imago'],
    ['PageSpace Coder', CODER_SHELL, '/dashboard/agents', '/imago/account/agents'],
    ['a deep link in PageSpace', DESKTOP_SHELL, '/dashboard/drive1/page1', '/imago/drive1/files/page1'],
  ])('given the desktop app (%s), should send it to Imago (IMX-2.1)', (_name, userAgent, pathname, location) => {
    expect(decideDashboardRoute(request({ userAgent, pathname }))).toEqual({ kind: 'imago', location });
  });

  it('given the desktop app whose person chose Classic, should keep it on classic at every launch', () => {
    expect(decideDashboardRoute(request({ userAgent: DESKTOP_SHELL, uiChoice: 'classic' }))).toEqual({ kind: 'pass' });
  });

  it('given a plain-http origin, where browsers send no Sec-Fetch-Dest, should recognise a page load by its Accept header (IMX-2.4)', () => {
    expect(
      decideDashboardRoute(request({ fetchDest: null, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' })),
    ).toEqual({ kind: 'imago', location: '/imago' });
  });

  it('given the desktop menu\'s "Edit permissions" page, should open the computer in Imago', () => {
    expect(
      decideDashboardRoute(request({ userAgent: DESKTOP_SHELL, pathname: '/dashboard/drive1/settings/environments', search: '?env=env1' })),
    ).toEqual({ kind: 'imago', location: '/imago/account/local-envs?env=env1' });
  });

  it('given an unrecognised cookie value, should still send it to Imago', () => {
    expect(decideDashboardRoute(request({ uiChoice: 'something' }))).toEqual({ kind: 'imago', location: '/imago' });
  });

  describe('the Classic link (?ui=classic)', () => {
    it('given it, should remember Classic and load the clean classic URL', () => {
      expect(decideDashboardRoute(request({ search: '?ui=classic' }))).toEqual({
        kind: 'choose-classic',
        location: '/dashboard',
      });
    });

    it('given other query parameters, should keep them', () => {
      expect(
        decideDashboardRoute(request({ pathname: '/dashboard/drive1', search: '?ui=classic&invited=1' })),
      ).toEqual({ kind: 'choose-classic', location: '/dashboard/drive1?invited=1' });
    });

    it('given the desktop app, should remember Classic there too', () => {
      expect(decideDashboardRoute(request({ search: '?ui=classic', userAgent: DESKTOP_SHELL }))).toEqual({
        kind: 'choose-classic',
        location: '/dashboard',
      });
    });

    it('given Imago is not served here, should pass', () => {
      expect(decideDashboardRoute(request({ search: '?ui=classic', imagoServed: false }))).toEqual({ kind: 'pass' });
    });
  });

  describe('the Try Imago link (?ui=imago)', () => {
    it('given it, should forget Classic and go to Imago', () => {
      expect(decideDashboardRoute(request({ search: '?ui=imago', uiChoice: 'classic' }))).toEqual({
        kind: 'choose-imago',
        location: '/imago',
      });
    });

    it('given a deep link, should go to its Imago equivalent', () => {
      expect(
        decideDashboardRoute(request({ pathname: '/dashboard/drive1/tasks', search: '?ui=imago&x=1' })),
      ).toEqual({ kind: 'choose-imago', location: '/imago/drive1/tasks?x=1' });
    });

    it.each([
      ['Imago is not yet flagged on for web', { imagoServed: false }],
      ['it is the desktop app', { userAgent: DESKTOP_SHELL }],
    ])('given %s, should still honour the explicit choice', (_name, overrides: Partial<DashboardRequest>) => {
      expect(decideDashboardRoute(request({ search: '?ui=imago', ...overrides }))).toEqual({
        kind: 'choose-imago',
        location: '/imago',
      });
    });

    it('given a fetch rather than a navigation, should pass', () => {
      expect(decideDashboardRoute(request({ search: '?ui=imago', fetchDest: 'empty' }))).toEqual({ kind: 'pass' });
    });

    it('given no equivalent, should go to Imago home', () => {
      expect(
        decideDashboardRoute(request({ pathname: '/dashboard/drive1/settings/environments', search: '?ui=imago' })),
      ).toEqual({ kind: 'choose-imago', location: '/imago' });
    });
  });
});
