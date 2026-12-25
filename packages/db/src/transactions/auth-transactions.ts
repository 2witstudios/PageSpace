/**
 * Atomic Auth Transactions (P3-T2)
 *
 * Race-condition-safe token operations using PostgreSQL FOR UPDATE locking.
 * These functions prevent TOCTOU (Time-of-Check-Time-of-Use) vulnerabilities
 * in token refresh and rotation operations.
 *
 * SECURITY: All token operations that validate-then-modify MUST use these
 * atomic functions to prevent concurrent request exploits.
 *
 * @module @pagespace/db/transactions/auth-transactions
 */

import { db } from '../db';
import { deviceTokens, users } from '../schema/auth';
import { eq, sql } from '../operators';
import { createId } from '@paralleldrive/cuid2';

/**
 * Grace period for device token rotation race conditions (Okta-style)
 * During this window after a token is revoked, concurrent requests using the same
 * token will succeed and receive new tokens (different but functionally equivalent)
 */
const DEVICE_TOKEN_GRACE_PERIOD_MS = 30 * 1000; // 30 seconds

/**
 * Result of atomic device token rotation
 */
export interface DeviceRotationResult {
  success: boolean;
  newToken?: string;
  newTokenHash?: string;
  newTokenPrefix?: string;
  deviceTokenId?: string;
  userId?: string;
  deviceId?: string;
  platform?: 'web' | 'desktop' | 'ios' | 'android';
  deviceName?: string | null;
  userAgent?: string | null;
  location?: string | null;
  error?: string;
  /** True if this was a grace period retry (token already rotated but within 30s window) */
  gracePeriodRetry?: boolean;
}

/**
 * Result of atomic device token validation/creation
 */
export interface AtomicDeviceTokenResult {
  deviceToken: string;
  deviceTokenRecordId: string;
  /** The device the token is for. With a calling session it may be another one than was asked for. */
  deviceId: string;
  isNew: boolean;
}

/**
 * Atomically rotate a device token.
 *
 * SECURITY FEATURES:
 * - FOR UPDATE lock prevents concurrent rotation attempts
 * - Old token is revoked and new token created atomically
 * - Validates tokenVersion to ensure device token is still valid
 * - Grace period (30s) allows retry for concurrent requests
 *
 * @param oldTokenValue - The current device token (opaque ps_dev_*)
 * @param metadata - Updated metadata for the new token
 * @param hashToken - Function to hash tokens
 * @param getTokenPrefix - Function to get token prefix for debugging
 * @param generateDeviceToken - Function to generate new opaque device token
 * @returns DeviceRotationResult with new token on success
 */
