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
import { createDeviceTokenRecord, validateDeviceToken, validateOrCreateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';

const auth = vi.hoisted(() => ({ current: { userId: '', sessionId: '', tokenType: 'session' } }));
const closed = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', async (original) => ({ ...(await original<object>()), authenticateRequestWithOptions: async () => auth.current, isAuthError: () => false }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({ getActorInfo: vi.fn(), logTokenActivity: vi.fn() }));
vi.mock('@pagespace/lib/realtime/kick-client', () => ({ closeConnectionsOfEndedSessions: closed }));

import { DELETE as signOutOthers } from '../route';
import { DELETE as signOutOne } from '../[deviceId]/route';
import { POST as refresh } from '@/app/api/auth/device/refresh/route';

const DAY = 24 * 60 * 60 * 1000;
const userIds: string[] = [];
let userId: string;
beforeEach(async () => {
  closed.mockClear();
  ({ id: userId } = await factories.createUser());
  userIds.push(userId);
});
afterEach(async () => {
  await db.delete(users).where(inArray(users.id, userIds.splice(0)));
});

const device = async (platform: 'web' | 'desktop' | 'ios' = 'web', authentication: VerifiedAuthentication | null = null) => {
  const deviceId = createId();
  const { id, token: deviceToken } = await createDeviceTokenRecord(userId, deviceId, platform, 0, { authentication });
  const session = await sessionService.createSession({ userId, authentication: null, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId });
  return { id, deviceId, deviceToken, session, sessionId: (await sessionService.validateSession(session))!.sessionId };
};
const ask = (sessionId: string) => { auth.current = { userId, sessionId, tokenType: 'session' }; };
const refreshes = async (deviceToken: string, deviceId: string) => (await refresh(new Request('https://example.test/api/auth/device/refresh', {
  method: 'POST', body: JSON.stringify({ deviceToken, deviceId }),
}))).status === 200;
const isLive = async (session: string) => (await sessionService.validateSession(session)) !== null;
const request = (deviceToken?: string) =>
  new Request('https://example.test/api/account/devices', { method: 'DELETE', headers: deviceToken ? { 'x-device-token': deviceToken } : {} });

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
    expect(closed.mock.calls).toEqual([[userId]]);
  });

  it('ends a session that named no device when it was made, once its browser has registered one', async () => {
    const here = await device();
    const session = await sessionService.createSession({ userId, authentication: null, type: 'user', scopes: ['*'], expiresInMs: DAY });
    const { sessionId } = (await sessionService.validateSession(session))!;
    const registered = await validateOrCreateDeviceToken({
      providedDeviceToken: null, authentication: null, userId, deviceId: createId(), platform: 'web', tokenVersion: 0, callingSessionId: sessionId,
    });
    ask(here.sessionId);
    await signOutOne(request(here.deviceToken), { params: Promise.resolve({ deviceId: registered.deviceTokenRecordId }) });
    expect([await isLive(here.session), await isLive(session)]).toEqual([true, false]);
  });

  it.each(['desktop', 'ios'] as const)('keeps the token of a device that sends none along, so it can still refresh (%s)', async (platform) => {
    const [here, elsewhere] = [await device(platform), await device(platform)];
    ask(here.sessionId);
    const response = await signOutOthers(request());
    expect(await response.json()).toEqual({ message: 'All other devices have been logged out' });
    expect(await refreshes(here.deviceToken, here.deviceId)).toBe(true);
    expect(await refreshes(elsewhere.deviceToken, elsewhere.deviceId)).toBe(false);
    expect(await db.select({ id: deviceTokens.id }).from(deviceTokens).where(and(eq(deviceTokens.userId, userId), isNull(deviceTokens.revokedAt)))).toEqual([{ id: here.id }]);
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
    expect((await signOutOthers(request())).status).toBe(200);
    expect(await refreshes(here.deviceToken, here.deviceId)).toBe(false);
  });

  it('changes nothing for a session that has ended', async () => {
    const [here, elsewhere] = [await device(), await device()];
    await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, here.sessionId));
    ask(here.sessionId);
    expect((await signOutOthers(request(here.deviceToken))).status).toBe(401);
    expect(await isLive(elsewhere.session)).toBe(true);
    expect(await refreshes(elsewhere.deviceToken, elsewhere.deviceId)).toBe(true);
    expect(closed).not.toHaveBeenCalled();
  });

  it('lets one of two devices win that ask at the same moment, and it keeps its token', async () => {
    const both = [await device('desktop'), await device('ios')];
    const statuses = await Promise.all(both.map(({ sessionId }) => {
      ask(sessionId);
      return signOutOthers(request());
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
