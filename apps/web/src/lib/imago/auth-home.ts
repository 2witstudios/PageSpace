/**
 * Where a signed-in user lands after a signed-out or edge auth flow (email verified,
 * passkey setup): classic's /dashboard, in every deployment. The middleware forwards it to
 * /imago where this deployment serves Imago (runtime IMAGO_ENABLED, IMX-1.3), so the v3 look
 * (a build-time flag tenants also get) never sends anyone to an /imago that is not served.
 */
export function authHomePath(): string {
  return '/dashboard';
}