export async function atomicDeviceTokenRotation(
  oldTokenValue: string,
  metadata: {
    userAgent?: string;
    ipAddress?: string;
  },
  hashToken: (token: string) => string,
  getTokenPrefix: (token: string) => string,
  generateDeviceToken: () => string
): Promise<DeviceRotationResult> {
  const tokenHash = hashToken(oldTokenValue);

  return db.transaction(async (tx) => {
    // The person's row before the token's, the order sign-in takes them in: the insert below needs it too.
    await tx.execute(sql`
      SELECT 1 FROM users
      WHERE id = (SELECT "userId" FROM device_tokens WHERE "tokenHash" = ${tokenHash})
      FOR KEY SHARE
    `);

    // Lock the device token row (includes revoked tokens for grace period check)
    // IMPORTANT: Column names use camelCase to match Drizzle schema
    // Note: We get tokenVersion from device_tokens now (opaque token migration)
    // and validate it against user's current tokenVersion
    const lockResult = await tx.execute(sql`
      SELECT
        dt.id,
        dt."userId",
        dt."deviceId",
        dt.platform,
        dt."deviceName",
        dt."userAgent",
        dt."lastIpAddress",
        dt.location,
        dt."authenticatedAt",
        dt."authenticationAssurance",
        dt."expiresAt",
        dt."revokedAt",
        dt."revokedReason",
        dt."replacedByTokenId",
        dt."tokenVersion" as "deviceTokenVersion",
        u."tokenVersion" as "userTokenVersion"
      FROM device_tokens dt
      JOIN users u ON u.id = dt."userId"
      WHERE dt."tokenHash" = ${tokenHash}
      FOR UPDATE OF dt
    `);

    const row = lockResult.rows[0] as {
      id: string;
      userId: string;
      deviceId: string;
      platform: 'web' | 'desktop' | 'ios' | 'android';
      deviceName: string | null;
      userAgent: string | null;
      lastIpAddress: string | null;
      location: string | null;
      authenticatedAt: Date | null;
      authenticationAssurance: string | null;
      expiresAt: Date | null;
      revokedAt: Date | null;
      revokedReason: string | null;
      replacedByTokenId: string | null;
      deviceTokenVersion: number;
      userTokenVersion: number;
    } | undefined;

    if (!row) {
      return { success: false, error: 'Invalid or expired device token' };
    }

    // SECURITY: Validate tokenVersion against user's current version
    // Reject rotation if device token was issued with an old tokenVersion
    // (e.g., user did "logout all devices" since this token was created)
    if (row.deviceTokenVersion !== row.userTokenVersion) {
      return { success: false, error: 'Device token invalidated by security policy' };
    }

    // Check if already rotated (revoked with reason 'rotated')
    if (row.revokedAt && row.revokedReason === 'rotated') {
      // PostgreSQL returns timestamps without timezone suffix, so we need to
      // handle both Date objects (from Drizzle ORM) and strings (from raw SQL).
      const revokedAtDate = row.revokedAt instanceof Date
        ? row.revokedAt
        : new Date(String(row.revokedAt).replace(' ', 'T') + 'Z');
      const timeSinceRevoked = Date.now() - revokedAtDate.getTime();

      if (timeSinceRevoked < DEVICE_TOKEN_GRACE_PERIOD_MS && row.replacedByTokenId) {
        // GRACE PERIOD: Look up the replacement token
        const replacementResult = await tx.execute(sql`
          SELECT id, "deviceName", "userAgent", location
          FROM device_tokens
          WHERE id = ${row.replacedByTokenId}
            AND "revokedAt" IS NULL
        `);

        const replacement = replacementResult.rows[0] as {
          id: string;
          deviceName: string | null;
          userAgent: string | null;
          location: string | null;
        } | undefined;

        if (replacement) {
          // Return success but without a new token (client already has it from first request)
          return {
            success: true,
            deviceTokenId: replacement.id,
            userId: row.userId,
            deviceId: row.deviceId,
            platform: row.platform,
            deviceName: replacement.deviceName,
            userAgent: replacement.userAgent,
            location: replacement.location,
            gracePeriodRetry: true,
          };
        }
      }

      return { success: false, error: 'Device token already rotated' };
    }

    // Check if revoked for other reasons
    if (row.revokedAt) {
      return { success: false, error: 'Device token has been revoked' };
    }

    // Check if token is expired
    if (row.expiresAt && new Date(row.expiresAt) < new Date()) {
      return { success: false, error: 'Device token has expired' };
    }

    // Generate new opaque token (ps_dev_*)
    const newToken = generateDeviceToken();
    const newTokenHash = hashToken(newToken);
    const newTokenPrefix = getTokenPrefix(newToken);

    // Calculate new expiration (90 days from now)
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 90);

    // IMPORTANT: Revoke old token FIRST to clear the unique constraint
    // (device_tokens_active_device_idx prevents multiple active tokens per device)
    const newId = createId();
    await tx.execute(sql`
      UPDATE device_tokens
      SET "revokedAt" = NOW(), "revokedReason" = 'rotated', "replacedByTokenId" = ${newId}
      WHERE id = ${row.id}
    `);

    // Then insert new token (now safe - old token is revoked)
    await tx.execute(sql`
      INSERT INTO device_tokens (
        id,
        "userId",
        "deviceId",
        platform,
        "tokenHash",
        "tokenPrefix",
        "tokenVersion",
        "expiresAt",
        "deviceName",
        "userAgent",
        "ipAddress",
        "lastIpAddress",
        location,
        "authenticatedAt",
        "authenticationAssurance",
        "trustScore",
        "suspiciousActivityCount",
        "createdAt"
      ) VALUES (
        ${newId},
        ${row.userId},
        ${row.deviceId},
        ${row.platform},
        ${newTokenHash},
        ${newTokenPrefix},
        ${row.userTokenVersion},
        ${expiresAt},
        ${row.deviceName},
        ${metadata.userAgent || row.userAgent},
        ${metadata.ipAddress || row.lastIpAddress},
        ${metadata.ipAddress || row.lastIpAddress},
        ${row.location},
        ${row.authenticatedAt},
        ${row.authenticationAssurance},
        1.0,
        0,
        NOW()
      )
    `);

    return {
      success: true,
      newToken,
      newTokenHash,
      newTokenPrefix,
      deviceTokenId: newId,
      userId: row.userId,
      deviceId: row.deviceId,
      platform: row.platform,
      deviceName: row.deviceName,
      userAgent: metadata.userAgent || row.userAgent,
      location: row.location,
    };
  });
}

