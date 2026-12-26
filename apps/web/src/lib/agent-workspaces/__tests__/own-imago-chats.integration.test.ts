// @vitest-environment node
/**
 * A chat on the person's own Imago page and a chat on no page, side by side in the same workspaces: who may put one
 * there, what it may do there, who pays and what ends it. Every case asks both and expects one answer.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db, pool } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { agentWorkspaceNodes } from '@pagespace/db/schema/agent-workspace-nodes';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { driveMembers } from '@pagespace/db/schema/members';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { storeImagoDriveChoice } from '@pagespace/lib/agents/imago-reach';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { automationActor, credentialActor } from '@pagespace/lib/permissions/access-actor';

const countCreated = vi.hoisted(() => vi.fn());
vi.mock('@/lib/monitoring/conversation-use', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/monitoring/conversation-use')>()), countCreated,
}));

import { POST as openWorkspace } from '@/app/api/agent-workspaces/route';
import { POST as addChat } from '@/app/api/agent-workspaces/[workspaceId]/conversations/route';
import { POST as claimChat } from '@/app/api/agent-workspaces/[workspaceId]/conversations/[conversationId]/claim/route';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { resolveAssistantWorkspaceAccess } from '@/lib/drive-envs/assistant-environment-policy';
import { resolveUserAssistantIdentity } from '@/lib/ai/core/user-assistant-identity';
import { canActorViewPage } from '@/lib/ai/tools/actor-permissions';
import { productionResolveEnvironmentTarget, productionSandboxGate, resolveSandboxActorContext } from '@/lib/ai/tools/sandbox-tools-runtime';
import { buildSessionToolsDeps } from '@/lib/ai/tools/session-tools-runtime';
import { createSessionTools } from '@/lib/ai/tools/session-tools';
import { ensureTestDb } from '@/test/ensure-test-db';
import { authorizePaneTargets, paneScopeDeps } from '../authorize-pane-scope';
import { claimConversationInSession, createConversationInSession, endSession, findSessionRecord, spawnSession } from '../agent-workspaces-runtime';
import { AgentNotInSessionDriveError, ConversationUnavailableError } from '../create-conversation-in-workspace';
import { resolveSessionPayer } from '../session-payer';
import { readWorkspaceNodes } from '../workspace-node-runtime';

const KINDS = ['a chat on no page', 'a chat on the own Imago page'] as const;
type Kind = (typeof KINDS)[number];

const actorOf = (userId: string) => credentialActor(userId, null);

async function browserOf(userId: string) {
  const token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('expected a browser session');
  return (body: object) => new Request('http://localhost:3000/x', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', origin: 'http://localhost:3000',
      cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'x-csrf-token': generateCSRFToken(claims.sessionId),
    },
    body: JSON.stringify(body),
  });
}

async function makeWorld() {
  const [lead, host, person, stranger] = await Promise.all([
    factories.createUser({ subscriptionTier: 'pro' }), factories.createUser(), factories.createUser(), factories.createUser(),
  ]);
  const drive = await factories.createDrive(lead.id);
  const elsewhere = await factories.createDrive(person.id);
  for (const member of [host, person]) await factories.createDriveMember(drive.id, member.id);
  const page = await factories.createPage(drive.id, { type: 'DOCUMENT', title: 'Plan' });
  const farAgent = await factories.createPage(elsewhere.id, { type: 'AI_CHAT', title: 'Far agent' });
  const imagoOf = async (userId: string) => {
    await provisionHomeDriveIfNeeded(userId);
    return (await provisionImagoAgents(userId)).agents.imago;
  };
  return {
    lead, host, person, stranger, drive, page, farAgent,
    imagoPageId: await imagoOf(person.id), strangersImagoPageId: await imagoOf(stranger.id), browser: await browserOf(person.id),
  };
}
let world: Awaited<ReturnType<typeof makeWorld>>;

const setting = (enabled: boolean) => db.insert(featureFlagUserOverrides).values({ flagKey: 'assistant_page_chats', userId: world.person.id, enabled })
  .onConflictDoUpdate({ target: [featureFlagUserOverrides.flagKey, featureFlagUserOverrides.userId], set: { enabled } });

/** An ordinary workspace of the drive, on no environment. */
async function workspaceOf(ownerId: string, driveId: string | null = world.drive.id): Promise<string> {
  const spawned = await spawnSession({ actor: actorOf(ownerId), driveId, name: 'Shared' });
  if (!spawned.ok) throw new Error(spawned.reason);
  return spawned.session.id;
}
const pageOf = (kind: Kind) => (kind === KINDS[0] ? null : world.imagoPageId);
async function looseChat(contextId: string | null): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({ id, userId: world.person.id, type: contextId ? 'page' : 'global', contextId });
  return id;
}
const create = (workspaceId: string, agentPageId: string | null, conversationId = createId()) =>
  createConversationInSession({ conversationId, actor: actorOf(world.person.id), agentPageId, workspaceId });
