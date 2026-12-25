// @vitest-environment node
/** What a logout ends, against REAL Postgres: the whole device for a sign-out, this session alone for a login that expired. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { createDeviceTokenRecord, validateDeviceToken } from '@pagespace/lib/auth/device-auth-utils';

vi.mock('@/lib/auth', () => ({ getClientIP: () => 'unknown' }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/monitoring/activity-tracker', () => ({ trackAuthEvent: vi.fn() }));

import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { POST } from '../route';

const DAY = 24 * 60 * 60 * 1000;
const userIds: string[] = [];
afterEach(async () => {
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds.splice(0)));
});

async function signedInDevice() {
  const { id: userId } = await factories.createUser();
  userIds.push(userId);
  const deviceId = createId();
  const session = () => sessionService.createSession({ userId, authentication: null, type: 'user', scopes: ['*'], expiresInMs: DAY, deviceId });
  const { token: deviceToken } = await createDeviceTokenRecord(userId, deviceId, 'ios', 0, { authentication: null });
  const current = await session();
  const { sessionId } = (await sessionService.validateSession(current))!;
  const socket = (await sessionService.createSessionFrom({ userId, authentication: null, type: 'mcp', scopes: ['mcp:ws'], expiresInMs: DAY }, sessionId))!;
  return { deviceToken, current, socket, other: await session() };
}

const logout = (sessionToken: string, body?: unknown) => POST(new Request('https://example.test/api/auth/logout', {
  method: 'POST',
  headers: { cookie: `${COOKIE_CONFIG.session.name}=${sessionToken}` },
  body: body === undefined ? undefined : JSON.stringify(body),
}));

const left = async (device: Awaited<ReturnType<typeof signedInDevice>>) => ({
  current: (await sessionService.validateSession(device.current)) !== null,
  socket: (await sessionService.validateSession(device.socket)) !== null,
  other: (await sessionService.validateSession(device.other)) !== null,
  deviceToken: (await validateDeviceToken(device.deviceToken)) !== null,
});

describe('POST /api/auth/logout against PostgreSQL', () => {
  it.each([
    ['a login that expired', { reason: 'expired' }],
    ['an older client, which sends no body', undefined],
  ])('ends this session and its socket alone for %s', async (_, body) => {
    const device = await signedInDevice();
    expect((await logout(device.current, body)).status).toBe(200);
    expect(await left(device)).toEqual({ current: false, socket: false, other: true, deviceToken: true });
  });

  it.each(['with its token', 'without anything the device store holds'])('ends the device for a sign-out %s', async (how) => {
    const device = await signedInDevice();
    await logout(device.current, { platform: 'ios', deviceToken: how === 'with its token' ? device.deviceToken : undefined });
    expect(await left(device)).toEqual({ current: false, socket: false, other: false, deviceToken: false });
  });
});
