/**
 * Signing a device out and refreshing its session at the same moment, against REAL Postgres: the two
 * take turns on the device token's row, and that is a property of the database, not of a fake.
 * Whichever comes first, no usable token and no live session of the device is left.
 *
 * Runs in CI (the Unit Tests job provides Postgres). Locally:
 *     DATABASE_URL=... bun run --filter '@pagespace/lib' test -- src/auth/__tests__/device-sign-out.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, isNull, sql } from '@pagespace/db/operators';
import { deviceTokens, users } from '@pagespace/db/schema/auth';
import { sessions } from '@pagespace/db/schema/sessions';
import { atomicDeviceTokenRotation, CallingSessionEndedError, DeviceIdInUseError } from '@pagespace/db/transactions/auth-transactions';
import { createDeviceTokenRecord, generateDeviceToken, signOutDevice, validateOrCreateDeviceToken } from '../device-auth-utils';
import { reauthenticateSession } from '../reauthentication';
import { sessionRepository } from '../session-repository';
import { sessionService } from '../session-service';
import { getTokenPrefix, hashToken } from '../token-utils';

const userId = createId();
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  await db.insert(users).values({ id: userId, email: `device-sign-out-${userId}@test.local`, name: 'Device', updatedAt: new Date() });
});
afterAll(async () => {
  await db.delete(users).where(eq(users.id, userId));
});

const device = async (platform: 'web' | 'ios' = 'ios', deviceId: string = createId()) => {
  return { deviceId, ...(await createDeviceTokenRecord(userId, deviceId, platform, 0, { authentication: null })) };
};
const refresh = (deviceId: string, tokenId: string) =>
  sessionService.createSessionForDevice({ authentication: null, userId, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId }, tokenId);
const rotate = (token: string) => atomicDeviceTokenRotation(token, {}, hashToken, getTokenPrefix, generateDeviceToken);
/** What is still good on the device: neither a token nor a session may be, once it is signed out. */
const live = async (deviceId: string) => ({
  tokens: (await db.select().from(deviceTokens).where(and(eq(deviceTokens.deviceId, deviceId), isNull(deviceTokens.revokedAt)))).length,
  sessions: (await db.select().from(sessions).where(and(eq(sessions.deviceId, deviceId), isNull(sessions.revokedAt)))).length,
});
const NOTHING = { tokens: 0, sessions: 0 };

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Resolves once another connection is seen waiting for this transaction. */
async function isWaitedFor(tx: Tx): Promise<void> {
  const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`);
  const pid = Number(rows[0].pid);
  await expect.poll(async () => {
    const blocked = await db.execute(sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
    return Number(blocked.rows[0].n);
  }, { timeout: 5_000 }).toBeGreaterThan(0);
}

/** Runs `second` while `first` has not committed; resolves once `second` is seen waiting for it. */
async function whileOpen<T>(first: (tx: Tx) => Promise<unknown>, second: () => Promise<T>): Promise<T> {
  let waiting!: Promise<T>;
  await db.transaction(async (tx) => {
    await first(tx);
    waiting = second();
    waiting.catch(() => undefined);
    await isWaitedFor(tx);
  });
  return waiting;
}

/** `whileOpen`, with `first` holding the token's row. */
const whileHolding = <T>(tokenId: string, first: (tx: Tx) => Promise<unknown>, second: () => Promise<T>): Promise<T> =>
  whileOpen(async (tx) => {
    await tx.select().from(deviceTokens).where(eq(deviceTokens.id, tokenId)).for('update');
    await first(tx);
  }, second);

describe('a device signed out while its session is refreshed', () => {
  it('makes no session when signing out came first', async () => {
    const { deviceId, id } = await device();
    const session = await whileHolding(
      id,
      (tx) => tx.update(deviceTokens).set({ revokedAt: new Date(), revokedReason: 'logout' }).where(eq(deviceTokens.id, id)),
      () => refresh(deviceId, id),
    );
    expect(session).toBeNull();
    expect(await live(deviceId)).toEqual(NOTHING);
  });

  it.each(['by its token', 'by its id'])('ends the session when the refresh came first (signed out %s)', async (how) => {
    const { deviceId, id, token } = await device();
    const ended = await whileHolding(
      id,
      (tx) => tx.insert(sessions).values({ tokenHash: createId(), tokenPrefix: 'ps_sess', userId, deviceId, type: 'user', tokenVersion: 0, expiresAt: new Date(Date.now() + DAY) }),
      () => signOutDevice(how === 'by its token' ? { deviceToken: token } : { userId, deviceId }),
    );
    expect(ended).toEqual({ tokens: 1, sessions: 1 });
    expect(await live(deviceId)).toEqual(NOTHING);
  });

  it('leaves nothing in either order when both really run at once', async () => {
    for (let i = 0; i < 10; i++) {
      const { deviceId, id, token } = await device();
      await Promise.all([refresh(deviceId, id), signOutDevice({ deviceToken: token })]);
      expect(await live(deviceId)).toEqual(NOTHING);
    }
  });

  it('follows a token the refresh has just replaced', async () => {
    const { deviceId, token } = await device();
    const rotation = await rotate(token);
    expect(await refresh(deviceId, rotation.deviceTokenId!)).toMatch(/^ps_sess_/);
    expect(await signOutDevice({ deviceToken: token })).toEqual({ tokens: 1, sessions: 1 });
    expect(await live(deviceId)).toEqual(NOTHING);
  });

  it('catches the replacement of a rotation that was still running', async () => {
    for (let i = 0; i < 10; i++) {
      const { deviceId, token } = await device();
      await Promise.all([rotate(token), signOutDevice(i % 2 ? { userId, deviceId } : { deviceToken: token })]);
      expect(await live(deviceId)).toEqual(NOTHING);
    }
  });

  it('gives a token replaced long ago, or already signed out, no say over the device', async () => {
    const { deviceId, token } = await device();
    const rotation = await rotate(token);
    await db.update(deviceTokens).set({ revokedAt: new Date(Date.now() - DAY) }).where(eq(deviceTokens.tokenHash, hashToken(token)));
    expect(await signOutDevice({ deviceToken: token })).toEqual(NOTHING);
    expect((await live(deviceId)).tokens).toBe(1);

    await signOutDevice({ deviceToken: rotation.newToken! });
    await createDeviceTokenRecord(userId, deviceId, 'ios', 0, { authentication: null });
    expect(await signOutDevice({ deviceToken: rotation.newToken! })).toEqual(NOTHING);
    expect((await live(deviceId)).tokens).toBe(1);
  });

  it('signs out by the row of its token, also one a refresh has just replaced, and not by one signed out before', async () => {
    const { deviceId, id, token } = await device();
    const rotation = await rotate(token);
    await refresh(deviceId, rotation.deviceTokenId!);
    expect(await signOutDevice({ deviceTokenId: id })).toEqual({ tokens: 1, sessions: 1 });
    expect(await live(deviceId)).toEqual(NOTHING);

    await createDeviceTokenRecord(userId, deviceId, 'ios', 0, { authentication: null });
    expect(await signOutDevice({ deviceTokenId: rotation.deviceTokenId! })).toEqual(NOTHING);
    expect((await live(deviceId)).tokens).toBe(1);
  });

  it('touches no other device, and only the platform named', async () => {
    const phone = await device('ios');
    const browser = await device('web');
    await createDeviceTokenRecord(userId, phone.deviceId, 'web', 0, { authentication: null });
    await refresh(browser.deviceId, browser.id);
    expect((await signOutDevice({ userId, deviceId: phone.deviceId, platform: 'ios' })).tokens).toBe(1);
    expect(await live(phone.deviceId)).toEqual({ tokens: 1, sessions: 0 });
    expect((await signOutDevice({ userId, deviceId: phone.deviceId })).tokens).toBe(1);
    expect(await live(browser.deviceId)).toEqual({ tokens: 1, sessions: 1 });
  });

  it.each(['unknown', '', ' ', 'server-side-render'])('ends only the token held where the id is one that devices share (%j)', async (shared) => {
    const session = () => sessionService.createSession({ authentication: null, userId, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId: shared });
    const phone = await device('ios', shared);
    const browser = await device('web', shared);
    await Promise.all([session(), session()]);

    expect(await signOutDevice({ userId, deviceId: shared })).toEqual(NOTHING);
    expect(await signOutDevice({ userId, deviceId: shared, platform: 'ios' })).toEqual(NOTHING);
    expect(await live(shared)).toEqual({ tokens: 2, sessions: 2 });

    const rotation = await rotate(phone.token);
    expect(await signOutDevice({ deviceToken: phone.token })).toEqual({ tokens: 1, sessions: 0 });
    expect(await sessionService.createSessionForDevice({ authentication: null, userId, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId: shared }, rotation.deviceTokenId!)).toBeNull();
    expect(await live(shared)).toEqual({ tokens: 1, sessions: 2 });

    expect(await signOutDevice({ deviceToken: browser.token })).toEqual({ tokens: 1, sessions: 0 });
    expect(await live(shared)).toEqual({ tokens: 0, sessions: 2 });
  });

  it('refuses a token that has expired or belongs to an earlier sign-out everywhere', async () => {
    const expired = await device();
    await db.update(deviceTokens).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(deviceTokens.id, expired.id));
    expect(await refresh(expired.deviceId, expired.id)).toBeNull();
    const old = await device();
    await db.update(deviceTokens).set({ tokenVersion: 7 }).where(eq(deviceTokens.id, old.id));
    expect(await refresh(old.deviceId, old.id)).toBeNull();
  });
});

const signIn = async (deviceId?: string) => {
  const token = await sessionService.createSession({ authentication: null, userId, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId });
  return (await sessionService.validateSession(token))!.sessionId;
};
const socketToken = (sessionId: string, type: 'mcp' | 'socket' = 'mcp') =>
  sessionService.createSessionFrom({ authentication: null, userId, type, scopes: ['mcp:ws'], expiresInMs: DAY }, sessionId);
const isUsable = async (token: string | null) => token !== null && (await sessionService.validateSession(token)) !== null;

describe('a socket token made from a session', () => {
  it.each(['mcp', 'socket'] as const)('ends with the device (%s)', async (type) => {
    const { deviceId, token } = await device();
    const socket = await socketToken(await signIn(deviceId), type);
    expect(await isUsable(socket)).toBe(true);
    await signOutDevice({ deviceToken: token });
    expect(await isUsable(socket)).toBe(false);
    expect(await live(deviceId)).toEqual(NOTHING);
  });

  it('is not made once signing out came first', async () => {
    const { deviceId } = await device();
    const sessionId = await signIn(deviceId);
    const socket = await whileOpen(
      (tx) => tx.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sessionId)),
      () => socketToken(sessionId),
    );
    expect(socket).toBeNull();
    expect(await live(deviceId)).toEqual({ tokens: 1, sessions: 0 });
  });

  it('ends too when it was just being made as the device signed out', async () => {
    const { deviceId, token } = await device();
    const sessionId = await signIn(deviceId);
    await whileOpen(
      async (tx) => {
        await tx.select().from(sessions).where(eq(sessions.id, sessionId)).for('share');
        await tx.insert(sessions).values({ tokenHash: createId(), tokenPrefix: 'ps_mcp', userId, deviceId, type: 'mcp', tokenVersion: 0, expiresAt: new Date(Date.now() + DAY) });
      },
      () => signOutDevice({ deviceToken: token }),
    );
    expect(await live(deviceId)).toEqual(NOTHING);
  });

  it('leaves nothing in either order when both really run at once', async () => {
    for (let i = 0; i < 10; i++) {
      const { deviceId, token } = await device();
      const sessionId = await signIn(deviceId);
      await Promise.all([socketToken(sessionId), signOutDevice({ deviceToken: token })]);
      expect(await live(deviceId)).toEqual(NOTHING);
    }
  });

  it.each([undefined, 'unknown'])('ends with the session it was made from where that names no single device (%s)', async (deviceId) => {
    const sessionId = await signIn(deviceId);
    const other = await signIn(deviceId);
    const [socket, others] = [await socketToken(sessionId), await socketToken(other)];
    await sessionService.revokeSessionsFrom(sessionId, 'logout');
    expect(await isUsable(socket)).toBe(false);
    expect(await isUsable(others)).toBe(true);
  });

  it('is refused for an expired session, and for another person\'s', async () => {
    const sessionId = await signIn();
    expect(await sessionRepository.insertSessionFrom({ tokenHash: createId(), tokenPrefix: 'ps_mcp', userId: createId(), type: 'mcp', tokenVersion: 0, expiresAt: new Date(Date.now() + DAY) }, sessionId)).toBe(false);
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(sessions.id, sessionId));
    expect(await socketToken(sessionId)).toBeNull();
  });
});

describe('a device registered from a session', () => {
  const register = (deviceId: string, callingSessionId: string) => validateOrCreateDeviceToken({
    providedDeviceToken: null, authentication: null, userId, deviceId, platform: 'web', tokenVersion: 0, callingSessionId,
  });

  it('gets no token when signing out came first, and an existing one stays as it was', async () => {
    const { deviceId, id } = await device('web');
    const sessionId = await signIn(deviceId);
    const before = await db.select().from(deviceTokens).where(eq(deviceTokens.id, id));
    await expect(whileOpen(
      (tx) => tx.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sessionId)),
      () => register(deviceId, sessionId),
    )).rejects.toBeInstanceOf(CallingSessionEndedError);
    expect(await db.select().from(deviceTokens).where(eq(deviceTokens.id, id))).toEqual(before);

    const fresh = createId();
    await expect(register(fresh, sessionId)).rejects.toBeInstanceOf(CallingSessionEndedError);
    expect(await live(fresh)).toEqual(NOTHING);
  });

  it('gives a session that named no device, and its socket tokens, that device: signing it out ends them', async () => {
    const deviceId = createId();
    const sessionId = await signIn();
    const [socket, other] = [await socketToken(sessionId), await signIn()];
    await register(deviceId, sessionId);
    expect(await live(deviceId)).toEqual({ tokens: 1, sessions: 2 });
    await signOutDevice({ userId, deviceId });
    expect(await live(deviceId)).toEqual(NOTHING);
    expect(await isUsable(socket)).toBe(false);
    expect(await db.select().from(sessions).where(eq(sessions.id, other))).toMatchObject([{ deviceId: null, revokedAt: null }]);
  });

  it('registers the device a session already names instead of another one, leaving no row for that', async () => {
    const { deviceId, id } = await device('web');
    const [asked, sessionId] = [createId(), await signIn(deviceId)];
    expect(await register(asked, sessionId)).toMatchObject({ deviceId, deviceTokenRecordId: id });
    expect(await live(deviceId)).toEqual({ tokens: 1, sessions: 1 });
    expect(await live(asked)).toEqual(NOTHING);
  });

  it('waiting behind a sign-out of all others: the asking session gets a token of the new version, another none', async () => {
    const owner = createId();
    await db.insert(users).values({ id: owner, email: `register-waits-${owner}@test.local`, name: 'Waits', updatedAt: new Date() });
    try {
      const deviceId = createId();
      const { id } = await createDeviceTokenRecord(owner, deviceId, 'web', 0, { authentication: null });
      const signInOwner = async () => (await sessionService.validateSession(
        await sessionService.createSession({ authentication: null, userId: owner, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId }),
      ))!.sessionId;
      const [asking, other] = [await signInOwner(), await signInOwner()];
      const row = async () => (await db.select().from(deviceTokens).where(eq(deviceTokens.id, id)))[0];
      // Both read version 0 before they wait.
      const registerFrom = (callingSessionId: string) => validateOrCreateDeviceToken({
        providedDeviceToken: null, authentication: null, userId: owner, deviceId, platform: 'web', tokenVersion: 0, callingSessionId,
      });
      /** What `signOutOtherDevices` leaves for `asking`. */
      const raiseTo = (version: number) => async (tx: Tx) => {
        await tx.update(users).set({ tokenVersion: version }).where(eq(users.id, owner));
        await tx.update(deviceTokens).set({ tokenVersion: version }).where(eq(deviceTokens.id, id));
        await tx.update(sessions).set({ tokenVersion: version }).where(eq(sessions.id, asking));
      };

      await expect(whileOpen(raiseTo(1), () => registerFrom(other))).rejects.toBeInstanceOf(CallingSessionEndedError);
      const kept = await row();
      expect(kept.tokenVersion).toBe(1);

      const { deviceToken } = await whileOpen(raiseTo(2), () => registerFrom(asking));
      expect(await row()).toMatchObject({ tokenVersion: 2, tokenHash: hashToken(deviceToken) });
    } finally {
      await db.delete(users).where(eq(users.id, owner));
    }
  });

  it('takes an id that devices share for no device', async () => {
    const [deviceId, sessionId] = [createId(), await signIn('unknown')];
    expect(await register(deviceId, sessionId)).toMatchObject({ deviceId });
    expect(await live(deviceId)).toEqual({ tokens: 1, sessions: 1 });
  });

  it('registers a browser that signed in for a phone under its own id, unless that is in use', async () => {
    const phone = await device('ios');
    const sessionId = await signIn(phone.deviceId);
    const own = createId();
    expect(await register(own, sessionId)).toMatchObject({ deviceId: own });
    expect(await live(phone.deviceId)).toEqual({ tokens: 1, sessions: 1 });

    const [browser, signedIn] = [await device('web'), createId()];
    await signIn(signedIn);
    for (const used of [browser.deviceId, signedIn]) {
      const before = await live(used);
      await expect(register(used, sessionId)).rejects.toBeInstanceOf(DeviceIdInUseError);
      expect(await live(used)).toEqual(before);
    }
    expect((await db.select().from(deviceTokens).where(eq(deviceTokens.id, browser.id)))[0].tokenHash).toBe(hashToken(browser.token));
  });

  it('loses its token again when registering came first', async () => {
    const deviceId = createId();
    const sessionId = await signIn(deviceId);
    const { deviceTokenRecordId } = await register(deviceId, sessionId);
    const ended = await whileOpen(
      async (tx) => {
        await tx.select().from(deviceTokens).where(eq(deviceTokens.id, deviceTokenRecordId)).for('update');
        await tx.select().from(sessions).where(eq(sessions.id, sessionId)).for('share');
      },
      () => signOutDevice({ userId, deviceId }),
    );
    expect(ended).toEqual({ tokens: 1, sessions: 1 });
    expect(await live(deviceId)).toEqual(NOTHING);
  });
});

describe('the order rows are locked in', () => {
  const signInAgain = (deviceId: string) => validateOrCreateDeviceToken({
    providedDeviceToken: null, authentication: null, userId, deviceId, platform: 'ios', tokenVersion: 0,
  });

  it('a refresh waits for a sign-in that holds the person, before it holds the token', async () => {
    const { deviceId, id } = await device();
    const session = await whileOpen(
      (tx) => tx.select().from(users).where(eq(users.id, userId)).for('update'),
      async () => {
        const refreshing = refresh(deviceId, id);
        // The token's row is still free for the one that holds the person.
        await new Promise((resolve) => setTimeout(resolve, 200));
        await db.transaction((tx) => tx.select().from(deviceTokens).where(eq(deviceTokens.id, id)).for('update', { noWait: true }));
        return refreshing;
      },
    );
    expect(session).toMatch(/^ps_sess_/);
  });

  it('a sign-in waits for a refresh that came first', async () => {
    const { deviceId, id } = await device();
    const again = await whileOpen(
      async (tx) => {
        await tx.select().from(users).where(eq(users.id, userId)).for('key share');
        await tx.select().from(deviceTokens).where(eq(deviceTokens.id, id)).for('update');
      },
      () => signInAgain(deviceId),
    );
    expect(again.deviceTokenRecordId).toBe(id);
  });

  it('a rotation waits for a sign-in that holds the person, before it holds the token', async () => {
    const { id, token } = await device();
    const rotation = await whileOpen(
      (tx) => tx.select().from(users).where(eq(users.id, userId)).for('update'),
      async () => {
        const rotating = rotate(token);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await db.transaction((tx) => tx.select().from(deviceTokens).where(eq(deviceTokens.id, id)).for('update', { noWait: true }));
        return rotating;
      },
    );
    expect(rotation.success).toBe(true);
  });

  it('refresh, rotation, sign-in and sign-out of one device never fail each other', async () => {
    for (let i = 0; i < 10; i++) {
      const { deviceId, id, token } = await device();
      await Promise.all([refresh(deviceId, id), signInAgain(deviceId), rotate(token), refresh(deviceId, id), signOutDevice({ userId, deviceId })]);
    }
  });

  it('signs out though a re-authentication holds the session and wants the token', async () => {
    for (let i = 0; i < 2; i++) {
      const { deviceId, token } = await device();
      const sessionId = await signIn(deviceId);
      const fresh = { authenticatedAtMs: Date.now(), assurance: 'single_factor' as const };
      await Promise.allSettled([reauthenticateSession({ sessionId, userId, fresh }), signOutDevice({ deviceToken: token })]);
      expect(await live(deviceId)).toEqual(NOTHING);
    }
  }, 15_000); // Postgres takes a second to notice each deadlock.
});
