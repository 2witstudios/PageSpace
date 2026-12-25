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
import { atomicDeviceTokenRotation } from '@pagespace/db/transactions/auth-transactions';
import { createDeviceTokenRecord, generateDeviceToken, signOutDevice } from '../device-auth-utils';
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

/** Runs `second` while `first`, holding the token's row, has not committed; resolves once `second` is seen waiting for it. */
async function whileHolding<T>(tokenId: string, first: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>, second: () => Promise<T>): Promise<T> {
  let waiting!: Promise<T>;
  await db.transaction(async (tx) => {
    await tx.select().from(deviceTokens).where(eq(deviceTokens.id, tokenId)).for('update');
    await first(tx);
    const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`);
    const pid = Number(rows[0].pid);
    waiting = second();
    waiting.catch(() => undefined);
    await expect.poll(async () => {
      const blocked = await db.execute(sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
      return Number(blocked.rows[0].n);
    }, { timeout: 5_000 }).toBeGreaterThan(0);
  });
  return waiting;
}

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
