/**
 * GET /api/wakeups and DELETE /api/wakeups/[wakeupId] against a REAL Postgres:
 * real session cookies, real CSRF tokens, real Origin checks, the centralized
 * permission functions on real rows. No mocks of auth, permissions or the DB.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET } from '../route';
import { DELETE } from '../[wakeupId]/route';

const APP_ORIGIN = 'http://localhost:3000';
const seeded: string[] = [];
let previousWebAppUrl: string | undefined;

async function browserSession(userId: string) {
  const token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('session did not validate');
  return { token, csrf: generateCSRFToken(claims.sessionId) };
}
type Session = Awaited<ReturnType<typeof browserSession>>;

const getAs = (session: Session, query: string) =>
  GET(new Request(`${APP_ORIGIN}/api/wakeups?${query}`, { headers: { cookie: `${COOKIE_CONFIG.session.name}=${session.token}` } }));

const deleteAs = (session: Session, wakeupId: string, opts: { csrf?: string | null } = {}) => {
  const headers: Record<string, string> = { cookie: `${COOKIE_CONFIG.session.name}=${session.token}`, origin: APP_ORIGIN };
  const csrf = opts.csrf === undefined ? session.csrf : opts.csrf;
  if (csrf !== null) headers['x-csrf-token'] = csrf;
  return DELETE(new Request(`${APP_ORIGIN}/api/wakeups/${wakeupId}`, { method: 'DELETE', headers }), {
    params: Promise.resolve({ wakeupId }),
  });
};

let owner: Session;
let stranger: Session;
let ownerId = '';
let agentPageId = '';
let conversationId = '';
let wakeupId = '';
let watchId = '';

beforeAll(async () => {
  await ensureTestDb();
  previousWebAppUrl = process.env.WEB_APP_URL;
  process.env.WEB_APP_URL = APP_ORIGIN;
  const o = await factories.createUser();
  const s = await factories.createUser();
  seeded.push(o.id, s.id);
  ownerId = o.id;
  const drive = await factories.createDrive(o.id);
  agentPageId = (await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Imago' })).id;
  conversationId = createId();
  await db.insert(conversations).values({ id: conversationId, userId: o.id, type: 'page', contextId: agentPageId, title: 'Launch prep', updatedAt: new Date() });
  const rows = await db
    .insert(agentWakeups)
    .values([
      { userId: o.id, agentPageId, conversationId, driveId: drive.id, kind: 'at', prompt: 'Check the deploy', fireAt: new Date(Date.now() + 3600_000), expiresAt: new Date(Date.now() + 90_000_000) },
      { userId: o.id, agentPageId, conversationId, driveId: drive.id, kind: 'watch', prompt: 'Summarise edits', createdBy: 'dream', watch: { pageIds: ['p'], targetTitles: ['Roadmap'] }, expiresAt: new Date(Date.now() + 90_000_000) },
    ])
    .returning({ id: agentWakeups.id, kind: agentWakeups.kind });
  wakeupId = rows.find((r) => r.kind === 'at')!.id;
  watchId = rows.find((r) => r.kind === 'watch')!.id;
  owner = await browserSession(o.id);
  stranger = await browserSession(s.id);
});

afterAll(async () => {
  if (previousWebAppUrl === undefined) delete process.env.WEB_APP_URL;
  else process.env.WEB_APP_URL = previousWebAppUrl;
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

describe('GET /api/wakeups', () => {
  it('given the owner and their agent, should list pending wakeups and active watches with what the UI shows', async () => {
    const response = await getAs(owner, `agentPageId=${agentPageId}`);
    expect(response.status).toBe(200);
    const { wakeups } = (await response.json()) as { wakeups: Array<Record<string, unknown>> };
    expect(wakeups.map((w) => w.id).sort()).toEqual([wakeupId, watchId].sort());
    expect(wakeups.find((w) => w.id === wakeupId)).toMatchObject({ kind: 'at', prompt: 'Check the deploy', createdBy: 'agent', conversationId, conversationTitle: 'Launch prep', agentTitle: 'Imago' });
    expect(wakeups.find((w) => w.id === watchId)).toMatchObject({ kind: 'watch', createdBy: 'dream', watchTarget: 'Page Roadmap', fireAt: null });
  });

  it('given the conversation, should list its wakeups for the chip', async () => {
    const response = await getAs(owner, `conversationId=${conversationId}`);
    const { wakeups } = (await response.json()) as { wakeups: Array<{ id: string }> };
    expect(wakeups.map((w) => w.id).sort()).toEqual([wakeupId, watchId].sort());
  });

  it('given someone who cannot view the agent, should answer 404', async () => {
    expect((await getAs(stranger, `agentPageId=${agentPageId}`)).status).toBe(404);
  });

  it('given someone else\'s conversation, should answer 404', async () => {
    expect((await getAs(stranger, `conversationId=${conversationId}`)).status).toBe(404);
  });

  it('given both scopes or neither, should answer 400', async () => {
    expect((await getAs(owner, `agentPageId=${agentPageId}&conversationId=${conversationId}`)).status).toBe(400);
    expect((await getAs(owner, '')).status).toBe(400);
  });

  it('given no session, should refuse', async () => {
    expect((await GET(new Request(`${APP_ORIGIN}/api/wakeups?agentPageId=${agentPageId}`))).status).toBe(401);
  });
});

describe('DELETE /api/wakeups/[wakeupId]', () => {
  it('given a stranger, should answer 404 and change nothing', async () => {
    expect((await deleteAs(stranger, wakeupId)).status).toBe(404);
    const [row] = await db.select().from(agentWakeups).where(eq(agentWakeups.id, wakeupId));
    expect(row.status).toBe('pending');
  });

  it('given no CSRF token, should refuse and change nothing', async () => {
    expect((await deleteAs(owner, wakeupId, { csrf: null })).status).toBe(403);
    const [row] = await db.select().from(agentWakeups).where(eq(agentWakeups.id, wakeupId));
    expect(row.status).toBe('pending');
  });

  it('given the owner, should cancel it so it no longer lists, then answer 409 on a repeat', async () => {
    expect((await deleteAs(owner, wakeupId)).status).toBe(200);
    const [row] = await db.select().from(agentWakeups).where(eq(agentWakeups.id, wakeupId));
    expect(row).toMatchObject({ status: 'cancelled', fireAt: null, userId: ownerId });
    const { wakeups } = (await (await getAs(owner, `agentPageId=${agentPageId}`)).json()) as { wakeups: Array<{ id: string }> };
    expect(wakeups.map((w) => w.id)).toEqual([watchId]);
    expect((await deleteAs(owner, wakeupId)).status).toBe(409);
  });
});
