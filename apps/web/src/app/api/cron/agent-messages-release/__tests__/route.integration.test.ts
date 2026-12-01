/**
 * /api/cron/agent-messages-release against a REAL Postgres with REAL HMAC cron signing
 * (SLP-2.3): a held agent-message notification is raised by the signed cron once quiet hours are
 * over, and an unsigned or wrongly signed request is refused without releasing anything.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { notifications } from '@pagespace/db/schema/notifications';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { factories } from '@pagespace/db/test/factories';
import { ensureTestDb } from '@/test/ensure-test-db';
import { computeCronSignature, _resetNonceStore } from '@/lib/auth/cron-auth';
import { GET } from '../route';

const SECRET = 'test-cron-secret-slp2';
const PATH = '/api/cron/agent-messages-release';
const seededUserIds: string[] = [];

function signed(secret = SECRET): Request {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  return new Request(`http://localhost:3000${PATH}`, {
    headers: {
      'x-cron-timestamp': timestamp,
      'x-cron-nonce': nonce,
      'x-cron-signature': computeCronSignature(secret, timestamp, nonce, 'GET', PATH),
    },
  });
}

async function heldMessage(releaseAt: Date) {
  const user = await factories.createUser();
  seededUserIds.push(user.id);
  const [row] = await db
    .insert(agentMessageDeliveries)
    .values({
      userId: user.id,
      conversationId: `conv-${user.id}`,
      messageId: `msg-${user.id}`,
      agentName: 'Imago',
      title: 'Morning',
      message: 'Here is what happened overnight.',
      outcome: 'held',
      reason: 'quiet_hours',
      localDate: '2026-11-30',
      releaseAt,
    })
    .returning();
  return { user, row };
}

beforeAll(async () => {
  await ensureTestDb();
  vi.stubEnv('CRON_SECRET', SECRET);
  vi.stubEnv('WEB_APP_URL', 'https://app.pagespace.test');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  _resetNonceStore();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (seededUserIds.length === 0) return;
  await db.delete(agentMessageDeliveries).where(inArray(agentMessageDeliveries.userId, seededUserIds));
  await db.delete(notifications).where(inArray(notifications.userId, seededUserIds));
  await db.delete(users).where(inArray(users.id, seededUserIds));
});

describe('/api/cron/agent-messages-release', () => {
  it('given an unsigned or wrongly signed request, should refuse with 403 and release nothing', async () => {
    const { user } = await heldMessage(new Date(Date.now() - 60_000));

    const unsigned = await GET(new Request(`http://localhost:3000${PATH}`));
    const forged = await GET(signed('not-the-secret'));

    expect(unsigned.status).toBe(403);
    expect(forged.status).toBe(403);
    expect(await db.select().from(notifications).where(eq(notifications.userId, user.id))).toHaveLength(0);
  });

  it('given a signed tick, should raise the held notifications whose quiet hours are over, and leave later ones held', async () => {
    const due = await heldMessage(new Date(Date.now() - 60_000));
    const later = await heldMessage(new Date(Date.now() + 60 * 60_000));

    const response = await GET(signed());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.released).toBeGreaterThanOrEqual(1);

    const raised = await db.select().from(notifications).where(eq(notifications.userId, due.user.id));
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ type: 'AGENT_MESSAGE', title: 'Imago: Morning' });
    const [dueRow] = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.id, due.row.id));
    expect(dueRow.releasedAt).not.toBeNull();
    expect(dueRow.notificationId).toBe(raised[0].id);
    expect(dueRow).toMatchObject({ outcome: 'delivered', reason: 'released' });

    expect(await db.select().from(notifications).where(eq(notifications.userId, later.user.id))).toHaveLength(0);
    const [laterRow] = await db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.id, later.row.id));
    expect(laterRow.releasedAt).toBeNull();
  });

  it('given two signed ticks at once, should raise each held notification exactly once', async () => {
    const held = await Promise.all([1, 2, 3, 4].map(() => heldMessage(new Date(Date.now() - 60_000))));

    const responses = await Promise.all([GET(signed()), GET(signed())]);

    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const raised = await db
      .select({ userId: notifications.userId })
      .from(notifications)
      .where(inArray(notifications.userId, held.map((h) => h.user.id)));
    expect(raised).toHaveLength(4);
    expect(new Set(raised.map((r) => r.userId)).size).toBe(4);
    const unreleased = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(agentMessageDeliveries)
      .where(sql`${agentMessageDeliveries.id} IN (${sql.join(held.map((h) => sql`${h.row.id}`), sql`, `)}) AND ${agentMessageDeliveries.notificationId} IS NULL`);
    expect(unreleased[0].count).toBe(0);
  });
});