const claim = (workspaceId: string, conversationId: string) =>
  claimConversationInSession({ conversationId, actor: actorOf(world.person.id), workspaceId });
const rowOf = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0];
async function holderOf(conversationId: string): Promise<string | null> {
  const [node] = await db.select({ rootId: agentWorkspaceNodes.rootId }).from(agentWorkspaceNodes)
    .where(and(eq(agentWorkspaceNodes.targetKind, 'chat'), eq(agentWorkspaceNodes.targetId, conversationId)));
  return node?.rootId ?? null;
}
const chatIn = async (workspaceId: string, kind: Kind) => {
  const id = await looseChat(pageOf(kind));
  expect(await claim(workspaceId, id)).toBe('claimed');
  return id;
};
const contextOf = (kind: Kind, conversationId: string) => ({
  userId: world.person.id, accessActor: actorOf(world.person.id), conversationId,
  chatSource: kind === KINDS[0] ? { type: 'global' as const } : { type: 'page' as const, agentPageId: world.imagoPageId },
});
/** Whether a command would run in the chat's own workspace, asked as `bash` asks. */
async function mayRunCode(kind: Kind, conversationId: string): Promise<boolean> {
  const actor = actorOf(world.person.id);
  const ctx = await resolveSandboxActorContext(contextOf(kind, conversationId));
  if ('error' in ctx) return false;
  const own = await productionResolveEnvironmentTarget({ ctx, actor, environmentId: conversationId });
  return own.ok && (await productionSandboxGate({ ...ctx, homeEnvId: undefined, ...own.payer, driveId: own.payer.gateDriveId }, actor)).ok;
}
const leaveDrive = () => db.delete(driveMembers)
  .where(and(eq(driveMembers.driveId, world.drive.id), eq(driveMembers.userId, world.person.id)));
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });

