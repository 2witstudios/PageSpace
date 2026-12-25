// @vitest-environment node
/** What signing out one device, or all the others, ends, against REAL Postgres. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, isNull } from '@pagespace/db/operators';
import { deviceTokens, users } from '@pagespace/db/schema/auth';
import { sessions } from '@pagespace/db/schema/sessions';
import { factories } from '@pagespace/db/test/factories';
import type { VerifiedAuthentication } from '@pagespace/lib/auth/authentication-evidence';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { createDeviceTokenRecord, validateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';

const auth = vi.hoisted(() => ({ current: { userId: '', sessionId: '', tokenType: 'session' } }));
vi.mock('@/lib/auth', async (original) => ({ ...(await original<object>()), authenticateRequestWithOptions: async () => auth.current, isAuthError: () => false }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({ getActorInfo: vi.fn(), logTokenActivity: vi.fn() }));

import { DELETE as signOutOthers } from '../route';
import { DELETE as signOutOne } from '../[deviceId]/route';
import { POST as refresh } from '@/app/api/auth/device/refresh/route';
import { POST as register } from '@/app/api/auth/device/register/route';

const DAY = 24 * 60 * 60 * 1000;
const userIds: string[] = [];
let userId: string;
/** Whose ended connections realtime was asked to close. */
const closed: string[] = [];
beforeEach(async () => {
  closed.length = 0;
  vi.stubEnv('INTERNAL_REALTIME_URL', 'http://realtime.test');
  vi.stubEnv('REALTIME_BROADCAST_SECRET', 'x'.repeat(40));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    if (url === 'http://realtime.test/api/kick') closed.push(JSON.parse(init.body).userId);
    return new Response('{}');
  }));
  ({ id: userId } = await factories.createUser());
  userIds.push(userId);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await db.delete(users).where(inArray(users.id, userIds.splice(0)));
});

const device = async (platform: 'web' | 'desktop' | 'ios' = 'web', authentication: VerifiedAuthentication | null = null) => {
  const deviceId = createId();
  const { id, token: deviceToken } = await createDeviceTokenRecord(userId, deviceId, platform, 0, { authentication });
  const session = await sessionService.createSession({ userId, authentication, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId });
  return { id, deviceId, deviceToken, session, sessionId: (await sessionService.validateSession(session))!.sessionId };
};
const ask = (sessionId: string) => { auth.current = { userId, sessionId, tokenType: 'session' }; };
const refreshes = async (deviceToken: string, deviceId: string) => (await refresh(new Request('https://example.test/api/auth/device/refresh', {
  method: 'POST', body: JSON.stringify({ deviceToken, deviceId }),
}))).status === 200;
const isLive = async (session: string) => (await sessionService.validateSession(session)) !== null;
const request = (deviceToken?: string) =>
  new Request('https://example.test/api/account/devices', { method: 'DELETE', headers: deviceToken ? { 'x-device-token': deviceToken } : {} });
const USER_AGENT = {
  desktop: 'Mozilla/5.0 (Macintosh) PageSpace/1.0 Chrome/130 Electron/33.0 Safari/537.36',
  ios: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
};
/** A native client sends its session as a bearer token, and no device token. */
const nativeRequest = (platform: 'desktop' | 'ios', session: string) =>
  new Request('https://example.test/api/account/devices', { method: 'DELETE', headers: { authorization: `Bearer ${session}`, 'user-agent': USER_AGENT[platform] } });
const registers = (deviceId: string, deviceToken?: string) => register(new Request('https://example.test/api/auth/device/register', {
  method: 'POST', headers: deviceToken ? { 'x-device-token': deviceToken } : {}, body: JSON.stringify({ deviceId }),
}));
/** What an emailed link opened in a browser makes: a session that names no device. */
const emailedLink = async () => {
  const session = await sessionService.createSession({ userId, authentication: null, type: 'user', scopes: ['*'], expiresInMs: DAY });
  return { session, sessionId: (await sessionService.validateSession(session))!.sessionId };
};
const activeTokens = async () => (await db.select({ id: deviceTokens.id }).from(deviceTokens).where(and(eq(deviceTokens.userId, userId), isNull(deviceTokens.revokedAt)))).map(({ id }) => id);

