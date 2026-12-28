/**
 * Watches on the REAL activity-log stream: `logActivity` (the shipped logger)
 * writes a real activity row, fires the hook the web app installs
 * (`installWatchMatcher`), and the matcher buffers the change on a real
 * `agent_wakeups` row. The engine then delivers ONE turn per burst. Only the
 * dispatch hop is a recording seam.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db, pool } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { imagoDriveAccess } from '@pagespace/db/schema/imago-drive-access';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { organizations } from '@pagespace/db/schema/organizations';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { agentWakeups, type AgentWakeup } from '@pagespace/db/schema/agent-wakeups';
import { factories } from '@pagespace/db/test/factories';
import { logActivity, setActivityTriggerHook, setWorkflowTriggerHook, type WorkflowTriggerEvent } from '@pagespace/lib/monitoring/activity-logger';
import { restoreDrive, trashDrive } from '@pagespace/lib/services/drive-service';
import { listWakeups } from '../wakeup-service';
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
    await db.insert(conversations).values({ id: strangerConversation, userId: stranger.id, type: 'page', contextId: agentPageId, updatedAt: new Date() });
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

describe('whose watch a change reaches', () => {
  /** An agent page in another drive of the owner's, with a chat and a watch on the page here. */
  const visitor = async (over: Parameters<typeof factories.createPage>[1] = {}) => {
    const elsewhere = (await factories.createDrive(owner.id)).id;
    const id = (await factories.createPage(elsewhere, { type: 'AI_CHAT', title: 'Visitor', ...over })).id;
    const chat = createId();
    await db.insert(conversations).values({ id: chat, userId: owner.id, type: 'page', contextId: id, updatedAt: new Date() });
    const watch = await seedWatch({ pageIds: [docId], targetTitles: ['Roadmap'] }, { agentPageId: id, conversationId: chat });
    return { id, chat, watch };
  };
  const imagoOf = async (userId: string, over?: Parameters<typeof visitor>[0]) => {
    const imago = await visitor(over);
    await db.insert(userBuiltinAgents).values({ userId, key: 'imago', pageId: imago.id });
    return imago;
  };
  /** A watch saved before every chat was on a page: it names no page, its chat is on the Imago page. */
  const unnamed = async (imagoPageId: string) => {
    const chat = createId();
    await db.insert(conversations).values({ id: chat, userId: owner.id, type: 'page', contextId: imagoPageId, updatedAt: new Date() });
    return { chat, watch: await seedWatch({ pageIds: [docId] }, { agentPageId: null, conversationId: chat }) };
  };
  const letImagoIn = (userId: string, enabled: boolean) => db.insert(imagoDriveAccess).values({ userId, driveId, enabled })
    .onConflictDoUpdate({ target: [imagoDriveAccess.userId, imagoDriveAccess.driveId], set: { enabled } });
  afterEach(async () => {
    await db.delete(userBuiltinAgents).where(inArray(userBuiltinAgents.userId, ownerIds));
    await db.delete(imagoDriveAccess).where(eq(imagoDriveAccess.driveId, driveId));
  });
  const join = (id: string) => db.insert(driveAgentMembers).values({ driveId, agentPageId: id, role: 'MEMBER', addedBy: owner.id });
  /** The watches that got this one change, once the watch of the agent that lives here has it. */
  const reached = async (...watches: AgentWakeup[]) => {
    const home = await seedWatch({ pageIds: [docId] });
    await edit(docId, 'Roadmap', editor);
    expect((await settled(home.id, (r) => r.pendingChanges.length === 1)).pendingChanges).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    return Promise.all(watches.map(async ({ id }) => (await reload(id)).pendingChanges.length));
  };
  const deliver = async (chat: string) => {
    const calls: WakeupDispatchInput[] = [];
    const tally = await deliverDueWakeupsStep({
      dispatch: async (input) => { calls.push(input); return { ok: true }; },
      canViewAgent: async () => true, ownerTimezone: async () => null, scopeIds: [chat],
    }).run(new Date(Date.now() + 180_000));
    return { calls, tally };
  };

  it('an agent in the drive, by living there or as a member, and no other', async () => {
    const [member, outside] = [await visitor(), await visitor()];
    await join(member.id);
    expect(await reached(member.watch, outside.watch)).toEqual([1, 0]);
  });

  it('an agent that works with the person\'s own access, the person\'s Imago, also in a watch that names no page, wherever they live', async () => {
    const own = await visitor({ userScopedAccess: true });
    const imago = await imagoOf(owner.id);
    const assistant = await unnamed(imago.id);
    expect(await reached(own.watch, imago.watch, assistant.watch)).toEqual([1, 1, 1]);
    for (const { chat } of [own, imago, assistant]) expect((await deliver(chat)).calls).toHaveLength(1);
  });

  it('the person\'s Imago, also in a watch that names no page only in drives the person lets Imago work in', async () => {
    const own = await visitor({ userScopedAccess: true });
    const imago = await imagoOf(owner.id);
    const assistant = await unnamed(imago.id);
    const watches = [own.watch, imago.watch, assistant.watch];

    await letImagoIn(editor.id, false);
    expect(await reached(...watches)).toEqual([1, 1, 1]);
    await letImagoIn(owner.id, false);
    expect(await reached(...watches)).toEqual([2, 1, 1]);

    // What was collected before the switch is not delivered either.
    for (const { chat, watch } of [imago, assistant]) {
      const { calls, tally } = await deliver(chat);
      expect(calls).toEqual([]);
      expect(tally).toMatchObject({ claimed: 1, skipped: 1 });
      expect(await reload(watch.id)).toMatchObject({ status: 'pending', pendingChanges: [], inflightChanges: [], fireAt: null });
    }

    await letImagoIn(owner.id, true);
    expect(await reached(imago.watch, assistant.watch)).toEqual([1, 1]);
  });

  it('an Imago only for the person it belongs to', async () => {
    const theirs = await imagoOf(editor.id, { userScopedAccess: true });
    await join(theirs.id);
    expect(await reached(theirs.watch)).toEqual([0]);

    await db.delete(userBuiltinAgents).where(eq(userBuiltinAgents.pageId, theirs.id));
    expect(await reached(theirs.watch)).toEqual([1]);
    await db.insert(userBuiltinAgents).values({ userId: editor.id, key: 'imago', pageId: theirs.id });
    expect((await deliver(theirs.chat)).calls).toEqual([]);
  });

  it('an agent from another drive only while the organization of the drive lets one work there', async () => {
    const [org] = await db.insert(organizations).values({ name: 'Org', slug: createId(), ownerId: owner.id, policies: { crossDriveAgents: false } }).returning();
    const member = await visitor();
    await join(member.id);
    await db.update(drives).set({ orgId: org.id }).where(eq(drives.id, driveId));
    try {
      expect(await reached(member.watch)).toEqual([0]);
    } finally {
      await db.update(drives).set({ orgId: null }).where(eq(drives.id, driveId));
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });

  it('is asked again when the wakeup is delivered: the watch stays, without the changes it had collected', async () => {
    const { id, chat, watch } = await visitor();
    await join(id);
    expect(await reached(watch)).toEqual([1]);
    await db.delete(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, id));

    const { calls, tally } = await deliver(chat);
    expect(calls).toEqual([]);
    expect(tally).toMatchObject({ claimed: 1, skipped: 1 });
    expect(await reload(watch.id)).toMatchObject({ status: 'pending', pendingChanges: [], inflightChanges: [], fireAt: null });

    await join(id);
    expect(await reached(watch)).toEqual([1]);
    expect((await deliver(chat)).calls).toHaveLength(1);
  });

  it.each([
    ['the drive of the pages', () => driveId],
    ['the drive of the agent', async (agent: string) => (await db.select({ id: pages.driveId }).from(pages).where(eq(pages.id, agent)))[0].id],
  ] as [string, (agent: string) => string | Promise<string>][])('none while %s is in the trash, and the list says why; it gets later changes after a restore', async (_name, find) => {
    const { id, chat, watch } = await visitor();
    await join(id);
    const trashed = await find(id);
    const update = () => matchActivityToWatches({ operation: 'update', resourceType: 'page', resourceId: docId, pageId: docId, driveId } as WorkflowTriggerEvent);
    const quiet = async () => (await listWakeups({ userId: owner.id, conversationId: chat })).map((item) => item.quiet);

    await trashDrive(trashed);
    try {
      await update();
      expect((await reload(watch.id)).pendingChanges).toEqual([]);
      expect(await quiet()).toEqual(['in-trash']);
    } finally {
      await restoreDrive(trashed);
    }
    await update();
    expect((await reload(watch.id)).pendingChanges).toHaveLength(1);
    expect(await quiet()).toEqual([null]);
  });

  it('asks about all of them at once, however many watch the page', async () => {
    const visitors = await Promise.all(Array.from({ length: 6 }, () => visitor()));
    await Promise.all(visitors.map(({ id }) => join(id)));
    // On the class, as the lib package has a pool of its own.
    const query = vi.spyOn(Object.getPrototypeOf(pool) as typeof pool, 'query');
    const asked = () => query.mock.calls.filter(([q]) => String((q as { text?: string }).text ?? q).includes('drive_agent_members')).length;
    try {
      expect(await reached(...visitors.map(({ watch }) => watch))).toEqual([1, 1, 1, 1, 1, 1]);
      expect(asked()).toBe(1);
    } finally {
      query.mockRestore();
    }
  });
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