beforeAll(ensureTestDb);
beforeEach(async () => {
  vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
  vi.stubEnv('WEB_APP_URL', 'http://localhost:3000');
  world = await makeWorld();
  countCreated.mockClear();
});
const seeded: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  seeded.push(world.lead.id, world.host.id, world.person.id, world.stranger.id);
});
afterAll(async () => {
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

describe.each(KINDS)('%s', { timeout: 20_000 }, (kind) => {
  it("is started in and moved into the person's own workspace and a colleague's, by the routes", async () => {
    await setting(kind === KINDS[1]);
    for (const ownerId of [world.person.id, world.host.id]) {
      const workspaceId = await workspaceOf(ownerId);
      const added = await addChat(world.browser({}), params({ workspaceId }));
      expect(added.status).toBe(201);
      const body = await added.json();
      expect(body).toEqual({ conversationId: expect.any(String), agentPageId: pageOf(kind) });
      expect(await rowOf(body.conversationId)).toMatchObject({ userId: world.person.id, contextId: pageOf(kind), isShared: false });
      expect(await holderOf(body.conversationId)).toBe(workspaceId);

      const moved = await looseChat(pageOf(kind));
      const response = await claimChat(world.browser({}), params({ workspaceId, conversationId: moved }));
      expect(response.status).toBeLessThan(300);
      expect(await holderOf(moved)).toBe(workspaceId);
    }
  });

  it('is refused in a workspace the person cannot open', async () => {
    await setting(kind === KINDS[1]);
    const theirs = await factories.createDrive(world.stranger.id);
    const workspaceId = await workspaceOf(world.stranger.id, theirs.id);
    const moved = await looseChat(pageOf(kind));
    expect((await addChat(world.browser({}), params({ workspaceId }))).status).toBe(404);
    expect((await claimChat(world.browser({}), params({ workspaceId, conversationId: moved }))).status).toBe(404);
    expect(await holderOf(moved)).toBeNull();
  });

  it('is refused once the person has left the drive', async () => {
    await setting(kind === KINDS[1]);
    const workspaceId = await workspaceOf(world.host.id);
    const moved = await looseChat(pageOf(kind));
    await leaveDrive();
    expect((await addChat(world.browser({}), params({ workspaceId }))).status).toBe(404);
    expect((await claimChat(world.browser({}), params({ workspaceId, conversationId: moved }))).status).toBe(404);
    expect(await holderOf(moved)).toBeNull();
  });

  it('is refused by the write itself when the person left the drive after the route looked', async () => {
    const workspaceId = await workspaceOf(world.host.id);
    const [moved, born] = [await looseChat(pageOf(kind)), createId()];
    // What the routes call once they have let the person in.
    await leaveDrive();
    expect(await claim(workspaceId, moved)).toBe('not_found');
    await expect(create(workspaceId, pageOf(kind), born)).rejects.toBeInstanceOf(ConversationUnavailableError);
    expect([await holderOf(moved), await holderOf(born)]).toEqual([null, null]);
    expect(await rowOf(born)).toBeUndefined();
  });

  it('may join a workspace of a drive Imago is kept out of, and do nothing there', async () => {
    await setting(kind === KINDS[1]);
    await storeImagoDriveChoice(db, world.person.id, world.drive.id, false);
    const workspaceId = await workspaceOf(world.person.id);
    const actor = actorOf(world.person.id);
    const id = createId();
    await create(workspaceId, pageOf(kind), id);
    expect(await holderOf(id)).toBe(workspaceId);

    expect(await resolveUserAssistantIdentity(actor, id)).not.toBeNull();
    const session = await findSessionRecord(workspaceId);
    expect((await resolveAssistantWorkspaceAccess(actor, session!)).ok).toBe(false);
    expect(await mayRunCode(kind, id)).toBe(false);
    expect(await canActorViewPage(contextOf(kind, id), world.page.id)).toBe(false);
    const deps = buildSessionToolsDeps();
    expect(await deps.findOwnWorkspace(id, actor)).toBeNull();
    expect(await deps.createWorkerSession({
      conversationId: createId(), callerConversationId: id, actor, agentPageId: null, name: 'Worker', workspace: workspaceId, allowedDriveIds: [],
    })).toMatchObject({ ok: false, reason: 'workspace_not_found' });
  });

  it('is judged by the write on the connection that holds the lock', async () => {
    const workspaceId = await workspaceOf(world.host.id);
    const targets = [{ kind: 'chat' as const, targetId: await looseChat(pageOf(kind)) }];
    // On every pool: the packages and the app each have their own in a test.
    const other = vi.spyOn(Object.getPrototypeOf(pool), 'query');
    try {
      expect(await db.transaction((tx) => authorizePaneTargets({ viewer: actorOf(world.person.id), workspaceId, targets }, paneScopeDeps(tx)))).toBe(true);
      expect(other).not.toHaveBeenCalled();
    } finally {
      other.mockRestore();
    }
  });

  it("runs on the plan of the workspace's drive, and follows it to a new owner", async () => {
    const workspaceId = await workspaceOf(world.host.id);
    const id = await chatIn(workspaceId, kind);
    const payer = async () => {
      const context = await resolveSandboxActorContext(contextOf(kind, id));
      if ('error' in context) throw new Error(context.error);
      const session = await findSessionRecord(workspaceId);
      return { tenantId: context.tenantId, tier: context.tier, driveId: context.driveId, kind: context.conversationKind, ...(await resolveSessionPayer(session!)) };
    };
    expect(await payer()).toEqual({ tenantId: world.lead.id, payerId: world.lead.id, tier: 'pro', driveId: world.drive.id, kind: 'global' });
    await db.update(drives).set({ ownerId: world.stranger.id }).where(eq(drives.id, world.drive.id));
    expect(await payer()).toEqual({ tenantId: world.stranger.id, payerId: world.stranger.id, tier: 'free', driveId: world.drive.id, kind: 'global' });
  });

  it('runs nothing and reads nothing there after the person has left the drive', async () => {
    const workspaceId = await workspaceOf(world.host.id);
    const id = await chatIn(workspaceId, kind);
    expect(await mayRunCode(kind, id)).toBe(true);
    expect(await canActorViewPage(contextOf(kind, id), world.page.id)).toBe(true);
    await leaveDrive();
    expect(await mayRunCode(kind, id)).toBe(false);
    expect(await canActorViewPage(contextOf(kind, id), world.page.id)).toBe(false);
    expect((await buildSessionToolsDeps().checkWorkspaceAccess(actorOf(world.person.id), workspaceId)).allowed).toBe(false);
  });

  it('outlives a workspace that is ended, on no workspace, and can join another', async () => {
    const workspaceId = await workspaceOf(world.person.id);
    const id = await chatIn(workspaceId, kind);
    await endSession(workspaceId);
    expect(await holderOf(id)).toBeNull();
    expect(await rowOf(id)).toMatchObject({ isActive: true, contextId: pageOf(kind) });
    expect(await claim(await workspaceOf(world.person.id), id)).toBe('claimed');
  });

  it('is refused by the route once it was deleted from the history, whatever the setting', async () => {
    const workspaceId = await workspaceOf(world.person.id);
    const id = await looseChat(pageOf(kind));
    await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, id));
    for (const enabled of [false, true]) {
      await setting(enabled);
      expect((await addChat(world.browser({ conversationId: id }), params({ workspaceId }))).status).toBe(409);
      expect(await claim(workspaceId, id)).toBe('not_found');
    }
    await expect(create(workspaceId, pageOf(kind), id)).rejects.toBeInstanceOf(ConversationUnavailableError);
    expect(await holderOf(id)).toBeNull();
  });
});

