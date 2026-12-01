/**
 * Watches on the REAL activity-log stream: `logActivity` (the shipped logger)
 * writes a real activity row, fires the hook the web app installs
 * (`installWatchMatcher`), and the matcher buffers the change on a real
 * `agent_wakeups` row. The engine then delivers ONE turn per burst. Only the
 * dispatch hop is a recording seam.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { agentWakeups, type AgentWakeup } from '@pagespace/db/schema/agent-wakeups';
import { factories } from '@pagespace/db/test/factories';
import { logActivity, setActivityTriggerHook, setWorkflowTriggerHook } from '@pagespace/lib/monitoring/activity-logger';
import { installWatchMatcher, matchActivityToWatches, WATCH_HOOK_NAME, type WatchMatcherDeps } from '../watch-matcher';
import { deliverDueWakeupsStep, type WakeupDeliveryDeps } from '../wakeup-engine';
import type { WakeupDispatchInput } from '../wakeup-dispatch';

const ownerIds: string[] = [];
let owner = { id: '', name: '' };
let editor = { id: '', name: '' };
let stranger = { id: '' };
let driveId = '';
let agentPageId = '';
let folderId = '';
let docId = '';
let nestedDocId = '';
let otherDocId = '';
let conversationId = '';

beforeAll(async () => {
  const o = await factories.createUser({ name: 'Owner Person' });
  const e = await factories.createUser({ name: 'Ada Editor' });
  const s = await factories.createUser();
  owner = { id: o.id, name: o.name ?? '' };
  editor = { id: e.id, name: e.name ?? 'Ada Editor' };
  stranger = { id: s.id };
  ownerIds.push(o.id, e.id, s.id);
  const drive = await factories.createDrive(o.id);
  driveId = drive.id;
  agentPageId = (await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Imago' })).id;
  folderId = (await factories.createPage(drive.id, { type: 'FOLDER', title: 'Launch' })).id;
  const sub = await factories.createPage(drive.id, { type: 'FOLDER', title: 'Sub', parentId: folderId });
  nestedDocId = (await factories.createPage(drive.id, { type: 'DOCUMENT', title: 'Deep doc', parentId: sub.id })).id;
  docId = (await factories.createPage(drive.id, { type: 'DOCUMENT', title: 'Roadmap' })).id;
  otherDocId = (await factories.createPage(drive.id, { type: 'DOCUMENT', title: 'Unrelated' })).id;
});

afterAll(async () => {
  setActivityTriggerHook(WATCH_HOOK_NAME, null);
  if (ownerIds.length > 0) {
    await db.delete(activityLogs).where(inArray(activityLogs.userId, ownerIds));
    await db.delete(users).where(inArray(users.id, ownerIds));
  }
});

beforeEach(async () => {
  conversationId = createId();
  await db.insert(conversations).values({ id: conversationId, userId: owner.id, type: 'page', contextId: agentPageId, updatedAt: new Date() });
  installWatchMatcher();
});

afterEach(() => setActivityTriggerHook(WATCH_HOOK_NAME, null));

async function seedWatch(watch: AgentWakeup['watch'], over: Partial<typeof agentWakeups.$inferInsert> = {}): Promise<AgentWakeup> {
  const [row] = await db
    .insert(agentWakeups)
    .values({
      userId: owner.id, agentPageId, conversationId, driveId, kind: 'watch', prompt: 'Tell me what changed',
      watch, expiresAt: new Date(Date.now() + 7 * 86_400_000), ...over,
    })
    .returning();
  return row;
}

const reload = async (id: string) => (await db.select().from(agentWakeups).where(eq(agentWakeups.id, id)))[0];

/** Log a page edit through the REAL activity logger, as a person or as an agent's conversation. */
async function edit(pageId: string, title: string, by: { id: string; name: string }, ai?: { conversationId: string }) {
  await logActivity({
    userId: by.id,
    actorEmail: `${by.id}@example.com`,
    actorDisplayName: by.name,
    operation: 'update',
    resourceType: 'page',
    resourceId: pageId,
    resourceTitle: title,
    driveId,
    pageId,
    ...(ai ? { isAiGenerated: true, aiProvider: 'test', aiModel: 'test', aiConversationId: ai.conversationId } : {}),
  });
}