/**
 * Whether this is one of the two refusals below. By name: the thrower and the one who asks may each have loaded this
 * module, and then `instanceof` misses.
 */
export function isDeviceTokenRefusal(error: unknown, name: 'CallingSessionEndedError' | 'DeviceIdInUseError'): boolean {
  return error instanceof Error && error.name === name;
}

/** The session a device token was asked for with has ended; no token was issued. */
export class CallingSessionEndedError extends Error {
  constructor() {
    super('The calling session has ended');
    this.name = 'CallingSessionEndedError';
  }
}

/** The calling session stands on another device, and the id it asks for is in use; no token was issued. */
export class DeviceIdInUseError extends Error {
  constructor() {
    super('The device id is in use');
    this.name = 'DeviceIdInUseError';
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Which device a session that asks for a browser's token gets one for. A session that names a device never gets a
 * token for another one that is in use: an id is no secret, and proves nothing about who asks.
 *
 * - It names no device: the one asked for.
 * - It names one, and the browser asks for another as its storage was cleared: the one named. The caller tells the
 *   browser, which goes on under that id, so no row is left behind.
 * - It names a desktop or phone, as an emailed link asked for there was opened in this browser: the one asked for,
 *   while nothing uses it. The browser must not become that other device.
 *
 * Call with the person's row locked.
 */
async function deviceForSession(tx: Tx, { userId, sessionId, asked, isSharedDeviceId }: {
  userId: string;
  sessionId: string;
  asked: string;
  isSharedDeviceId: (deviceId: string | null) => boolean;
}): Promise<string> {
  const { rows } = await tx.execute(sql`SELECT device_id FROM sessions WHERE id = ${sessionId} AND user_id = ${userId}`);
  const named = (rows[0]?.device_id ?? null) as string | null;
  if (named === null || named === asked || isSharedDeviceId(named)) return asked;

  const isUsed = async (deviceId: string, by: 'native' | 'anything') => {
    const found = await tx.execute(sql`
      SELECT 1 FROM device_tokens
      WHERE "userId" = ${userId} AND "deviceId" = ${deviceId} AND "revokedAt" IS NULL
        AND (${by === 'anything'} OR platform <> 'web')
      UNION ALL
      SELECT 1 FROM sessions
      WHERE ${by === 'anything'} AND user_id = ${userId} AND device_id = ${deviceId}
        AND revoked_at IS NULL AND expires_at > ${new Date().toISOString()}
      LIMIT 1
    `);
    return found.rows.length > 0;
  };
  if (!(await isUsed(named, 'native'))) return named;
  if (await isUsed(asked, 'anything')) throw new DeviceIdInUseError();
  return asked;
}

/**
 * Atomically validate an existing device token or create a new one.
 *
 * SECURITY FEATURES:
 * - FOR UPDATE lock on user prevents concurrent token creation
 * - Prevents duplicate device tokens for same user/device/platform
 * - Handles token regeneration for existing records safely
 * - Opaque tokens (ps_dev_*) - no embedded claims, DB is source of truth
 *
 * @param params - Token validation/creation parameters
 * @param hashToken - Function to hash tokens
 * @param getTokenPrefix - Function to get token prefix
 * @param generateDeviceToken - Function to generate opaque device token
 * @param validateOpaqueToken - Function to validate opaque token format
 * @returns AtomicDeviceTokenResult with token info
 */
export async function atomicValidateOrCreateDeviceToken(params: {
  authenticatedAt?: Date | null;
  authenticationAssurance?: 'single_factor' | 'user_verified_passkey' | null;
  providedDeviceToken: string | null | undefined;
  userId: string;
  deviceId: string;
  platform: 'web' | 'desktop' | 'ios' | 'android';
  tokenVersion: number;
  deviceName?: string;
  userAgent?: string;
  ipAddress?: string;
  /**
   * When given, the token is issued only if this session is still live as the transaction commits, and with the
   * person's `tokenVersion` as it is then: the one passed in may be older than a sign-out of all others. It is for the device
   * `deviceForSession` says. A session that names no device yet gets that one, so signing the device out ends it. A
   * provided token that is still good is kept as it is.
   */
  callingSessionId?: string;
}, utilities: {
  hashToken: (token: string) => string;
  getTokenPrefix: (token: string) => string;
  generateDeviceToken: () => string;
  validateOpaqueToken: (token: string) => boolean;
  isSharedDeviceId: (deviceId: string | null) => boolean;
}): Promise<AtomicDeviceTokenResult> {
  const {
    providedDeviceToken,
    userId,
    platform,
    deviceName,
    userAgent,
    ipAddress,
    callingSessionId,
  } = params;

  const { hashToken, getTokenPrefix, generateDeviceToken, validateOpaqueToken, isSharedDeviceId } = utilities;

  const issue = async (tx: Tx): Promise<AtomicDeviceTokenResult> => {
    // Lock user row to serialize device token creation per user
    // This prevents race conditions where two requests create duplicate tokens.
    // Before any token row, on every path: a session stored for a device takes them in this order too.
    const person = await tx.execute(sql`
      SELECT "tokenVersion" FROM users WHERE id = ${userId} FOR UPDATE
    `);
    if (callingSessionId && person.rows.length === 0) throw new CallingSessionEndedError();
    const tokenVersion = callingSessionId ? Number(person.rows[0].tokenVersion) : params.tokenVersion;

    // If a device token was provided, try to validate it first
    if (providedDeviceToken && (!params.authenticatedAt || callingSessionId)) {
      // Validate opaque token format (ps_dev_*)
      if (validateOpaqueToken(providedDeviceToken)) {
        // Token format is valid, check DB record with lock
        const tokenHash = hashToken(providedDeviceToken);

        const existingResult = await tx.execute(sql`
          SELECT id, "expiresAt", "userId", "deviceId", platform, "tokenVersion"
          FROM device_tokens
          WHERE "tokenHash" = ${tokenHash}
            AND "revokedAt" IS NULL
          FOR UPDATE
        `);

        const existing = existingResult.rows[0] as {
          id: string;
          expiresAt: Date | null;
          userId: string;
          deviceId: string;
          platform: string;
          tokenVersion: number;
        } | undefined;

        // SECURITY: Validate DB record matches expected claims
        if (existing &&
            existing.userId === userId &&
            existing.deviceId === params.deviceId &&
            existing.platform === platform &&
            existing.tokenVersion === tokenVersion && // Enforce tokenVersion
            (!existing.expiresAt || new Date(existing.expiresAt) > new Date())) {
          // Valid token, update activity and return
          await tx.execute(sql`UPDATE device_tokens SET "lastUsedAt" = NOW(), "lastIpAddress" = COALESCE(${ipAddress || null}, "lastIpAddress") WHERE id = ${existing.id}`);

          return {
            deviceToken: providedDeviceToken,
            deviceTokenRecordId: existing.id,
            deviceId: existing.deviceId,
            isNew: false,
          };
        }
      }
    }

    const deviceId = callingSessionId
      ? await deviceForSession(tx, { userId, sessionId: callingSessionId, asked: params.deviceId, isSharedDeviceId })
      : params.deviceId;

    // Check for existing active token for this device (with lock held)
    const existingActiveResult = await tx.execute(sql`
      SELECT id, "tokenHash"
      FROM device_tokens
      WHERE "userId" = ${userId}
        AND "deviceId" = ${deviceId}
        AND platform = ${platform}
        AND "revokedAt" IS NULL
        AND "expiresAt" > NOW()
      FOR UPDATE
    `);

    const existingActive = existingActiveResult.rows[0] as {
      id: string;
      tokenHash: string;
    } | undefined;

    if (existingActive) {
      // Regenerate opaque token for existing record (DB stores hash, not plaintext)
      // This maintains the same record ID but issues a fresh opaque token
      const regeneratedToken = generateDeviceToken();
      const newTokenHash = hashToken(regeneratedToken);
      const newTokenPrefix = getTokenPrefix(regeneratedToken);
      // Refresh expiresAt (90 days from now)
      const refreshedExpiresAt = new Date();
      refreshedExpiresAt.setDate(refreshedExpiresAt.getDate() + 90);

      // Update hash, tokenVersion, and expiration
      await tx.execute(sql`UPDATE device_tokens SET "authenticatedAt" = ${params.authenticatedAt?.toISOString() ?? null}, "authenticationAssurance" = ${params.authenticationAssurance ?? null}, "tokenHash" = ${newTokenHash}, "tokenPrefix" = ${newTokenPrefix}, "tokenVersion" = ${tokenVersion}, "expiresAt" = ${refreshedExpiresAt}, "lastUsedAt" = NOW(), "lastIpAddress" = COALESCE(${ipAddress || null}, "lastIpAddress") WHERE id = ${existingActive.id}`);

      return {
        deviceToken: regeneratedToken,
        deviceTokenRecordId: existingActive.id,
        deviceId,
        isNew: false,
      };
    }

    // Revoke any expired tokens that would block creation (unique constraint)
    await tx.execute(sql`
      UPDATE device_tokens
      SET "revokedAt" = NOW(), "revokedReason" = 'expired'
      WHERE "userId" = ${userId}
        AND "deviceId" = ${deviceId}
        AND platform = ${platform}
        AND "revokedAt" IS NULL
        AND "expiresAt" <= NOW()
    `);

    // Create new opaque token (safe - we hold user lock)
    const newToken = generateDeviceToken();
    const newTokenHash = hashToken(newToken);
    const newTokenPrefix = getTokenPrefix(newToken);

    // Calculate expiration (90 days)
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 90);

    const newId = createId();
    await tx.execute(sql`
      INSERT INTO device_tokens (
        id,
        "userId",
        "deviceId",
        platform,
        "tokenHash",
        "tokenPrefix",
        "tokenVersion",
        "expiresAt",
        "deviceName",
        "userAgent",
        "ipAddress",
        "lastIpAddress",
        "authenticatedAt",
        "authenticationAssurance",
        "trustScore",
        "suspiciousActivityCount",
        "createdAt"
      ) VALUES (
        ${newId},
        ${userId},
        ${deviceId},
        ${platform},
        ${newTokenHash},
        ${newTokenPrefix},
        ${tokenVersion},
        ${expiresAt},
        ${deviceName || null},
        ${userAgent || null},
        ${ipAddress || null},
        ${ipAddress || null},
        ${params.authenticatedAt?.toISOString() ?? null},
        ${params.authenticationAssurance ?? null},
        1.0,
        0,
        NOW()
      )
    `);

    return {
      deviceToken: newToken,
      deviceTokenRecordId: newId,
      deviceId,
      isNew: true,
    };
  };

  return db.transaction(async (tx) => {
    const issued = await issue(tx);
    if (callingSessionId) {
      // After the token's row, the order signing out takes them in. Throwing undoes the token.
      const { rows } = await tx.execute(sql`
        SELECT device_id FROM sessions
        WHERE id = ${callingSessionId}
          AND user_id = ${userId}
          AND revoked_at IS NULL
          AND expires_at > ${new Date().toISOString()}
          AND token_version = (SELECT "tokenVersion" FROM users WHERE id = ${userId})
        FOR UPDATE
      `);
      if (rows.length === 0) throw new CallingSessionEndedError();
      const named = rows[0].device_id as string | null;
      if (named === null || (named !== issued.deviceId && isSharedDeviceId(named))) {
        // With the socket tokens already made from it (`insertSessionFrom`), which carry its device too.
        await tx.execute(sql`
          UPDATE sessions SET device_id = ${issued.deviceId}
          WHERE user_id = ${userId}
            AND device_id IS NOT DISTINCT FROM ${named}
            AND (id = ${callingSessionId} OR (resource_type = 'session' AND resource_id = ${callingSessionId}))
        `);
      }
    }
    return issued;
  });
}
