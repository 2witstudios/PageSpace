/**
 * POST /api/cron/agent-wakeups against a REAL Postgres, with REAL HMAC-signed
 * cron requests and REAL concurrent invocations of the route.
 *
 * The one stub is the network hop the route makes to deliver each turn
 * (`fetch` → `/api/internal/agent-dispatch`): it records what was sent and
 * answers 200, so the test can count deliveries. Everything else — the cron
 * signature check, the claim, the settle — is the shipped code on a real table.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { factories } from '@pagespace/db/test/factories';
import { parseSignedAgentDispatch } from '@pagespace/lib/auth/agent-dispatch-payload';
import { computeCronSignature, _resetNonceStore } from '@/lib/auth/cron-auth';
import { POST } from '../route';

// Isolation, not a mock of behaviour: the route runs the REAL steps, but its deliver step only claims rows in this
// file's conversations, so it cannot claim rows another test file (in a parallel fork, same database) seeded.
const scope = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('@/lib/wakeups/wakeup-engine', async (importOriginal) => {
  const engine = await importOriginal<typeof import('@/lib/wakeups/wakeup-engine')>();
  return {
    ...engine,
    buildWakeupCronSteps: () => engine.buildWakeupCronSteps({ ...engine.defaultWakeupDeliveryDeps, scopeIds: scope.ids }),
  };
});

const CRON_SECRET = 'test-cron-secret-agent-wakeups';
const BROADCAST_SECRET = 'test-broadcast-secret-agent-wakeups-0123456789';
const URL_PATH = '/api/cron/agent-wakeups';

function signedRequest(): Request {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = createId();
  return new Request(`http://localhost:3000${URL_PATH}`, {
    method: 'POST',
    headers: {
      'x-cron-timestamp': timestamp,
      'x-cron-nonce': nonce,
      'x-cron-signature': computeCronSignature(CRON_SECRET, timestamp, nonce, 'POST', URL_PATH),
    },
  });
}

const ownerIds: string[] = [];
let ownerId = '';
let agentPageId = '';
let driveId = '';
let conversationId = '';
const deliveries: { messageId: string; conversationId: string; text: string; wakeup: unknown }[] = [];
const saved = { ...process.env };

beforeAll(async () => {
  const owner = await factories.createUser();
  ownerId = owner.id;
  ownerIds.push(owner.id);
  const drive = await factories.createDrive(owner.id);
  driveId = drive.id;
  agentPageId = (await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Imago' })).id;
});

afterAll(async () => {
  if (ownerIds.length > 0) await db.delete(users).where(inArray(users.id, ownerIds));
});

beforeEach(async () => {
  process.env.CRON_SECRET = CRON_SECRET;
  process.env.REALTIME_BROADCAST_SECRET = BROADCAST_SECRET;
  process.env.WEB_APP_URL = 'http://web.internal:3000';
  _resetNonceStore();
  deliveries.length = 0;
  conversationId = createId();
  scope.ids = [conversationId];
  await db.insert(conversations).values({ id: conversationId, userId: ownerId, type: 'page', contextId: agentPageId, updatedAt: new Date() });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('http://web.internal:3000/api/internal/agent-dispatch');
    const body = String(init.body);
    const headers = init.headers as Record<string, string>;
    const parsed = parseSignedAgentDispatch(headers['x-broadcast-signature'], body);
    if (!parsed.ok) return new Response(JSON.stringify({ error: 'Authentication failed' }), { status: 401 });
    deliveries.push({
      messageId: parsed.payload.messageId,
      conversationId: parsed.payload.conversationId,
      text: parsed.payload.text,
      wakeup: parsed.payload.wakeup,
    });
    return new Response('stream', { status: 200 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...saved };
});

describe('POST /api/cron/agent-wakeups', () => {
  it('given an unsigned request, should refuse and deliver nothing', async () => {
    await db.insert(agentWakeups).values({
      userId: ownerId, agentPageId, conversationId, driveId, kind: 'at', prompt: 'nope', fireAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 86_400_000),
    });
    const response = await POST(new Request(`http://localhost:3000${URL_PATH}`, { method: 'POST' }));
    expect(response.status).toBe(403);
    expect(deliveries).toHaveLength(0);
  });

  it('given concurrent signed cron requests, should deliver each due wakeup exactly once, labelled, into its conversation', async () => {
    const rows = await db
      .insert(agentWakeups)
      .values(
        Array.from({ length: 6 }, (_, i) => ({
          userId: ownerId,
          agentPageId,
          conversationId,
          driveId,
          kind: 'at' as const,
          prompt: `Check item ${i}`,
          fireAt: new Date(Date.now() - 1000),
          expiresAt: new Date(Date.now() + 86_400_000),
        })),
      )
      .returning({ id: agentWakeups.id });
    const ids = rows.map((r) => r.id);

    const responses = await Promise.all(Array.from({ length: 6 }, () => POST(signedRequest())));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);

    const mine = deliveries.filter((d) => d.conversationId === conversationId);
    expect(mine).toHaveLength(6);
    expect(new Set(mine.map((d) => d.messageId)).size).toBe(6);
    for (const delivery of mine) {
      expect(delivery.text).toContain('[Scheduled wakeup]');
      expect(delivery.wakeup).toEqual({ dataParts: [expect.objectContaining({ type: 'data-wakeup' })] });
    }

    const after = await db.select({ status: agentWakeups.status }).from(agentWakeups).where(inArray(agentWakeups.id, ids));
    expect(after.every((row) => row.status === 'fired')).toBe(true);

    // A later tick finds nothing left to deliver.
    await POST(signedRequest());
    expect(deliveries.filter((d) => d.conversationId === conversationId)).toHaveLength(6);
  });

  it('should report each composable step by name', async () => {
    const response = await POST(signedRequest());
    const body = (await response.json()) as { steps: Record<string, unknown> };
    expect(Object.keys(body.steps)).toEqual(['expire', 'resetStuck', 'deferCappedWatches', 'deliver']);
    const [row] = await db.select({ n: agentWakeups.id }).from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId));
    expect(row).toBeUndefined();
  });
});
