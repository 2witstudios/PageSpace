/**
 * What each person is told about the chats of one shared workspace: the title, the agent and whether
 * the session tools reach it. Every surface that lists them, against real rows and real permissions.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const batch = vi.hoisted(() => ({ calls: [] as string[][] }));
vi.mock('@pagespace/lib/permissions/permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pagespace/lib/permissions/permissions')>();
  return {
    ...actual,
    getBatchPagePermissions: vi.fn((...args: Parameters<typeof actual.getBatchPagePermissions>) => {
      batch.calls.push([...args[1]]);
      return actual.getBatchPagePermissions(...args);
    }),
  };
});

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { conversations } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { PRIVATE_THREAD_REDACTION } from '@pagespace/lib/agent-workspaces/redact-conversation-listing';
import { buildSessionToolsDeps } from '@/lib/ai/tools/session-tools-runtime';
import { createSessionTools } from '@/lib/ai/tools/session-tools';
import { createConversationInSession, listSessionConversationsBulk, spawnSession } from '../agent-workspaces-runtime';
import { applyWorkspaceNodeWrite, readWorkspaceNodes, readWorkspaceNodesBulk } from '../workspace-node-runtime';

let dbAvailable = false;
beforeAll(async () => {
  try {
    await db.select().from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('workspace-chat-listing.integration.test.ts', error);
  }
});
afterEach(() => { batch.calls.length = 0; });

const actorOf = (userId: string) => credentialActor(userId, null);

/**
 * `host` owns the workspace, `author` writes every chat in it, `colleague` is a plain member.
 * The open agent can be viewed by all of them; the closed one, and the author's Imago page, only by some.
 */
async function sharedWorkspace() {
  const lead = await factories.createUser();
  const [host, author, colleague] = await Promise.all([factories.createUser(), factories.createUser(), factories.createUser()]);
  const drive = await factories.createDrive(lead.id);
  for (const person of [host, author, colleague]) await factories.createDriveMember(drive.id, person.id);
  const openAgent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Open agent' });
  const closedAgent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Closed agent', isPrivate: true });
  await provisionHomeDriveIfNeeded(author.id);
  const { agents } = await provisionImagoAgents(author.id);
  const imagoPageId = agents.imago;
  await db.update(pages).set({ title: 'Renamed Imago' }).where(eq(pages.id, imagoPageId));

  const spawned = await spawnSession({ actor: actorOf(host.id), driveId: drive.id, name: 'shared' });
  if (!spawned.ok) throw new Error(spawned.reason);
  const workspaceId = spawned.session.id;

  const chat = async (title: string, agentPageId: string | null, isShared: boolean) => {
    const id = createId();
    await createConversationInSession({ conversationId: id, actor: actorOf(author.id), agentPageId: null, workspaceId, title });
    await db.update(conversations).set({ type: agentPageId === null ? 'client' : 'page', contextId: agentPageId ?? drive.id, isShared }).where(eq(conversations.id, id));
    return id;
  };
  const chats = {
    open: await chat('open private', openAgent.id, false),
    openShared: await chat('open shared', openAgent.id, true),
    closed: await chat('closed private', closedAgent.id, false),
    closedShared: await chat('closed shared', closedAgent.id, true),
    imago: await chat('imago private', imagoPageId, false),
    imagoShared: await chat('imago shared', imagoPageId, true),
    global: await chat('global chat', null, false),
  };
  return { workspaceId, chats, host, author, colleague, openAgent, closedAgent, imagoPageId };
}

type World = Awaited<ReturnType<typeof sharedWorkspace>>;
type Told = { title: string; agent: string | null; unnamed: boolean };

async function treeFor(world: World, userId: string): Promise<Record<string, Told>> {
  const { targets } = await readWorkspaceNodes(world.workspaceId, actorOf(userId));
  return Object.fromEntries(Object.entries(world.chats).map(([name, id]) => {
    const target = targets.find((entry) => entry.id === id);
    if (!target) throw new Error(`no target for ${name}`);
    return [name, { title: target.title, agent: target.agentPageId, unnamed: target.agentUnnamed === true }];
  }));
}