/** The matcher runs off the write's path; wait until the buffer settles. */
async function settled(id: string, predicate: (row: AgentWakeup) => boolean, timeoutMs = 3000): Promise<AgentWakeup> {
  const start = Date.now();
  for (;;) {
    const row = await reload(id);
    if (predicate(row)) return row;
    if (Date.now() - start > timeoutMs) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('watch matcher on the activity-log stream', () => {
  it('given a burst of edits to a watched page, should buffer them all and arm ONE fire two minutes after the first', async () => {
    const watch = await seedWatch({ pageIds: [docId], targetTitles: ['Roadmap'] });
    const before = Date.now();
    await edit(docId, 'Roadmap', editor);
    await edit(docId, 'Roadmap', editor);
    await edit(docId, 'Roadmap', editor);

    const row = await settled(watch.id, (r) => r.pendingChanges.length === 3);
    expect(row.pendingChanges).toHaveLength(3);
    expect(row.pendingChanges[0]).toMatchObject({ actor: 'Ada Editor', operation: 'update', pageId: docId, title: 'Roadmap' });
    const armed = row.fireAt!.getTime();
    expect(armed).toBeGreaterThanOrEqual(before + 120_000 - 50);
    expect(armed).toBeLessThanOrEqual(Date.now() + 120_000);

    // The engine delivers exactly one turn for the burst, summarising who changed what.
    const calls: WakeupDispatchInput[] = [];
    const deps: WakeupDeliveryDeps = {
      dispatch: async (input) => { calls.push(input); return { ok: true }; },
      canViewAgent: async () => true,
      ownerTimezone: async () => null,
      scopeIds: [conversationId],
    };
    await deliverDueWakeupsStep(deps).run(new Date(armed - 1000));
    expect(calls).toHaveLength(0);
    await deliverDueWakeupsStep(deps).run(new Date(armed + 1000));
    expect(calls).toHaveLength(1);
    expect(calls[0].turn.text).toContain('"Ada Editor" updated "Roadmap" (3 times)');
    expect(await reload(watch.id)).toMatchObject({ status: 'pending', fireAt: null, pendingChanges: [], fireCount: 1 });

    // The watch stays active: a later edit starts the next burst.
    await edit(docId, 'Roadmap', editor);
    expect((await settled(watch.id, (r) => r.pendingChanges.length === 1)).pendingChanges).toHaveLength(1);
  });

  it('given an edit inside a watched folder at any depth, should match it', async () => {
    const watch = await seedWatch({ folderIds: [folderId], targetTitles: ['Launch'] });
    await edit(nestedDocId, 'Deep doc', editor);
    expect((await settled(watch.id, (r) => r.pendingChanges.length === 1)).pendingChanges[0]).toMatchObject({ pageId: nestedDocId });
  });

  it('given an edit to an unwatched page, should not buffer it', async () => {
    const watch = await seedWatch({ pageIds: [docId] });
    await edit(otherDocId, 'Unrelated', editor);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await reload(watch.id)).toMatchObject({ pendingChanges: [], fireAt: null });
  });

  it('given an operation the watch does not count, should not buffer it', async () => {
    const watch = await seedWatch({ pageIds: [docId], operations: ['trash'] });
    await edit(docId, 'Roadmap', editor);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await reload(watch.id)).pendingChanges).toEqual([]);
  });

  it('given a change made by the watching agent itself, should never wake it', async () => {
    const watch = await seedWatch({ pageIds: [docId] });
    // The agent acting in ANOTHER of its conversations is still the agent.
    const otherAgentConversation = createId();
    await db.insert(conversations).values({ id: otherAgentConversation, userId: owner.id, type: 'page', contextId: agentPageId, updatedAt: new Date() });
    await edit(docId, 'Roadmap', owner, { conversationId });
    await edit(docId, 'Roadmap', owner, { conversationId: otherAgentConversation });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await reload(watch.id)).pendingChanges).toEqual([]);

    // A different agent's change does wake it.
    const otherAgent = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Other' })).id;
    const otherConversation = createId();
    await db.insert(conversations).values({ id: otherConversation, userId: owner.id, type: 'page', contextId: otherAgent, updatedAt: new Date() });
    await edit(docId, 'Roadmap', owner, { conversationId: otherConversation });
    expect((await settled(watch.id, (r) => r.pendingChanges.length === 1)).pendingChanges).toHaveLength(1);
  });

  it('given a watch whose owner cannot view the changed page, should not buffer it', async () => {
    const strangerConversation = createId();
    await db.insert(conversations).values({ id: strangerConversation, userId: stranger.id, type: 'global', updatedAt: new Date() });
    const [row] = await db
      .insert(agentWakeups)
      .values({
        userId: stranger.id, agentPageId: null, conversationId: strangerConversation, driveId, kind: 'watch', prompt: 'spy',
        watch: { pageIds: [docId] }, expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    await edit(docId, 'Roadmap', editor);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await reload(row.id)).pendingChanges).toEqual([]);
  });

  it('given more changes than the buffer holds, should keep 50 and count the rest', async () => {
    const watch = await seedWatch({ pageIds: [docId] });
    for (let i = 0; i < 53; i += 1) {
      await matchActivityToWatches({
        operation: 'update', resourceType: 'page', resourceId: docId, driveId, pageId: docId, userId: editor.id,
        actorDisplayName: 'Ada Editor', resourceTitle: 'Roadmap',
      });
    }
    expect(await reload(watch.id)).toMatchObject({ pendingOverflow: 3 });
    expect((await reload(watch.id)).pendingChanges).toHaveLength(50);
    // 53 full match passes against a real database: well past vitest's 5s default on a loaded machine.
  }, 30_000);
});

