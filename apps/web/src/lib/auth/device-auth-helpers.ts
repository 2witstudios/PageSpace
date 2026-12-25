import { sessionService } from '@pagespace/lib/auth/session-service';
import type { VerifiedAuthentication } from '@pagespace/lib/auth/authentication-evidence';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { loggers } from '@pagespace/lib/logging/logger-config';

/**
 * Revoke existing sessions before login, scoped to a specific device when possible.
 * Falls back to revoking all sessions for backward compatibility with older clients.
 */
export async function revokeSessionsForLogin(
  userId: string,
  deviceId: string | undefined,
  reason: string,
  provider = 'email',
): Promise<number> {
  if (deviceId) {
    const count = await sessionService.revokeDeviceSessions(userId, deviceId, reason);
    if (count > 0) loggers.auth.info(`Revoked device sessions on ${provider} login`, { userId, deviceId, count });
    return count;
  }
  // Fallback: revoke all WEB sessions for backward compatibility with older clients.
  // Excludes admin-console sessions so a web login never logs the user out of admin.
  const count = await sessionService.revokeWebUserSessions(userId, reason);
  if (count > 0) loggers.auth.info(`Revoked web sessions on ${provider} login (no deviceId)`, { userId, count });
  return count;
}

/**
 * Create or reuse a device token for session persistence.
 * Works for all platforms — web, desktop, ios, android.
 */
export async function createDeviceToken(params: {
  /** Required (D-OW-45): the evidence of the sign-in ceremony (or session) this device token stands for. */
  authentication: VerifiedAuthentication | null;
  userId: string;
  deviceId: string;
  tokenVersion: number;
  platform?: 'web' | 'desktop' | 'ios' | 'android';
  providedDeviceToken?: string | null;
  deviceName?: string;
  userAgent?: string;
  ipAddress?: string;
  /** The session asking for the token, when it is not made in the same sign-in: see validateOrCreateDeviceToken. */
  callingSessionId?: string;
}): Promise<string> {
  const platform = params.platform ?? 'web';
  const result = await validateOrCreateDeviceToken({
    providedDeviceToken: params.providedDeviceToken ?? null,
    authentication: params.authentication,
    userId: params.userId,
    deviceId: params.deviceId,
    platform,
    tokenVersion: params.tokenVersion,
    deviceName: params.deviceName || (platform === 'web' ? 'Web Browser' : 'Desktop App'),
    userAgent: params.userAgent,
    ipAddress: params.ipAddress,
    callingSessionId: params.callingSessionId,
  });
  return result.deviceToken;
}

/** @deprecated Use createDeviceToken instead. Remove after migrating: device/register, signup, google/callback, apple/callback. */
export const createWebDeviceToken = createDeviceToken;
