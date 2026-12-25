// @vitest-environment node
/** What signing out one device, or all the others, ends, against REAL Postgres. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { createDeviceTokenRecord } from '@pagespace/lib/auth/device-auth-utils';

const auth = vi.hoisted(() => ({ current: { userId: '', sessionId: '', tokenType: 'session' } }));
const closed = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', () => ({ authenticateRequestWithOptions: async () => auth.current, isAuthError: () => false }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({ getActorInfo: vi.fn(), logTokenActivity: vi.fn() }));
vi.mock('@pagespace/lib/realtime/kick-client', () => ({ closeConnectionsOfEndedSessions: closed }));

import { DELETE as signOutOthers } from '../route';
import { DELETE as signOutOne } from '../[deviceId]/route';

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

const device = async () => {
  const deviceId = createId();
  const { id, token: deviceToken } = await createDeviceTokenRecord(userId, deviceId, 'web', 0, { authentication: null });
  const session = await sessionService.createSession({ userId, authentication: null, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId });
  return { id, deviceToken, session, sessionId: (await sessionService.validateSession(session))!.sessionId };
};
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
});