describe('the activity hook is shared, not taken (review)', () => {
  it('given a workflow listener too, should deliver each event to both', async () => {
    const workflowEvents: string[] = [];
    setWorkflowTriggerHook(async (event) => { workflowEvents.push(event.resourceId); });
    try {
      const watch = await seedWatch({ pageIds: [docId] });
      await edit(docId, 'Roadmap', editor);
      expect((await settled(watch.id, (r) => r.pendingChanges.length === 1)).pendingChanges).toHaveLength(1);
      expect(workflowEvents).toContain(docId);
    } finally {
      setWorkflowTriggerHook(null);
    }
  });
});

describe('failure isolation', () => {
  it('given a matcher that throws, should still write the activity and resolve the logger', async () => {
    const failing: WatchMatcherDeps = { findCandidateWatches: async () => { throw new Error('matcher down'); } };
    installWatchMatcher(failing);
    const resourceId = createId();
    await expect(
      logActivity({
        userId: editor.id, actorEmail: 'a@example.com', operation: 'update', resourceType: 'page',
        resourceId, driveId, pageId: docId,
      }),
    ).resolves.toBeUndefined();
    const rows = await db.select().from(activityLogs).where(eq(activityLogs.resourceId, resourceId));
    expect(rows).toHaveLength(1);
  });

  it('given a matcher that never finishes, should not hold up the write', async () => {
    installWatchMatcher({ findCandidateWatches: () => new Promise(() => {}) });
    const started = Date.now();
    await logActivity({
      userId: editor.id, actorEmail: 'a@example.com', operation: 'update', resourceType: 'page',
      resourceId: createId(), driveId, pageId: docId,
    });
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