describe('the two kinds in one shared workspace', { timeout: 20_000 }, () => {
  it('read alike to another member and to the workspace owner', async () => {
    const workspaceId = await workspaceOf(world.host.id);
    const lastMessageAt = new Date('2026-01-01T00:00:00.000Z');
    const ids = [await chatIn(workspaceId, KINDS[0]), await chatIn(workspaceId, KINDS[1])];
    await db.update(conversations).set({ title: 'My plans', lastMessageAt }).where(inArray(conversations.id, ids));
    const readBy = async (userId: string) => {
      const { targets } = await readWorkspaceNodes(workspaceId, actorOf(userId));
      return ids.map((id) => {
        const target = targets.find((candidate) => candidate.id === id);
        if (!target) throw new Error('expected the chat in the tree');
        return { ...target, id: 'chat' };
      });
    };
    // The drive's owner is a member here; the host owns the workspace.
    const [member, owner, author] = [await readBy(world.lead.id), await readBy(world.host.id), await readBy(world.person.id)];
    expect(member[1]).toEqual(member[0]);
    expect(member[0].title).not.toBe('My plans');
    expect(owner[1]).toEqual(owner[0]);
    expect(owner[0].title).toBe('My plans');
    expect(author.map((target) => target.agentPageId)).toEqual([null, world.imagoPageId]);
  });
});

describe('a chat on an Imago page that is no longer the person’s live one', { timeout: 20_000 }, () => {
  it.each([
    ['trashed', () => db.update(pages).set({ isTrashed: true }).where(eq(pages.id, world.imagoPageId))],
    ['replaced', async () => {
      const [old] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, world.imagoPageId));
      const next = await factories.createPage(old.driveId, { type: 'AI_CHAT', title: 'Imago' });
      await db.update(userBuiltinAgents).set({ pageId: next.id })
        .where(and(eq(userBuiltinAgents.userId, world.person.id), eq(userBuiltinAgents.key, 'imago')));
    }],
  ])('is refused in a shared workspace when the page was %s', async (_how, change) => {
    const workspaceId = await workspaceOf(world.host.id);
    const id = await looseChat(world.imagoPageId);
    await change();
    expect(await claim(workspaceId, id)).not.toBe('claimed');
    await expect(create(workspaceId, world.imagoPageId)).rejects.toThrow();
    await expect(create(workspaceId, null, id)).rejects.toBeInstanceOf(ConversationUnavailableError);
    expect(await holderOf(id)).toBeNull();
  });
});

describe('any other agent from another drive', { timeout: 20_000 }, () => {
  it("is refused as before, someone else's Imago page included", async () => {
    const workspaceId = await workspaceOf(world.host.id);
    for (const pageId of [world.farAgent.id, world.strangersImagoPageId]) {
      await expect(create(workspaceId, pageId)).rejects.toBeInstanceOf(AgentNotInSessionDriveError);
      expect(await claim(workspaceId, await looseChat(pageId))).toBe('cross_drive_denied');
    }
  });
});

