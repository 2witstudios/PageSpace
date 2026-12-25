/**
 * Pure token-lifecycle policy decisions for the session/device token area.
 *
 * These functions contain NO I/O — they are the isolated decision points behind
 * three auth routes so the rules can be unit-tested in isolation and the route
 * shells stay thin:
 *
 *  - {@link shouldAllowDeviceRefresh} — device/refresh rebind guard (closes L4:
 *    a legacy `'unknown'` stored deviceId must force full re-auth, never silently
 *    rebind to an attacker-supplied id).
 *  - {@link getWsTokenPolicy} — the issued ws-token's {type, scopes, ttl} (closes
 *    L5: a narrow, user-scoped, short-lived token dedicated to desktop websocket
 *    auth instead of a 90-day `type:'service'` `mcp:*` token the processor's
 *    service middleware would also accept).
 *  - {@link planLogoutDeviceRevocation} — which device-token revocation a logout
 *    should perform (closes M9: logout must revoke the 90-day device token, not
 *    just the session).
 */

export type DevicePlatform = 'web' | 'desktop' | 'ios' | 'android';

const DEVICE_PLATFORMS: readonly DevicePlatform[] = ['web', 'desktop', 'ios', 'android'];

export function isDevicePlatform(value: unknown): value is DevicePlatform {
  return typeof value === 'string' && (DEVICE_PLATFORMS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// L4 — device/refresh rebind guard
// ---------------------------------------------------------------------------

/**
 * Whether a device id names no single device: missing, the legacy `'unknown'`, or the placeholder the
 * browser helper answers outside a browser. Any number of a person's devices may carry one.
 */
export function isSharedDeviceId(deviceId: string | null | undefined): boolean {
  const id = deviceId?.trim() ?? '';
  return id === '' || id === 'unknown' || id === 'server-side-render';
}

/** Minimal shape of a device-token record needed to decide a refresh. */
export interface DeviceRefreshRecord {
  deviceId: string | null | undefined;
}

export type DeviceRefreshDenialReason =
  | 'unknown_stored_device'
  | 'missing_supplied_device'
  | 'device_mismatch';

export type DeviceRefreshDecision =
  | { ok: true }
  | { ok: false; reason: DeviceRefreshDenialReason };

/**
 * Decide whether a device-token refresh may proceed for the supplied device id.
 *
 * SECURITY (L4): a stored deviceId that is missing or the legacy sentinel
 * `'unknown'` is a HARD failure — the caller must perform a full re-auth. We do
 * NOT auto-rebind the record to whatever deviceId the request supplies, because
 * that would let a stolen-but-legacy token be re-bound to the attacker's device
 * and bypass the device-binding check entirely.
 */
export function shouldAllowDeviceRefresh(
  record: DeviceRefreshRecord,
  suppliedDeviceId: string | null | undefined,
): DeviceRefreshDecision {
  const stored = record.deviceId;

  // Missing or legacy 'unknown' stored deviceId → force full re-auth.
  if (!stored || stored === 'unknown') {
    return { ok: false, reason: 'unknown_stored_device' };
  }

  if (!suppliedDeviceId) {
    return { ok: false, reason: 'missing_supplied_device' };
  }

  if (stored !== suppliedDeviceId) {
    return { ok: false, reason: 'device_mismatch' };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// L5 — ws-token policy
// ---------------------------------------------------------------------------

/**
 * TTL for desktop websocket tokens. Substantially shorter than the previous
 * 90-day lifetime (~13× shorter) while avoiding frequent reconnects on
 * always-on desktops: the server already revalidates every live ws connection
 * against the session store every few minutes, so an actual revocation/logout
 * is detected long before this cap regardless of its value — the TTL is just
 * the hard ceiling on a leaked token's blast radius. The desktop client
 * re-fetches a ws-token automatically on (re)connect.
 */
export const WS_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Narrow scope dedicated to desktop websocket auth (not the `mcp:*` wildcard). */
export const WS_TOKEN_SCOPE = 'mcp:ws';

export interface WsTokenPolicy {
  /** User-scoped session type, NOT `'service'` — the processor's service
   * middleware requires `type === 'service'`, so this token can no longer be
   * replayed against service-to-service endpoints. */
  type: 'mcp';
  scopes: [typeof WS_TOKEN_SCOPE];
  ttlMs: number;
}

/**
 * The policy for a desktop websocket token (L5).
 *
 * Returns a narrow, user-scoped, short-lived token dedicated to websocket auth
 * instead of reusing a long-lived `type:'service'` `mcp:*` token.
 */
export function getWsTokenPolicy(): WsTokenPolicy {
  return {
    type: 'mcp',
    scopes: [WS_TOKEN_SCOPE],
    ttlMs: WS_TOKEN_TTL_MS,
  };
}

// ---------------------------------------------------------------------------
// env:bridge — the socket token an enrolled machine earns per connection
// ---------------------------------------------------------------------------

/**
 * Minutes, not days: the daemon re-proves key possession on every connect
 * (challenge/response), so a token only has to outlive one handshake. The TTL
 * is the hard ceiling on a leaked token's blast radius.
 */
export const ENV_BRIDGE_TOKEN_TTL_MS = 10 * 60 * 1000;

/** Scope no other route accepts — distinct from the desktop ws scope and outside the `mcp:*` family. */
export const ENV_BRIDGE_SCOPE = 'env:bridge';

export interface EnvBridgeTokenPolicy {
  /** User-scoped, NOT `'service'`, for the same reason as the ws-token. */
  type: 'mcp';
  scopes: [typeof ENV_BRIDGE_SCOPE];
  ttlMs: number;
  /** Bound to ONE env and ONE enrollment; the socket route checks both. */
  claims: { envId: string; enrollmentId: string };
}

export function getEnvBridgeTokenPolicy({ envId, enrollmentId }: { envId: string; enrollmentId: string }): EnvBridgeTokenPolicy {
  return { type: 'mcp', scopes: [ENV_BRIDGE_SCOPE], ttlMs: ENV_BRIDGE_TOKEN_TTL_MS, claims: { envId, enrollmentId } };
}

// ---------------------------------------------------------------------------
// M9 — logout device-token revocation plan
// ---------------------------------------------------------------------------

export interface LogoutRevocationInput {
  /** Raw device token value, if the client sends it on logout. Accepts
   * `unknown` so callers can pass un-narrowed request-body fields directly —
   * this function does all the type narrowing. */
  deviceToken?: unknown;
  /** Authenticated user id from the session. */
  userId?: string | null;
  /** Device fingerprint the client claims to be logging out. */
  deviceId?: unknown;
  /** Device platform the client claims to be logging out. */
  platform?: unknown;
  /** The device the session itself was created for, as the server recorded it. */
  sessionDeviceId?: string | null;
  /** `'expired'` when the login ended on its own; the person did not sign out. */
  reason?: unknown;
}

export type LogoutRevocationPlan =
  | { strategy: 'by-value'; deviceToken: string }
  | { strategy: 'by-device'; userId: string; deviceId: string; platform?: DevicePlatform }
  | { strategy: 'none' };

/**
 * Decide how a logout should revoke the caller's device token(s) (M9).
 *
 * Preference order:
 *  1. If the client sends the raw device token value, revoke exactly that token.
 *  2. Otherwise, if we have the authenticated userId plus a deviceId and a valid
 *     platform, revoke that user's device token(s) for that device.
 *  3. Otherwise, if the session names its own device, revoke that user's token(s) for it on
 *     any platform: a client whose store could not be read sends neither token nor id. Only for
 *     a sign-out: it always names its platform, while a login that expired says so, or (older
 *     clients) sends no body at all, and ends this session alone.
 *  4. Otherwise there is nothing safe to target (e.g. a plain web logout with no
 *     device context) — revoke nothing beyond the session.
 */
export function planLogoutDeviceRevocation(input: LogoutRevocationInput): LogoutRevocationPlan {
  const deviceToken = typeof input.deviceToken === 'string' ? input.deviceToken.trim() : '';
  if (deviceToken.length > 0) {
    return { strategy: 'by-value', deviceToken };
  }

  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
  const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
  if (userId.length > 0 && deviceId.length > 0 && isDevicePlatform(input.platform)) {
    return { strategy: 'by-device', userId, deviceId, platform: input.platform };
  }

  const sessionDeviceId = input.sessionDeviceId?.trim() ?? '';
  const isSignOut = input.reason !== 'expired' && isDevicePlatform(input.platform);
  if (isSignOut && userId.length > 0 && !isSharedDeviceId(sessionDeviceId)) {
    return { strategy: 'by-device', userId, deviceId: sessionDeviceId };
  }

  return { strategy: 'none' };
}
