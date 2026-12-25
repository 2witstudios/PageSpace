import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { deviceTokens } from '@pagespace/db/schema/auth';
import { sessions } from '@pagespace/db/schema/sessions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { secureCompare } from '@pagespace/lib/auth/secure-compare';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { signOutDevice } from '@pagespace/lib/auth/device-auth-utils';
import { isSharedDeviceId } from '@pagespace/lib/auth/token-lifecycle-policy';
import { getActorInfo, logTokenActivity } from '@pagespace/lib/monitoring/activity-logger';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

export async function DELETE(
  req: Request,
  context: { params: Promise<{ deviceId: string }> }
) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }
  // Only sessions are allowed above; this tells the type system.
  if (auth.tokenType !== 'session') return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const userId = auth.userId;
  const { deviceId } = await context.params;

  try {
    // Get the device token to revoke
    const device = await db.query.deviceTokens.findFirst({
      where: eq(deviceTokens.id, deviceId),
    });

    if (!device) {
      return Response.json({ error: 'Device not found' }, { status: 404 });
    }

    // Verify the device belongs to the user
    if (device.userId !== userId) {
      return Response.json({ error: 'Unauthorized' }, { status: 403 });
    }

    // Check if this is the current device
    // SECURITY: Hash the incoming token to compare with stored hash (tokens are stored hashed)
    const currentDeviceToken = req.headers.get('x-device-token');
    const currentDeviceTokenHash = currentDeviceToken ? hashToken(currentDeviceToken) : null;
    const holdsDeviceToken = currentDeviceTokenHash && device.tokenHash
      ? secureCompare(device.tokenHash, currentDeviceTokenHash)
      : false;
    // Desktop and iOS send no device token along: their session says which device they are.
    const askingSession = await db.query.sessions.findFirst({
      where: eq(sessions.id, auth.sessionId),
      columns: { deviceId: true },
    });
    const isCurrentDevice = holdsDeviceToken
      || (!isSharedDeviceId(device.deviceId) && askingSession?.deviceId === device.deviceId);

    // Revoke the device's token and end what it is signed in with, both or neither. This device then signs itself out
    // (`requiresLogout`), which closes its connections.
    await signOutDevice({ deviceTokenId: device.id }, { keepConnections: isCurrentDevice });

    loggers.auth.info(`User ${userId} revoked device ${deviceId}`, {
      platform: device.platform,
      deviceName: device.deviceName,
      isCurrentDevice,
    });

    // Log activity for audit trail (device revocation is a security event)
    const actorInfo = await getActorInfo(userId);
    logTokenActivity(userId, 'token_revoke', {
      tokenId: deviceId,
      tokenType: 'device',
      tokenName: device.deviceName ?? undefined,
      deviceInfo: `${device.platform ?? 'Unknown'} - ${device.deviceName ?? 'Unknown'}`,
    }, actorInfo);

    auditRequest(req, { eventType: 'auth.device.revoked', userId, resourceType: 'device', resourceId: deviceId });

    return Response.json({
      message: 'Device revoked successfully',
      requiresLogout: isCurrentDevice,
    });
  } catch (error) {
    loggers.auth.error('Failed to revoke device:', error as Error);
    return Response.json({ error: 'Failed to revoke device' }, { status: 500 });
  }
}
