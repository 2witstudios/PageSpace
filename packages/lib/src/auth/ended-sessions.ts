/**
 * Which of the sessions that open connections were made from have ended. Read-only.
 *
 * A session that was signed out or revoked has ended, and so has one whose person was suspended or had their
 * `tokenVersion` raised: those only revoke the row at its next use. One that ran out has not, while its device holds
 * a newer one: a refresh lets the session it replaces run out, and clean-up then deletes that row.
 */
import { db } from '@pagespace/db/db';
import { and, eq, gt, inArray, isNull } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { sessions } from '@pagespace/db/schema/sessions';
import { CALLING_SESSION_RESOURCE } from './session-repository';
import type { SessionClaims } from './session-service';
import { isSharedDeviceId } from './token-lifecycle-policy';

/** What a connection keeps of the session it was made from. */
export interface HeldSession {
  sessionId: string;
  userId: string;
  deviceId?: string;
}

/** The session a connection stands on: for a socket token, the one it was made from. */
export function heldSessionOf(claims: SessionClaims): HeldSession {
  const callingSessionId = claims.resourceType === CALLING_SESSION_RESOURCE ? claims.resourceId : undefined;
  return { sessionId: callingSessionId ?? claims.sessionId, userId: claims.userId, deviceId: claims.deviceId };
}

const deviceKey = (userId: string, deviceId: string) => JSON.stringify([userId, deviceId]);

/** How many sessions one query names. */
const BATCH_SIZE = 500;

/** Answers the ids of the ended ones. */
export async function findEndedSessions(held: readonly HeldSession[]): Promise<Set<string>> {
  const ended = new Set<string>();
  for (let start = 0; start < held.length; start += BATCH_SIZE) {
    for (const sessionId of await findEndedInBatch(held.slice(start, start + BATCH_SIZE))) ended.add(sessionId);
  }
  return ended;
}

async function findEndedInBatch(held: readonly HeldSession[]): Promise<Set<string>> {
  const ended = new Set<string>();
  const now = new Date();

  const rows = await db
    .select({
      id: sessions.id,
      revokedAt: sessions.revokedAt,
      expiresAt: sessions.expiresAt,
      tokenVersion: sessions.tokenVersion,
      userTokenVersion: users.tokenVersion,
      suspendedAt: users.suspendedAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(inArray(sessions.id, [...new Set(held.map(({ sessionId }) => sessionId))]));
  const byId = new Map(rows.map((row) => [row.id, row]));

  const ranOut: HeldSession[] = [];
  for (const session of held) {
    const row = byId.get(session.sessionId);
    if (row && (row.revokedAt || row.suspendedAt || row.tokenVersion !== row.userTokenVersion)) ended.add(session.sessionId);
    else if (!row || row.expiresAt.getTime() <= now.getTime()) ranOut.push(session);
  }
  if (ranOut.length === 0) return ended;

  const onOwnDevice = ranOut.filter(({ deviceId }) => !isSharedDeviceId(deviceId));
  const deviceIds = [...new Set(onOwnDevice.flatMap(({ deviceId }) => deviceId ?? []))];
  const live = deviceIds.length === 0 ? [] : await db
    .select({ userId: sessions.userId, deviceId: sessions.deviceId })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(
      // The person too: the index on devices starts with them.
      inArray(sessions.userId, [...new Set(onOwnDevice.map(({ userId }) => userId))]),
      inArray(sessions.deviceId, deviceIds),
      eq(sessions.type, 'user'),
      isNull(sessions.revokedAt),
      gt(sessions.expiresAt, now),
      eq(sessions.tokenVersion, users.tokenVersion),
      isNull(users.suspendedAt),
    ));
  const liveDevices = new Set(live.flatMap(({ userId, deviceId }) => (deviceId ? [deviceKey(userId, deviceId)] : [])));
  for (const { sessionId, userId, deviceId } of ranOut) {
    if (!deviceId || !liveDevices.has(deviceKey(userId, deviceId))) ended.add(sessionId);
  }
  return ended;
}
