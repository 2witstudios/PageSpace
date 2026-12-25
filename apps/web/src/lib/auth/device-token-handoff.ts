const COOKIE_NAME = 'ps_device_token';

/**
 * Takes the device token a web sign-in hands over in a one-minute cookie (createDeviceTokenHandoffCookie):
 * keeps it in localStorage and removes the cookie at once.
 *
 * A browser removes a cookie only when asked with the domain it was set with. The server uses COOKIE_DOMAIN,
 * which this page knows as NEXT_PUBLIC_COOKIE_DOMAIN; a deployment may set one without the other, so the
 * cookie of this host alone is removed too.
 */
export function takeDeviceTokenHandoff(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const token = document.cookie.match(/(?:^|;\s*)ps_device_token=([^;]+)/)?.[1];
  if (!token) return;
  localStorage.setItem('deviceToken', token);

  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  const clear = `${COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
  const domain = process.env.NEXT_PUBLIC_COOKIE_DOMAIN;
  document.cookie = clear;
  if (domain) document.cookie = `${clear}; Domain=${domain}`;
}
