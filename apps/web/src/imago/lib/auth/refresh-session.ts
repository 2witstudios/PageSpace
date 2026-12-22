// Refreshing the session in place, for imago's API client.
//
// Classic's auth-fetch already knows how to mint a new session from what the
// device holds: on iOS and Android the device token in the Keychain
// (/api/auth/mobile/refresh, /api/auth/device/refresh), on the web the device
// token in localStorage, on desktop the safeStorage session. Every one of those
// routes also sets a fresh session cookie, which is what imago's same-origin
// requests carry, so imago reuses that machinery rather than restating it. It
// shares classic's single-flight refresh, so a retained surface and an imago
// screen that hit a 401 together rotate the device token once, not twice.

/** True when a new session cookie is now set. */
export async function refreshBrowserSession(): Promise<boolean> {
  const { refreshAuthSession } = await import('@/imago/retained/lib/auth/auth-fetch');
  // allowSignOut: false — imago's client decides what a failed refresh does
  // (one navigation to sign-in that returns to this imago path). Letting
  // classic dispatch auth:expired too would start a second, competing exit.
  const { success } = await refreshAuthSession({ allowSignOut: false });
  return success;
}
