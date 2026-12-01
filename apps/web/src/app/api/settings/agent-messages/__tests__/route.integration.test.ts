/**
 * GET/PATCH /api/settings/agent-messages and PUT /api/settings/timezone against a REAL Postgres —
 * real session tokens sent as the session cookie, real CSRF tokens bound to that session, a real
 * Origin check (SLP-2.4). No mocks of auth or the database.
 *
 * What it proves: defaults with no row (on, 22:00–08:00, 5/day, UTC fallback); every field is
 * persisted for the signed-in person only, whatever ids the request carries; out-of-range and
 * unknown fields are refused with nothing written; a write without CSRF or a session is refused;
 * the timezone follows the browser on app load unless the person picked one by hand.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { userAgentMessagePreferences } from '@pagespace/db/schema/agent-messages';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET, PATCH } from '../route';
import { PUT as PUT_TIMEZONE } from '../../timezone/route';

const APP_ORIGIN = 'http://localhost:3000';
const seededUserIds: string[] = [];
let previousWebAppUrl: string | undefined;

async function person(overrides: Partial<typeof users.$inferInsert> = {}) {
  const user = await factories.createUser({ timezone: null, ...overrides });
  seededUserIds.push(user.id);
  const token = await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 60 * 60 * 1000, authentication: null });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('session did not validate');
  return { user, token, csrf: generateCSRFToken(claims.sessionId) };
}

type Person = Awaited<ReturnType<typeof person>>;

const getAs = (p: Person) =>
  GET(new Request(`${APP_ORIGIN}/api/settings/agent-messages`, { headers: { cookie: `${COOKIE_CONFIG.session.name}=${p.token}` } }));

function writeHeaders(p: Person, csrf: string | null = p.csrf): Record<string, string> {
  const headers: Record<string, string> = {
    cookie: `${COOKIE_CONFIG.session.name}=${p.token}`,
    'content-type': 'application/json',
    origin: APP_ORIGIN,
  };
  if (csrf !== null) headers['x-csrf-token'] = csrf;
  return headers;
}

const patchAs = (p: Person, body: unknown, csrf?: string | null) =>
  PATCH(new Request(`${APP_ORIGIN}/api/settings/agent-messages`, { method: 'PATCH', headers: writeHeaders(p, csrf), body: JSON.stringify(body) }));

const putTimezoneAs = (p: Person, body: unknown) =>
  PUT_TIMEZONE(new Request(`${APP_ORIGIN}/api/settings/timezone`, { method: 'PUT', headers: writeHeaders(p), body: JSON.stringify(body) }));

const storedTimezone = async (userId: string) =>
  (await db.select({ timezone: users.timezone, source: users.timezoneSource }).from(users).where(eq(users.id, userId)))[0];

beforeAll(async () => {
  await ensureTestDb();
  previousWebAppUrl = process.env.WEB_APP_URL;
  process.env.WEB_APP_URL = APP_ORIGIN;
});

afterAll(async () => {
  if (previousWebAppUrl === undefined) delete process.env.WEB_APP_URL;
  else process.env.WEB_APP_URL = previousWebAppUrl;
  if (seededUserIds.length === 0) return;
  await db.delete(userAgentMessagePreferences).where(inArray(userAgentMessagePreferences.userId, seededUserIds));
  await db.delete(users).where(inArray(users.id, seededUserIds));
});

describe('GET /api/settings/agent-messages', () => {
  it('given no saved settings, should return the defaults and no timezone (the policy then uses UTC)', async () => {
    const p = await person();
    const response = await getAs(p);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      preferences: { agentMessagesEnabled: true, quietHoursEnabled: true, quietHoursStart: '22:00', quietHoursEnd: '08:00', dailyCap: 5 },
      timezone: null,
      timezoneSource: null,
    });
  });

  it('given no session, should return 401', async () => {
    const response = await GET(new Request(`${APP_ORIGIN}/api/settings/agent-messages`));
    expect(response.status).toBe(401);
  });
});

describe('PATCH /api/settings/agent-messages', () => {
  it('given each field, should persist it for the signed-in person and keep the others', async () => {
    const p = await person();

    expect((await patchAs(p, { agentMessagesEnabled: false })).status).toBe(200);
    expect((await patchAs(p, { quietHoursStart: '23:15', quietHoursEnd: '06:45' })).status).toBe(200);
    const last = await patchAs(p, { dailyCap: 20, quietHoursEnabled: false });
    expect(last.status).toBe(200);

    const expected = { agentMessagesEnabled: false, quietHoursEnabled: false, quietHoursStart: '23:15', quietHoursEnd: '06:45', dailyCap: 20 };
    expect((await last.json()).preferences).toEqual(expected);
    expect((await (await getAs(p)).json()).preferences).toEqual(expected);
  });

  it("given another person's id in the body, should refuse it and leave both rows alone", async () => {
    const p = await person();
    const other = await person();

    const response = await patchAs(p, { userId: other.user.id, agentMessagesEnabled: false });

    expect(response.status).toBe(400);
    expect(await db.select().from(userAgentMessagePreferences).where(inArray(userAgentMessagePreferences.userId, [p.user.id, other.user.id]))).toHaveLength(0);
  });

  it('given a cap outside 1–20 or a malformed time, should refuse with 400 and write nothing', async () => {
    const p = await person();
    for (const body of [{ dailyCap: 0 }, { dailyCap: 21 }, { quietHoursStart: '25:00' }, { quietHoursEnd: 'morning' }, {}]) {
      expect((await patchAs(p, body)).status).toBe(400);
    }
    expect(await db.select().from(userAgentMessagePreferences).where(eq(userAgentMessagePreferences.userId, p.user.id))).toHaveLength(0);
  });

  it('given no CSRF token or a forged one, should refuse with 403 and write nothing', async () => {
    const p = await person();
    expect((await patchAs(p, { agentMessagesEnabled: false }, null)).status).toBe(403);
    expect((await patchAs(p, { agentMessagesEnabled: false }, 'forged.token.value')).status).toBe(403);
    expect(await db.select().from(userAgentMessagePreferences).where(eq(userAgentMessagePreferences.userId, p.user.id))).toHaveLength(0);
  });
});

describe('PUT /api/settings/timezone', () => {
  it('given app load with no stored timezone, should save the browser one', async () => {
    const p = await person();
    const response = await putTimezoneAs(p, { timezone: 'Asia/Tokyo', mode: 'sync' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ timezone: 'Asia/Tokyo', timezoneSource: 'browser', updated: true });
    expect(await storedTimezone(p.user.id)).toEqual({ timezone: 'Asia/Tokyo', source: 'browser' });
  });

  it('given app load from a browser in a new timezone, should follow it', async () => {
    const p = await person({ timezone: 'Europe/London', timezoneSource: 'browser' });
    await putTimezoneAs(p, { timezone: 'America/New_York', mode: 'sync' });
    expect(await storedTimezone(p.user.id)).toEqual({ timezone: 'America/New_York', source: 'browser' });
  });

  it('given a timezone picked by hand, app load should not overwrite it until the person chooses to follow the browser again', async () => {
    const p = await person();
    expect((await putTimezoneAs(p, { timezone: 'Pacific/Auckland', mode: 'manual' })).status).toBe(200);

    const sync = await putTimezoneAs(p, { timezone: 'Europe/Paris', mode: 'sync' });
    expect(await sync.json()).toMatchObject({ timezone: 'Pacific/Auckland', timezoneSource: 'manual', updated: false });
    expect(await storedTimezone(p.user.id)).toEqual({ timezone: 'Pacific/Auckland', source: 'manual' });

    await putTimezoneAs(p, { timezone: 'Europe/Paris', mode: 'browser' });
    expect(await storedTimezone(p.user.id)).toEqual({ timezone: 'Europe/Paris', source: 'browser' });
  });

  it('given a timezone that does not exist or an unknown mode, should refuse with 400 and write nothing', async () => {
    const p = await person();
    expect((await putTimezoneAs(p, { timezone: 'Mars/Olympus', mode: 'manual' })).status).toBe(400);
    expect((await putTimezoneAs(p, { timezone: 'Asia/Tokyo', mode: 'force' })).status).toBe(400);
    expect(await storedTimezone(p.user.id)).toEqual({ timezone: null, source: null });
  });
});
