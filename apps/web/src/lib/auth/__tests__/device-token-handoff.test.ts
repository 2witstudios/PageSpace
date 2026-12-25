// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://app.example.com/" }
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeviceTokenHandoffCookie } from '../cookie-config';
import { takeDeviceTokenHandoff } from '../device-token-handoff';

/** Signs in: the browser gets the cookie the server sends, on a production server with this COOKIE_DOMAIN. */
const signIn = (cookieDomain: string | undefined) => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('COOKIE_DOMAIN', cookieDomain);
  document.cookie = createDeviceTokenHandoffCookie('ps_dev_1');
};

describe('takeDeviceTokenHandoff', () => {
  beforeEach(() => {
    localStorage.clear();
    for (const domain of ['', '; Domain=.example.com']) document.cookie = `ps_device_token=; Path=/; Max-Age=0${domain}`;
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['a cookie domain', '.example.com', '.example.com'],
    ['no cookie domain', undefined, undefined],
    ['a cookie domain only the page knows', undefined, '.example.com'],
  ])('given %s, keeps the token and removes the cookie at once', (_, serverDomain, pageDomain) => {
    signIn(serverDomain);
    vi.stubEnv('NEXT_PUBLIC_COOKIE_DOMAIN', pageDomain);
    expect(document.cookie).toBe('ps_device_token=ps_dev_1');

    takeDeviceTokenHandoff();

    expect(localStorage.getItem('deviceToken')).toBe('ps_dev_1');
    expect(document.cookie).toBe('');
  });

  it('given no cookie, leaves the token already kept alone', () => {
    localStorage.setItem('deviceToken', 'ps_dev_kept');
    takeDeviceTokenHandoff();
    expect(localStorage.getItem('deviceToken')).toBe('ps_dev_kept');
  });
});