describe('the chats of a shared workspace', () => {
  it('names an agent to the people who may view its page, and a shared title to the same people', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    const { openAgent, colleague } = world;
    const hidden = { title: PRIVATE_THREAD_REDACTION, agent: null, unnamed: true };
    expect(await treeFor(world, colleague.id)).toEqual({
      open: { title: PRIVATE_THREAD_REDACTION, agent: openAgent.id, unnamed: false },
      openShared: { title: 'open shared', agent: openAgent.id, unnamed: false },
      closed: hidden, closedShared: hidden, imago: hidden, imagoShared: hidden, global: hidden,
    });
  });

  it('shows the owner of the workspace every title, and the agents they may view', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    const unnamed = (title: string) => ({ title, agent: null, unnamed: true });
    expect(await treeFor(world, world.host.id)).toEqual({
      open: { title: 'open private', agent: world.openAgent.id, unnamed: false },
      openShared: { title: 'open shared', agent: world.openAgent.id, unnamed: false },
      closed: unnamed('closed private'), closedShared: unnamed('closed shared'),
      imago: unnamed('imago private'), imagoShared: unnamed('imago shared'), global: unnamed('global chat'),
    });
  });

  it('always tells the author of a chat its agent', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    const told = await treeFor(world, world.author.id);
    expect(told).toMatchObject({
      closed: { title: 'closed private', agent: world.closedAgent.id, unnamed: false },
      imago: { title: 'imago private', agent: world.imagoPageId, unnamed: false },
      global: { title: 'global chat', agent: null, unnamed: false },
    });
  });

  it('answers a write and the list of workspaces as it answers a read', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    const viewer = actorOf(world.colleague.id);
    const read = await readWorkspaceNodes(world.workspaceId, viewer);
    const written = await applyWorkspaceNodeWrite({ workspaceId: world.workspaceId, baseRev: read.rev - 1, put: [], drop: [createId()], viewer });
    if (!('snapshot' in written)) throw new Error(written.status);
    expect(written.snapshot.targets).toEqual(read.targets);
    expect((await readWorkspaceNodesBulk([world.workspaceId], viewer)).get(world.workspaceId)?.targets).toEqual(read.targets);
  });

  it('asks for every page at once, and for none when the chats are all the viewer\'s own', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    batch.calls.length = 0;
    await readWorkspaceNodes(world.workspaceId, actorOf(world.colleague.id));
    expect(batch.calls.map((ids) => ids.sort())).toEqual([[world.openAgent.id, world.closedAgent.id, world.imagoPageId].sort()]);
    batch.calls.length = 0;
    await readWorkspaceNodes(world.workspaceId, actorOf(world.author.id));
    expect(batch.calls).toEqual([]);
  });

  it('lists the same in the conversations of a workspace', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    const listed = (await listSessionConversationsBulk([world.workspaceId], actorOf(world.host.id))).get(world.workspaceId) ?? [];
    const byId = new Map(listed.map((entry) => [entry.conversationId, entry]));
    expect(byId.get(world.chats.open)).toMatchObject({ agentPageId: world.openAgent.id });
    expect(byId.get(world.chats.open)).not.toHaveProperty('agentUnnamed');
    for (const id of [world.chats.closed, world.chats.imago, world.chats.imagoShared, world.chats.global]) {
      expect(byId.get(id)).toMatchObject({ agentPageId: null, agentUnnamed: true });
    }
  });

  it('list_sessions agrees, in the current workspace and in the others', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    const deps = buildSessionToolsDeps();
    const actor = actorOf(world.colleague.id);
    const own = { agentId: world.openAgent.id, title: 'Open agent' };
    const expected = {
      open: [PRIVATE_THREAD_REDACTION, own], openShared: ['open shared', own],
      closed: [PRIVATE_THREAD_REDACTION, null], closedShared: [PRIVATE_THREAD_REDACTION, null],
      imago: [PRIVATE_THREAD_REDACTION, null], imagoShared: [PRIVATE_THREAD_REDACTION, null],
      global: [PRIVATE_THREAD_REDACTION, null],
    };
    const here = await deps.listWorkspaceWorkers({ workspaceId: world.workspaceId, callerConversationId: createId(), actor });
    const shared = (await deps.listSharedWorkspaces({ actor })).find((entry) => entry.workspaceId === world.workspaceId);
    for (const workers of [here.workers, shared?.workers ?? []]) {
      expect(Object.fromEntries(Object.entries(world.chats).map(([name, id]) => {
        const worker = workers.find((entry) => entry.sessionId === id);
        return [name, [worker?.name, worker?.agent]];
      }))).toEqual(expected);
    }

    const hosted = (await deps.listOwnWorkspaces({ actor: actorOf(world.host.id) })).find((entry) => entry.workspaceId === world.workspaceId);
    expect(hosted?.workers.find((entry) => entry.sessionId === world.chats.imago)).toMatchObject({ name: 'imago private', agent: null });
    const authored = await deps.listWorkspaceWorkers({ workspaceId: world.workspaceId, callerConversationId: createId(), actor: actorOf(world.author.id) });
    expect(authored.workers.find((entry) => entry.sessionId === world.chats.imago)?.agent).toEqual({ agentId: world.imagoPageId, title: 'Renamed Imago' });
  });

  it('read_session reaches what the list shows by name, and the owner of the workspace reads all of it', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    const tools = createSessionTools(buildSessionToolsDeps());
    const reads = async (userId: string) => {
      const answers: Record<string, boolean> = {};
      for (const [name, sessionId] of Object.entries(world.chats)) {
        const result = await tools.read_session.execute?.({ sessionId }, { toolCallId: createId(), messages: [], experimental_context: { userId, accessActor: actorOf(userId) } });
        answers[name] = (result as { success: boolean }).success;
      }
      return answers;
    };
    const all = { open: true, openShared: true, closed: true, closedShared: true, imago: true, imagoShared: true, global: true };
    const none = { open: false, openShared: false, closed: false, closedShared: false, imago: false, imagoShared: false, global: false };
    expect(await reads(world.colleague.id)).toEqual({ ...none, openShared: true });
    expect(await reads(world.host.id)).toEqual(all);
    expect(await reads(world.author.id)).toEqual(all);
  });

  it('send_session and kill_session reach the chats read_session does; stopping one is for its author and who runs the drive or workspace', async () => {
    if (!dbAvailable) return;
    const world = await sharedWorkspace();
    const sent: string[] = [];
    const stopped: string[] = [];
    const tools = createSessionTools({
      ...buildSessionToolsDeps(),
      dispatch: async ({ conversationId }) => { sent.push(conversationId); return { ok: true, waited: false }; },
      killWorker: async ({ conversationId }) => { stopped.push(conversationId); return { ok: true, spriteTornDown: false }; },
    });
    const useAll = async (userId: string) => {
      sent.length = 0;
      stopped.length = 0;
      for (const sessionId of Object.values(world.chats)) {
        const options = { toolCallId: createId(), messages: [], experimental_context: { userId, accessActor: actorOf(userId) } };
        await tools.send_session.execute?.({ sessionId, input: 'hello' }, options);
        await tools.kill_session.execute?.({ sessionId }, options);
      }
      return { sent: [...sent], stopped: [...stopped] };
    };
    const all = Object.values(world.chats);
    expect(await useAll(world.colleague.id)).toEqual({ sent: [world.chats.openShared], stopped: [] });
    expect(await useAll(world.host.id)).toEqual({ sent: all, stopped: all });
    expect(await useAll(world.author.id)).toEqual({ sent: all, stopped: all });
  });
});