describe('signing out devices against PostgreSQL', () => {
  it('ends the sessions of the one named and leaves this one', async () => {
    const [here, elsewhere] = [await device(), await device()];
    auth.current = { userId, sessionId: here.sessionId, tokenType: 'session' };
    const response = await signOutOne(request(here.deviceToken), { params: Promise.resolve({ deviceId: elsewhere.id }) });
    expect(response.status).toBe(200);
    expect([await isLive(here.session), await isLive(elsewhere.session)]).toEqual([true, false]);
  });

  it.each(['with', 'without'])('ends the sessions of all others and keeps the one asking, %s its device token', async (how) => {
    const [here, elsewhere] = [await device(), await device()];
    auth.current = { userId, sessionId: here.sessionId, tokenType: 'session' };
    const response = await signOutOthers(request(how === 'with' ? here.deviceToken : undefined));
    expect(response.status).toBe(200);
    expect([await isLive(here.session), await isLive(elsewhere.session)]).toEqual([true, false]);
    await vi.waitFor(() => expect(closed).toEqual([userId]));
  });

  it('ends a session that named no device when it was made, once its browser has registered one', async () => {
    const here = await device();
    const { session, sessionId } = await emailedLink();
    ask(sessionId);
    const { deviceToken } = await (await registers(createId())).json();
    const { id } = (await validateDeviceToken(deviceToken))!;
    ask(here.sessionId);
    await signOutOne(request(here.deviceToken), { params: Promise.resolve({ deviceId: id }) });
    expect([await isLive(here.session), await isLive(session)]).toEqual([true, false]);
  });

  it.each(['desktop', 'ios'] as const)('keeps the token of a device that sends none along, so it can still refresh (%s)', async (platform) => {
    const [here, elsewhere] = [await device(platform), await device(platform)];
    ask(here.sessionId);
    const response = await signOutOthers(nativeRequest(platform, here.session));
    expect(await response.json()).toEqual({ message: 'All other devices have been logged out' });
    expect(await refreshes(here.deviceToken, here.deviceId)).toBe(true);
    expect(await refreshes(elsewhere.deviceToken, elsewhere.deviceId)).toBe(false);
    expect(await activeTokens()).toEqual([here.id]);
  });

  it.each(['desktop', 'ios'] as const)('does not keep a browser token that another session had made for the id of the one asking (%s)', async (platform) => {
    const [here, other] = [await device(platform), await emailedLink()];
    ask(other.sessionId);
    const { deviceToken: others } = await (await registers(here.deviceId)).json();
    expect(await refreshes(others, here.deviceId)).toBe(true);

    ask(here.sessionId);
    expect((await signOutOthers(nativeRequest(platform, here.session))).status).toBe(200);
    expect(await activeTokens()).toEqual([here.id]);
    expect(await refreshes(others, here.deviceId)).toBe(false);
    expect([await isLive(here.session), await isLive(other.session)]).toEqual([true, false]);
    expect(await refreshes(here.deviceToken, here.deviceId)).toBe(true);
  });

  it('gives a browser whose token another session had replaced a new one, and the other holder none', async () => {
    const authenticatedAtMs = Date.now() - 60_000;
    const [here, other] = [await device('web', { authenticatedAtMs, assurance: 'user_verified_passkey' }), await emailedLink()];
    ask(other.sessionId);
    const { deviceToken: others } = await (await registers(here.deviceId)).json();
    expect(await refreshes(here.deviceToken, here.deviceId)).toBe(false);
    expect(await refreshes(others, here.deviceId)).toBe(true);

    ask(here.sessionId);
    const answer = await (await signOutOthers(request(here.deviceToken))).json();
    expect(answer).toMatchObject({ deviceId: here.deviceId });
    expect(await refreshes(others, here.deviceId)).toBe(false);
    expect([await isLive(here.session), await isLive(other.session)]).toEqual([true, false]);
    // The row stands for the sign-in of the session that asked, not of the one that had replaced it.
    expect(await validateDeviceToken(answer.deviceToken)).toMatchObject({ authenticatedAt: new Date(authenticatedAtMs), authenticationAssurance: 'user_verified_passkey' });
    expect(await refreshes(answer.deviceToken, answer.deviceId)).toBe(true);
  });

  it('gives a browser that lost its storage a token for the device its session names, and says which', async () => {
    const here = await device();
    ask(here.sessionId);
    const answer = await (await registers(createId())).json();
    expect(answer.deviceId).toBe(here.deviceId);
    expect(await activeTokens()).toEqual([here.id]);
    expect(await refreshes(answer.deviceToken, answer.deviceId)).toBe(true);
  });

  it('refuses a session of a desktop the id of a browser in use, whose token stays good', async () => {
    const [desktop, browser] = [await device('desktop'), await device()];
    ask(desktop.sessionId);
    expect((await registers(browser.deviceId)).status).toBe(409);
    expect(await refreshes(browser.deviceToken, browser.deviceId)).toBe(true);
  });

  it('tells the session of an emailed link its device by the token the browser still holds, which stays as it is', async () => {
    const [here, link] = [await device(), await emailedLink()];
    ask(link.sessionId);
    expect(await (await registers(here.deviceId, here.deviceToken)).json()).toEqual({ deviceToken: here.deviceToken, deviceId: here.deviceId });
    expect(await db.select({ deviceId: sessions.deviceId }).from(sessions).where(eq(sessions.id, link.sessionId))).toEqual([{ deviceId: here.deviceId }]);
    expect(await refreshes(here.deviceToken, here.deviceId)).toBe(true);
  });

  it('SEC-2 (partial) the new token a browser gets carries the sign-in evidence of the old one, never fresh (D-OW-45)', async () => {
    const authenticatedAtMs = Date.now() - 60_000;
    const here = await device('web', { authenticatedAtMs, assurance: 'user_verified_passkey' });
    ask(here.sessionId);
    const { deviceToken } = await (await signOutOthers(request(here.deviceToken))).json();
    expect(await validateDeviceToken(here.deviceToken)).toBeNull();
    expect(await validateDeviceToken(deviceToken)).toMatchObject({
      tokenVersion: 1, deviceId: here.deviceId, authenticatedAt: new Date(authenticatedAtMs), authenticationAssurance: 'user_verified_passkey',
    });
    expect(await refreshes(deviceToken, here.deviceId)).toBe(true);
  });

  it('does not bring back a token of an earlier version', async () => {
    const here = await device('desktop');
    await db.update(deviceTokens).set({ tokenVersion: 7 }).where(eq(deviceTokens.id, here.id));
    ask(here.sessionId);
    expect((await signOutOthers(nativeRequest('desktop', here.session))).status).toBe(200);
    expect(await refreshes(here.deviceToken, here.deviceId)).toBe(false);
  });

  it('changes nothing for a session that has ended', async () => {
    const [here, elsewhere] = [await device(), await device()];
    await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, here.sessionId));
    ask(here.sessionId);
    expect((await signOutOthers(request(here.deviceToken))).status).toBe(401);
    expect(await isLive(elsewhere.session)).toBe(true);
    expect(await refreshes(elsewhere.deviceToken, elsewhere.deviceId)).toBe(true);
    expect(closed).toEqual([]);
  });

  it('lets one of two devices win that ask at the same moment, and it keeps its token', async () => {
    const both = [await device('desktop'), await device('ios')];
    const statuses = await Promise.all(both.map(({ sessionId, session }, i) => {
      ask(sessionId);
      return signOutOthers(nativeRequest(i === 0 ? 'desktop' : 'ios', session));
    })).then((responses) => responses.map(({ status }) => status));
    expect([...statuses].sort()).toEqual([200, 401]);
    const [winner, loser] = statuses[0] === 200 ? both : [both[1], both[0]];
    expect([await isLive(winner.session), await isLive(loser.session)]).toEqual([true, false]);
    expect(await refreshes(winner.deviceToken, winner.deviceId)).toBe(true);
  });

  it('knows the device that removes itself by its session', async () => {
    const here = await device('desktop');
    ask(here.sessionId);
    const response = await signOutOne(request(), { params: Promise.resolve({ deviceId: here.id }) });
    expect(await response.json()).toMatchObject({ requiresLogout: true });
    expect(await isLive(here.session)).toBe(false);
  });
});
