import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { sessions } from '@pagespace/db/schema/sessions';
import { isDeviceTokenRefusal } from '@pagespace/db/transactions/auth-transactions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { secureCompare } from '@pagespace/lib/auth/secure-compare';
import { authenticateRequestWithOptions, getBearerToken, isAuthError } from '@/lib/auth';
import { isElectronShell } from '@/lib/auth/native-shell';
import { getUserDeviceTokens, signOutOtherDevices, type DeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { isSharedDeviceId } from '@pagespace/lib/auth/token-lifecycle-policy';
import { getClientIP } from '@pagespace/lib/security/client-ip';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

interface DeviceResponse {
  id: string;
  platform: 'web' | 'desktop' | 'ios' | 'android';
  deviceName: string | null;
  deviceId: string;
  lastUsedAt: string;
  trustScore: number;
  suspiciousActivityCount: number;
  ipAddress: string | null;
  lastIpAddress: string | null;
  location: string | null;
  userAgent: string | null;
  createdAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

/** Only the native clients authenticate with a bearer session; a browser has its cookie. */
function askingPlatform(req: Request): DeviceToken['platform'] {
  if (!getBearerToken(req)) return 'web';
  const userAgent = req.headers.get('user-agent') ?? '';
  if (isElectronShell(userAgent)) return 'desktop';
  return userAgent.includes('Android') ? 'android' : 'ios';
}

export async function GET(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) {
    return auth.error;
  }
  // Only sessions are allowed above; this tells the type system.
  if (auth.tokenType !== 'session') return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const userId = auth.userId;

  try {
    // Get all active device tokens for the user
    const devices = await getUserDeviceTokens(userId);

    // Determine current device from request headers
    // Hash the token for comparison against stored tokenHash
    const currentDeviceToken = req.headers.get('x-device-token');
    const currentDeviceTokenHash = currentDeviceToken ? hashToken(currentDeviceToken) : null;

    // Desktop, iOS and Android send no device token along: their session says which device they are. On their own
    // platform only, as a browser token may have been made for the same id, and the current device cannot be revoked
    // from the list.
    const platform = askingPlatform(req);
    const askingDeviceId = platform === 'web' ? null : (await db.query.sessions.findFirst({
      where: eq(sessions.id, auth.sessionId),
      columns: { deviceId: true },
    }))?.deviceId;
    const isAskingDevice = (device: DeviceToken) =>
      !isSharedDeviceId(askingDeviceId) && device.deviceId === askingDeviceId && device.platform === platform;

    // Format response with isCurrent flag
    const response: DeviceResponse[] = devices.map((device) => ({
      id: device.id,
      platform: device.platform,
      deviceName: device.deviceName,
      deviceId: device.deviceId,
      lastUsedAt: (device.lastUsedAt || device.createdAt).toISOString(),
      trustScore: device.trustScore,
      suspiciousActivityCount: device.suspiciousActivityCount,
      ipAddress: device.ipAddress,
      lastIpAddress: device.lastIpAddress,
      location: device.location,
      userAgent: device.userAgent,
      createdAt: device.createdAt.toISOString(),
      expiresAt: device.expiresAt.toISOString(),
      // Compare hash to hash (device.tokenHash stores the hash, currentDeviceTokenHash is hashed request token)
      isCurrent: currentDeviceTokenHash && device.tokenHash ? secureCompare(device.tokenHash, currentDeviceTokenHash) : isAskingDevice(device),
    }));

    return Response.json(response);
  } catch (error) {
    loggers.auth.error('Failed to fetch devices:', error as Error);
    return Response.json({ error: 'Failed to fetch devices' }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) {
    return auth.error;
  }
  // Only sessions are allowed above; this tells the type system.
  if (auth.tokenType !== 'session') return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const userId = auth.userId;

  try {
    const { renewed } = await signOutOtherDevices({
      userId,
      sessionId: auth.sessionId,
      platform: askingPlatform(req),
      deviceToken: req.headers.get('x-device-token'),
      userAgent: req.headers.get('user-agent') ?? undefined,
      ipAddress: getClientIP(req),
    });

    loggers.auth.info(`User ${userId} revoked all other devices`);

    auditRequest(req, { eventType: 'auth.device.revoked', userId, resourceType: 'device', details: { operation: 'revoke_all_other_devices' } });

    return Response.json({
      message: 'All other devices have been logged out',
      ...renewed,
    });
  } catch (error) {
    if (isDeviceTokenRefusal(error, 'CallingSessionEndedError')) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    loggers.auth.error('Failed to revoke all devices:', error as Error);
    return Response.json({ error: 'Failed to revoke devices' }, { status: 500 });
  }
}