describe('a chat asked for without an agent', { timeout: 20_000 }, () => {
  it('gets the same new workspace with the setting on and off', async () => {
    const open = async (enabled: boolean, body: object) => {
      await setting(enabled);
      const response = await openWorkspace(world.browser(body));
      expect(response.status).toBe(201);
      const answer = await response.json();
      const session = await findSessionRecord(answer.session.workspaceId);
      const { name, driveId, envId } = session!;
      await db.update(agentWorkspaces).set({ name: 'Taken' }).where(eq(agentWorkspaces.id, session!.id));
      expect(answer.agentPageId).toBe(enabled ? world.imagoPageId : null);
      expect((await rowOf(answer.conversationId)).contextId).toBe(answer.agentPageId);
      return { name, driveId, envId };
    };
    for (const body of [{}, { driveId: world.drive.id }]) {
      const off = await open(false, body);
      expect(off.name).toBe('Imago');
      expect(await open(true, body)).toEqual(off);
    }
    expect(countCreated).toHaveBeenCalledTimes(2);
  });

  it('keeps its place when it is asked for again after the setting changed', async () => {
    const workspaceId = await workspaceOf(world.person.id);
    const [onPage, onNone] = [await looseChat(world.imagoPageId), await looseChat(null)];
    await setting(false);
    expect(await create(workspaceId, null, onPage)).toEqual({ agentPageId: world.imagoPageId });
    await setting(true);
    expect(await create(workspaceId, null, onNone)).toEqual({ agentPageId: null });
    expect((await rowOf(onNone)).type).toBe('global');
  });

  it("does not take over another person's chat", async () => {
    const workspaceId = await workspaceOf(world.person.id);
    await setting(true);
    for (const contextId of [null, world.strangersImagoPageId]) {
      const id = createId();
      await db.insert(conversations).values({ id, userId: world.stranger.id, type: contextId ? 'page' : 'global', contextId });
      await expect(create(workspaceId, null, id)).rejects.toBeInstanceOf(ConversationUnavailableError);
      expect(await holderOf(id)).toBeNull();
    }
  });
});

describe('spawn_session without an agent', { timeout: 20_000 }, () => {
  const spawn = async (extra: object = {}) => {
    const caller = await looseChat(null);
    const dispatch = vi.fn(async () => ({ ok: true as const, waited: false as const }));
    const tools = createSessionTools({ ...buildSessionToolsDeps(), dispatch });
    const result = await tools.spawn_session.execute?.(
      { name: 'Worker', prompt: 'Do it', workspace: 'new' },
      { toolCallId: 'spawn', messages: [], experimental_context: { ...contextOf(KINDS[0], caller), ...extra } },
    );
    return { result, dispatch };
  };

  it.each([false, true])('makes and starts the worker, with the setting %s', async (enabled) => {
    await setting(enabled);
    const { result, dispatch } = await spawn();
    const agent = enabled ? world.imagoPageId : null;
    expect(result).toMatchObject({ success: true, agent });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ agentPageId: agent }));
    expect(countCreated).toHaveBeenCalledTimes(enabled ? 0 : 1);
    const session = await findSessionRecord((result as { workspaceId: string }).workspaceId);
    expect(session?.name).toBe('Imago');
  });

  it.each([
    ['a key limited to a drive', () => ({ mcpAllowedDriveIds: [world.drive.id] })],
    ['a scheduled run', () => ({ accessActor: automationActor(world.person.id, 'workflow', { kind: 'drives', driveIds: [world.drive.id] }) })],
  ])('is refused to %s with the same words, before any chat is made', async (_who, extra) => {
    const answers = [];
    for (const enabled of [false, true]) {
      await setting(enabled);
      const { result, dispatch } = await spawn(extra());
      expect(dispatch).not.toHaveBeenCalled();
      answers.push(result);
    }
    expect(answers[0]).toMatchObject({ success: false });
    expect(answers[1]).toEqual(answers[0]);
    const chats = await db.select({ contextId: conversations.contextId }).from(conversations).where(eq(conversations.userId, world.person.id));
    expect(chats.map((chat) => chat.contextId)).toEqual([null, null]);
  });
});
