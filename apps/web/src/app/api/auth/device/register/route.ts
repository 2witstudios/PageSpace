import { z } from 'zod/v4';
import { authenticateRequestWithOptions, isAuthError, getClientIP } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { isDeviceTokenRefusal } from '@pagespace/db/transactions/auth-transactions';
import { validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';
import { securityAudit } from '@pagespace/lib/audit/security-audit';
import {
  checkDistributedRateLimit,
  resetDistributedRateLimit,
  DISTRIBUTED_RATE_LIMITS,
} from '@pagespace/lib/security/distributed-rate-limit';
import { authRepository } from '@/lib/repositories/auth-repository';

const registerDeviceSchema = z.object({
  deviceId: z.string().min(1, 'Device ID is required').max(128),
  deviceName: z.string().optional(),
});

/**
 * POST /api/auth/device/register
 *
 * Creates a device token for the current authenticated session.
 * Used by login flows that can't return device tokens inline (magic link, passkey).
 * The client calls this after detecting a successful login without a device token, and once after a login that may not
 * know the device it was made on, with the token it holds (X-Device-Token): that one is kept if it is still good.
 *
 * Answers the device id too, which the client stores: the token may be for the device its session already names.
 */
export async function POST(req: Request) {
  const auth = await authenticateRequestWithOptions(req, { allow: ['session'] as const, requireCSRF: true });
  if (isAuthError(auth)) return auth.error;
  // Only sessions are allowed above; this tells the type system.
  if (auth.tokenType !== 'session') return Response.json({ error: 'Unauthorized' }, { status: 401 });

  const clientIP = getClientIP(req);

  const rateLimitResult = await checkDistributedRateLimit(
    `device:register:ip:${clientIP}`,
    DISTRIBUTED_RATE_LIMITS.REFRESH,
  );
  if (!rateLimitResult.allowed) {
    return Response.json(
      { error: 'Too many requests', retryAfter: rateLimitResult.retryAfter },
      { status: 429, headers: { 'Retry-After': String(rateLimitResult.retryAfter || 300) } },
    );
  }

  try {
    const body = await req.json();
    const validation = registerDeviceSchema.safeParse(body);

    if (!validation.success) {
      return Response.json(
        { error: 'Invalid request', details: validation.error.flatten().fieldErrors },
        { status: 400 },
      );
    }

    const { deviceId, deviceName } = validation.data;

    const user = await authRepository.findUserById(auth.userId);
    if (!user) {
      return Response.json({ error: 'User not found' }, { status: 404 });
    }

    const issued = await validateOrCreateDeviceToken({
      platform: 'web',
      providedDeviceToken: req.headers.get('x-device-token'),
      // The device token stands for the session that asked for it: the same ceremony evidence (D-OW-45).
      authentication: auth.authentication ?? null,
      userId: auth.userId,
      deviceId,
      tokenVersion: user.tokenVersion,
      deviceName: deviceName || req.headers.get('user-agent') || 'Web Browser',
      userAgent: req.headers.get('user-agent') || undefined,
      ipAddress: clientIP !== 'unknown' ? clientIP : undefined,
      callingSessionId: auth.sessionId,
    });

    await resetDistributedRateLimit(`device:register:ip:${clientIP}`).catch(() => {});

    loggers.auth.info('Device token registered via lazy registration', {
      userId: auth.userId,
      deviceId: issued.deviceId,
    });
    securityAudit.logTokenCreated(auth.userId, 'device', clientIP).catch((error) => {
      loggers.security.warn('[DeviceRegister] audit logTokenCreated failed', { error: error instanceof Error ? error.message : String(error), userId: auth.userId });
    });

    return Response.json({ deviceToken: issued.deviceToken, deviceId: issued.deviceId });
  } catch (error) {
    if (isDeviceTokenRefusal(error, 'CallingSessionEndedError')) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (isDeviceTokenRefusal(error, 'DeviceIdInUseError')) {
      return Response.json({ error: 'This device cannot be registered from this session' }, { status: 409 });
    }
    loggers.auth.error('Device registration error', error as Error);
    return Response.json({ error: 'Failed to register device' }, { status: 500 });
  }
}
