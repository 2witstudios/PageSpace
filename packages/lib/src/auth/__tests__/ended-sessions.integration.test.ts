/**
 * Which sessions count as ended for a connection made from them, against REAL Postgres.
 *
 * Runs in CI (the Unit Tests job provides Postgres). Locally:
 *     DATABASE_URL=... bun run --filter '@pagespace/lib' test -- src/auth/__tests__/ended-sessions.integration.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { deviceTokens, users } from '@pagespace/db/schema/auth';
import { sessions } from '@pagespace/db/schema/sessions';
import { createDeviceTokenRecord, signOutDevice } from '../device-auth-utils';
import { findEndedSessions, heldSessionOf, type HeldSession } from '../ended-sessions';
import { sessionService } from '../session-service';
import { suspendUser } from '../suspend-user';
import { hashToken } from '../token-utils';

const DAY = 24 * 60 * 60 * 1000;
const userIds: string[] = [];
const kicked: unknown[] = [];
let userId: string;

const person = async () => {
  const id = createId();
  userIds.push(id);
  await db.insert(users).values({ id, email: `ended-${id}@test.local`, name: 'Ended', updatedAt: new Date() });
  return id;
};

beforeEach(async () => {
  kicked.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    kicked.push(JSON.parse(init.body));
    return new Response('{}');
  }));
  userId = await person();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await db.delete(users).where(inArray(users.id, userIds.splice(0)));
});

const signIn = async (deviceId?: string, owner = userId) => {
  const token = await sessionService.createSession({ userId: owner, authentication: null, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId });
  return { token, held: heldSessionOf((await sessionService.validateSession(token))!) };
};
const isEnded = async (held: HeldSession) => (await findEndedSessions([held])).has(held.sessionId);
/** What a refresh does to the session it replaces, once the grace time is over. */
const runOut = (token: string) => db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(sessions.tokenHash, hashToken(token)));
const cleanUp = (held: HeldSession) => db.delete(sessions).where(eq(sessions.id, held.sessionId));

describe('findEndedSessions', () => {
  it('asks nothing of nobody', async () => {
    expect(await findEndedSessions([])).toEqual(new Set());
  });

  it('names the revoked one and leaves the other of the same person', async () => {
    const [here, elsewhere] = [await signIn(createId()), await signIn(createId())];
    await sessionService.revokeSession(here.token, 'logout');
    expect(await findEndedSessions([here.held, elsewhere.held])).toEqual(new Set([here.held.sessionId]));
  });

  it('follows a socket token to the session it was made from', async () => {
    const { token, held } = await signIn(createId());
    const socketToken = (await sessionService.createSessionFrom({ userId, authentication: null, type: 'socket', scopes: [], expiresInMs: DAY }, held.sessionId))!;
    const socket = heldSessionOf((await sessionService.validateSession(socketToken))!);
    expect(socket).toEqual(held);
    await runOut(socketToken);
    expect(await isEnded(socket)).toBe(false);
    await sessionService.revokeSession(token, 'logout');
    expect(await isEnded(socket)).toBe(true);
  });

  it('names every session of a person who was suspended or whose tokens were all called in', async () => {
    const [suspended, calledIn] = [await signIn(createId()), await signIn(createId(), await person())];
    await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, suspended.held.userId));
    await db.update(users).set({ tokenVersion: 1 }).where(eq(users.id, calledIn.held.userId));
    expect(await findEndedSessions([suspended.held, calledIn.held])).toEqual(new Set([suspended.held.sessionId, calledIn.held.sessionId]));
  });

  it('names every session of a deleted account', async () => {
    const { held } = await signIn(createId());
    await db.delete(users).where(eq(users.id, userId));
    expect(await isEnded(held)).toBe(true);
  });

  it('keeps one that ran out while its device holds a newer one, also after clean-up', async () => {
    const deviceId = createId();
    const old = await signIn(deviceId);
    const newer = await signIn(deviceId);
    await runOut(old.token);
    expect(await isEnded(old.held)).toBe(false);
    await cleanUp(old.held);
    expect(await isEnded(old.held)).toBe(false);
    await sessionService.revokeSession(newer.token, 'logout');
    expect(await isEnded(old.held)).toBe(true);
  });

  it('looks at every one of more sessions than one query names', async () => {
    const { token, held } = await signIn(createId());
    const last = await signIn(createId());
    await sessionService.revokeSession(token, 'logout');
    const gone = Array.from({ length: 1000 }, () => ({ sessionId: createId(), userId, deviceId: createId() }));
    const ended = await findEndedSessions([last.held, ...gone, held]);
    expect(ended).toEqual(new Set([...gone.map(({ sessionId }) => sessionId), held.sessionId]));
  });

  it('names one that ran out with nothing newer on its own device', async () => {
    const deviceId = createId();
    const old = await signIn(deviceId);
    await runOut(old.token);
    await signIn(createId());
    await signIn(deviceId, await person());
    expect(await isEnded(old.held)).toBe(true);
  });

  it.each([undefined, 'unknown'])('names one that ran out where the device is not known (%s)', async (deviceId) => {
    const old = await signIn(deviceId);
    await signIn(deviceId);
    await runOut(old.token);
    expect(await isEnded(old.held)).toBe(true);
  });
});

describe('what ends sessions asks for their connections to be closed', () => {
  const ASKED = { userId: expect.any(String), reason: 'session_revoked' };
  const asked = () => vi.waitFor(() => expect(kicked).toEqual([{ ...ASKED, userId }]));

  it('signing out a device', async () => {
    const deviceId = createId();
    const { token } = await createDeviceTokenRecord(userId, deviceId, 'web', 0, { authentication: null });
    const { held } = await signIn(deviceId);
    await signOutDevice({ deviceToken: token });
    await asked();
    expect(await isEnded(held)).toBe(true);
  });

  it('suspending an account', async () => {
    const { held } = await signIn();
    await suspendUser({ userId, reason: 'test' });
    await asked();
    expect(await isEnded(held)).toBe(true);
  });

  it('but not for a device that still has to sign itself out, or a sign-out that ended nothing', async () => {
    const deviceId = createId();
    await createDeviceTokenRecord(userId, deviceId, 'web', 0, { authentication: null });
    await signOutDevice({ userId, deviceId }, { keepConnections: true });
    await signOutDevice({ deviceToken: 'ps_dev_nobody' });
    expect(await db.select().from(deviceTokens).where(eq(deviceTokens.deviceId, deviceId))).toMatchObject([{ revokedReason: 'logout' }]);
    expect(kicked).toEqual([]);
  });
});
