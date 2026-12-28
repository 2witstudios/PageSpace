/**
 * The wakeups cron engine against a REAL Postgres: claim, deliver, settle,
 * expire, stuck-reset and the watch fire cap. The dispatcher is the injected
 * seam (the turn pipeline is not under test here); every row transition is
 * real SQL on a real table.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied. Deliberately does
 * NOT skip when the database is unreachable.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { agentWakeups, type AgentWakeup } from '@pagespace/db/schema/agent-wakeups';
import { factories } from '@pagespace/db/test/factories';
import { restoreDrive, trashDrive } from '@pagespace/lib/services/drive-service';
import {
  claimDueWakeups,
  deliverDueWakeupsStep,
  expireWakeupsStep,
  resetStuckWakeupsStep,
  deferCappedWatchesStep,
  runWakeupCronSteps,
  type WakeupDeliveryDeps,
} from '../wakeup-engine';
import type { WakeupDispatchInput } from '../wakeup-dispatch';

const ownerIds: string[] = [];
let ownerId = '';
let agentPageId = '';
let driveId = '';
let conversationId = '';

beforeAll(async () => {
  const owner = await factories.createUser();
  ownerId = owner.id;
  ownerIds.push(owner.id);
  const drive = await factories.createDrive(owner.id);
  driveId = drive.id;
  const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Planner' });
  agentPageId = agent.id;
});

beforeEach(async () => {
  conversationId = createId();
  await db.insert(conversations).values({
    id: conversationId,
    userId: ownerId,
    type: 'page',
    contextId: agentPageId,
    updatedAt: new Date(),
  });
});

afterAll(async () => {
  if (ownerIds.length > 0) await db.delete(users).where(inArray(users.id, ownerIds));
});

async function seedWakeup(over: Partial<typeof agentWakeups.$inferInsert> = {}): Promise<AgentWakeup> {
  const [row] = await db
    .insert(agentWakeups)
    .values({
      userId: ownerId,
      agentPageId,
      conversationId,
      driveId,
      kind: 'at',
      prompt: 'Check the deploy',
      fireAt: new Date(Date.now() - 1000),
      expiresAt: new Date(Date.now() + 86_400_000),
      ...over,
    })
    .returning();
  return row;
}

async function reload(id: string): Promise<AgentWakeup> {
  const [row] = await db.select().from(agentWakeups).where(eq(agentWakeups.id, id));
  return row;
}

function recordingDeps(result: (input: WakeupDispatchInput) => { ok: true } | { ok: false; status: number; detail: string } = () => ({ ok: true })) {
  const calls: WakeupDispatchInput[] = [];
  const deps: WakeupDeliveryDeps = {
    dispatch: async (input) => {
      calls.push(input);
      return result(input);
    },
    canViewAgent: async () => true,
    ownerTimezone: async () => 'Europe/London',
    scopeIds: [conversationId],
  };
  return { calls, deps };
}

describe('deliverDueWakeupsStep', () => {
  it('given a due timed wakeup, should deliver one labelled turn into the bound conversation and mark it fired', async () => {
    const wakeup = await seedWakeup();
    const { calls, deps } = recordingDeps();

    const result = await deliverDueWakeupsStep(deps).run(new Date());

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ actingUserId: ownerId, conversationId, agentPageId });
    expect(calls[0].turn.text).toContain('[Scheduled wakeup]');
    expect(calls[0].turn.dataPart.data).toMatchObject({ wakeupId: wakeup.id, kind: 'at', prompt: 'Check the deploy' });
    expect(result.delivered).toBe(1);
    const after = await reload(wakeup.id);
    expect(after).toMatchObject({ status: 'fired', error: null, fireCount: 1 });
    expect(after.firedAt).toBeInstanceOf(Date);
  });

  it('given a wakeup not yet due, should not touch it', async () => {
    const wakeup = await seedWakeup({ fireAt: new Date(Date.now() + 60_000) });
    const { calls, deps } = recordingDeps();
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(0);
    expect((await reload(wakeup.id)).status).toBe('pending');
  });

  it('given the owner lost access to the agent, should record failed with the reason and not dispatch', async () => {
    const wakeup = await seedWakeup();
    const { calls, deps } = recordingDeps();
    deps.canViewAgent = async () => false;
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(0);
    expect(await reload(wakeup.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('no longer') });
  });

  it('given the conversation was deleted, should record failed and not dispatch', async () => {
    const wakeup = await seedWakeup();
    await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, conversationId));
    const { calls, deps } = recordingDeps();
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(0);
    expect(await reload(wakeup.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('conversation') });
  });

  it('given the pipeline refuses (402 out of credits), should record failed with the error and never retry', async () => {
    const wakeup = await seedWakeup();
    const { calls, deps } = recordingDeps(() => ({ ok: false, status: 402, detail: 'Insufficient credits' }));
    await deliverDueWakeupsStep(deps).run(new Date());
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(1);
    expect(await reload(wakeup.id)).toMatchObject({ status: 'failed', error: 'Insufficient credits' });
  });

  it('given a transient failure, should retry with the SAME message id and give up after 3 attempts', async () => {
    const wakeup = await seedWakeup();
    const { calls, deps } = recordingDeps(() => ({ ok: false, status: 503, detail: 'unavailable' }));
    for (let i = 0; i < 5; i += 1) {
      // A retry is re-armed a minute out; move it back to due each round.
      await db.update(agentWakeups).set({ fireAt: new Date(Date.now() - 1000) }).where(eq(agentWakeups.id, wakeup.id));
      await deliverDueWakeupsStep(deps).run(new Date());
    }
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.messageId)).size).toBe(1);
    expect(await reload(wakeup.id)).toMatchObject({ status: 'failed', attempts: 3, error: 'unavailable' });
  });

  it('given a watch with buffered changes, should deliver one turn summarising them and stay active', async () => {
    const watch = await seedWakeup({
      kind: 'watch',
      prompt: 'Tell me what changed',
      watch: { pageIds: ['p1'], targetTitles: ['Roadmap'] },
      pendingChanges: [
        { at: new Date().toISOString(), actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' },
        { at: new Date().toISOString(), actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' },
      ],
      pendingOverflow: 1,
    });
    const { calls, deps } = recordingDeps();
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(1);
    expect(calls[0].turn.text).toContain('"Ada" updated "Roadmap" (2 times)');
    expect(calls[0].turn.text).toContain('and 1 more changes');
    const after = await reload(watch.id);
    expect(after).toMatchObject({ status: 'pending', fireAt: null, pendingChanges: [], pendingOverflow: 0, fireCount: 1, windowFireCount: 1 });
  });

  it('given a watch cancelled while firing, should stay cancelled after delivery settles', async () => {
    const watch = await seedWakeup({
      kind: 'watch',
      watch: { pageIds: ['p1'] },
      pendingChanges: [{ at: new Date().toISOString(), actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' }],
    });
    const { deps } = recordingDeps();
    let dispatched = 0;
    deps.dispatch = async () => {
      dispatched += 1;
      await db.update(agentWakeups).set({ status: 'cancelled' }).where(eq(agentWakeups.id, watch.id));
      return { ok: true };
    };
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(dispatched).toBe(1);
    expect((await reload(watch.id)).status).toBe('cancelled');
  });
});

describe('a drive in the trash', () => {
  const REASON = 'Drive moved to trash';
  const change = { at: new Date().toISOString(), actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' };
  const makeDue = (id: string) => db.update(agentWakeups).set({ fireAt: new Date(Date.now() - 1000) }).where(eq(agentWakeups.id, id));

  afterEach(async () => {
    await db.update(drives).set({ isTrashed: false, trashedAt: null }).where(eq(drives.id, driveId));
  });

  it.each([['named on the wakeup', () => agentPageId], ['found through its chat', () => null]])(
    'given its agent (%s) is in it, a timed wakeup that comes due is passed over once, says why, and does not fire after a restore',
    async (_name, agent) => {
      const wakeup = await seedWakeup({ agentPageId: agent() });
      await trashDrive(driveId);
      const { calls, deps } = recordingDeps();

      await deliverDueWakeupsStep(deps).run(new Date());
      expect(await reload(wakeup.id)).toMatchObject({ status: 'failed', error: REASON, firedAt: null, fireCount: 0 });

      await restoreDrive(driveId);
      await deliverDueWakeupsStep(deps).run(new Date());
      expect(calls).toEqual([]);
    },
  );

  it('given a timed wakeup that is still to come, should keep it, and deliver it once after a restore', async () => {
    const wakeup = await seedWakeup({ fireAt: new Date(Date.now() + 60_000) });
    await trashDrive(driveId);
    const { calls, deps } = recordingDeps();
    await deliverDueWakeupsStep(deps).run(new Date());
    expect((await reload(wakeup.id)).status).toBe('pending');

    await restoreDrive(driveId);
    await makeDue(wakeup.id);
    await deliverDueWakeupsStep(deps).run(new Date());
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(1);
    expect((await reload(wakeup.id)).status).toBe('fired');
  });

  it.each(['its agent is in it', 'only the pages it watches are in it'])(
    'given a watch and %s, should drop what it collected and stay active, so that only later changes wake it after a restore',
    async (which) => {
      const watched = which === 'its agent is in it' ? (await factories.createDrive(ownerId)).id : driveId;
      const agent = which === 'its agent is in it' ? agentPageId : (await factories.createPage((await factories.createDrive(ownerId)).id, { type: 'AI_CHAT', userScopedAccess: true })).id;
      await db.update(pages).set({ userScopedAccess: true }).where(eq(pages.id, agent));
      const watch = await seedWakeup({ kind: 'watch', agentPageId: agent, driveId: watched, watch: { pageIds: ['p1'] }, pendingChanges: [change] });
      await trashDrive(driveId);
      const { calls, deps } = recordingDeps();

      await deliverDueWakeupsStep(deps).run(new Date());
      expect(calls).toEqual([]);
      expect(await reload(watch.id)).toMatchObject({ status: 'pending', fireAt: null, pendingChanges: [], inflightChanges: [], attempts: 0, fireCount: 0 });

      await restoreDrive(driveId);
      await db.update(agentWakeups).set({ pendingChanges: [{ ...change, actor: 'Grace' }] }).where(eq(agentWakeups.id, watch.id));
      await makeDue(watch.id);
      await deliverDueWakeupsStep(deps).run(new Date());
      await deliverDueWakeupsStep(deps).run(new Date());
      expect(calls).toHaveLength(1);
      expect(calls[0].turn.text).toContain('Grace');
      expect(calls[0].turn.text).not.toContain('Ada');
    },
  );
});

describe('a watch whose delivery dies mid-flight (PR review P2)', () => {
  it('should keep the claimed burst; the stuck sweep re-delivers it alone, and changes that arrived meanwhile fire next', async () => {
    const change = (actor: string) => ({ at: new Date().toISOString(), actor, operation: 'update', pageId: 'p1', title: 'Roadmap' });
    const watch = await seedWakeup({ kind: 'watch', watch: { pageIds: ['p1'] }, pendingChanges: [change('Ada')] });

    // Claimed, then the process dies before dispatching.
    const [claimed] = await claimDueWakeups({ now: new Date(), limit: 10, scopeIds: [conversationId] });
    expect(claimed.claimedChanges).toHaveLength(1);
    expect(await reload(watch.id)).toMatchObject({ status: 'firing', inflightChanges: [expect.objectContaining({ actor: 'Ada' })], pendingChanges: [] });

    // A change lands during the dead delivery, then the sweep finds it stuck.
    await db.update(agentWakeups).set({ pendingChanges: [change('Grace')], claimedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(agentWakeups.id, watch.id));
    await resetStuckWakeupsStep().run(new Date());

    // The retry carries the original burst only, under the same message id (a landed first attempt replays as delivered).
    const { calls, deps } = recordingDeps();
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(1);
    expect(calls[0].messageId).toBe(claimed.deliveryMessageId);
    expect(calls[0].turn.text).toContain('"Ada" updated "Roadmap"');
    expect(calls[0].turn.text).not.toContain('Grace');
    const settled = await reload(watch.id);
    expect(settled).toMatchObject({ status: 'pending', inflightChanges: [], pendingChanges: [expect.objectContaining({ actor: 'Grace' })], fireCount: 1 });
    expect(settled.fireAt).toBeInstanceOf(Date);

    // Grace's change is the next burst, under a new message id.
    await db.update(agentWakeups).set({ fireAt: new Date(Date.now() - 1000) }).where(eq(agentWakeups.id, watch.id));
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(2);
    expect(calls[1].turn.text).toContain('"Grace" updated "Roadmap"');
    expect(calls[1].messageId).not.toBe(calls[0].messageId);
  });

  it('given a transient failure, should retry the same burst rather than drop it', async () => {
    const watch = await seedWakeup({
      kind: 'watch', watch: { pageIds: ['p1'] },
      pendingChanges: [{ at: new Date().toISOString(), actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' }],
    });
    let fail = true;
    const { calls, deps } = recordingDeps(() => (fail ? { ok: false, status: 503, detail: 'down' } : { ok: true }));
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(await reload(watch.id)).toMatchObject({ status: 'pending', inflightChanges: [expect.objectContaining({ actor: 'Ada' })] });
    fail = false;
    await db.update(agentWakeups).set({ fireAt: new Date(Date.now() - 1000) }).where(eq(agentWakeups.id, watch.id));
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(2);
    expect(calls[1].turn.text).toContain('"Ada" updated "Roadmap"');
    expect(calls[1].messageId).toBe(calls[0].messageId);
    expect(await reload(watch.id)).toMatchObject({ status: 'pending', inflightChanges: [], fireCount: 1 });
  });
});

describe('claimDueWakeups — concurrency', () => {
  it('given concurrent claimers on a real database, should claim each due wakeup exactly once', async () => {
    const seeded = await Promise.all(Array.from({ length: 12 }, () => seedWakeup()));
    const ids = new Set(seeded.map((w) => w.id));

    const claims = await Promise.all(
      Array.from({ length: 8 }, () => claimDueWakeups({ now: new Date(), limit: 50, scopeIds: [conversationId] })),
    );

    const claimed = claims.flat().map((c) => c.id).filter((id) => ids.has(id));
    expect(claimed).toHaveLength(12);
    expect(new Set(claimed).size).toBe(12);
  });
});

describe('a watch with no buffered changes', () => {
  it('should not dispatch an empty turn and should return to idle', async () => {
    const watch = await seedWakeup({ kind: 'watch', watch: { pageIds: ['p1'] } });
    const { calls, deps } = recordingDeps();
    await deliverDueWakeupsStep(deps).run(new Date());
    expect(calls).toHaveLength(0);
    expect(await reload(watch.id)).toMatchObject({ status: 'pending', fireAt: null });
  });
});

describe('maintenance steps', () => {
  it('given a pending row past expiresAt, should mark it expired', async () => {
    const wakeup = await seedWakeup({ fireAt: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() - 1000) });
    const result = await expireWakeupsStep().run(new Date());
    expect(result.expired).toBeGreaterThanOrEqual(1);
    expect((await reload(wakeup.id)).status).toBe('expired');
  });

  it('given a row stuck in firing for over 10 minutes, should reset it so it delivers again', async () => {
    const wakeup = await seedWakeup({ status: 'firing', claimedAt: new Date(Date.now() - 11 * 60_000), attempts: 1, deliveryMessageId: 'msg-keep' });
    await resetStuckWakeupsStep().run(new Date());
    expect(await reload(wakeup.id)).toMatchObject({ status: 'pending', claimedAt: null, deliveryMessageId: 'msg-keep' });
  });

  it('given a row stuck in firing for under 10 minutes, should leave it', async () => {
    const wakeup = await seedWakeup({ status: 'firing', claimedAt: new Date(Date.now() - 9 * 60_000), attempts: 1 });
    await resetStuckWakeupsStep().run(new Date());
    expect((await reload(wakeup.id)).status).toBe('firing');
  });

  it('given a stuck row out of attempts, should mark it failed rather than retry forever', async () => {
    const wakeup = await seedWakeup({ status: 'firing', claimedAt: new Date(Date.now() - 11 * 60_000), attempts: 3 });
    await resetStuckWakeupsStep().run(new Date());
    expect(await reload(wakeup.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('stuck') });
  });

  it('given a watch that already fired 24 times today, should hold its next fire until the window ends', async () => {
    const windowStartedAt = new Date(Date.now() - 3600_000);
    const watch = await seedWakeup({ kind: 'watch', watch: { pageIds: ['p1'] }, windowStartedAt, windowFireCount: 24 });
    await deferCappedWatchesStep().run(new Date());
    const after = await reload(watch.id);
    expect(after.status).toBe('pending');
    expect(after.fireAt?.getTime()).toBe(windowStartedAt.getTime() + 86_400_000);
  });
});

describe('runWakeupCronSteps', () => {
  it('should run every step and isolate a failing one', async () => {
    const result = await runWakeupCronSteps(
      [
        { name: 'boom', run: async () => { throw new Error('nope'); } },
        { name: 'ok', run: async () => ({ done: 1 }) },
      ],
      new Date(),
    );
    expect(result).toEqual({ boom: { error: 'nope' }, ok: { done: 1 } });
  });
});
