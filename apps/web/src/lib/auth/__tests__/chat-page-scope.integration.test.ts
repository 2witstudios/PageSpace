// @vitest-environment node
/**
 * A built-in Imago page's chats need an account-level key: the real routes and
 * the real tools, with real keys, against a real Postgres.
 *
 * The key under test is limited to the drive the Imago page sits in, so the page
 * itself is inside its scope and only the rule answers. Each door is also tried
 * on an ordinary agent page of the same drive, which stays open to that key, and
 * with an all-drives key, which stays open on both.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { automationActor, credentialActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { sessionRepository } from '@/lib/repositories/session-repository';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { ensureTestDb } from '@/test/ensure-test-db';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import * as list from '@/app/api/ai/page-agents/[agentId]/conversations/route';
import * as one from '@/app/api/ai/page-agents/[agentId]/conversations/[conversationId]/route';
import * as thread from '@/app/api/ai/page-agents/[agentId]/conversations/[conversationId]/messages/route';
import * as threadMessage from '@/app/api/ai/page-agents/[agentId]/conversations/[conversationId]/messages/[messageId]/route';
import * as consult from '@/app/api/ai/page-agents/consult/route';
import * as pageMessages from '@/app/api/ai/chat/messages/route';
import * as pageMessage from '@/app/api/ai/chat/messages/[messageId]/route';
import * as undo from '@/app/api/ai/chat/messages/[messageId]/undo/route';
import * as completions from '@/app/api/v1/chat/completions/route';
import * as v1List from '@/app/api/v1/conversations/route';
import * as v1One from '@/app/api/v1/conversations/[id]/route';
import * as activityFeed from '@/app/api/activities/route';
// After the routes: a tool module imported first would enter the tool registry's import cycle half way.
import { activityTools } from '@/lib/ai/tools/activity-tools';
import { agentCommunicationTools, executeAskAgent } from '@/lib/ai/tools/agent-communication-tools';
import { pageReadTools } from '@/lib/ai/tools/page-read-tools';
import { searchTools } from '@/lib/ai/tools/search-tools';
import { createSessionTools, type SessionToolsDeps } from '@/lib/ai/tools/session-tools';
import { buildSessionToolsDeps } from '@/lib/ai/tools/session-tools-runtime';
import { createConversationInSession, spawnSession } from '@/lib/agent-workspaces/agent-workspaces-runtime';

interface Chats { pageId: string; conversationId: string; messageId: string; clientThreadId: string; activityId: string; text: string }

let userId: string;
let homeId: string;
let driveKey: string;
let accountKey: string;
let cookie: string;
let imago: Chats;
let plain: Chats;
/** A page that was made as an Imago agent and has no `user_builtin_agents` row any more. */
let former: Chats;
let accountWide: { conversationId: string; messageId: string };

async function mintKey(scope: string[]): Promise<string> {
  const token = `mcp_${randomBytes(24).toString('hex')}`;
  await sessionRepository.createMcpTokenWithDriveScopes({
    userId, tokenHash: hashToken(token), tokenPrefix: token.slice(0, 12), name: 'chat-page-scope',
    isScoped: scope.length > 0, drives: scope.map((id) => ({ id, role: null })),
  });
  return token;
}

async function seedChats(pageId: string, text: string): Promise<Chats> {
  const conversationId = createId();
  const clientThreadId = createId();
  const messageId = createId();
  await db.insert(conversations).values([
    { id: conversationId, userId, type: 'page', contextId: pageId },
    { id: clientThreadId, userId, type: 'client', contextId: homeId, agentPageId: pageId },
  ]);
  await db.insert(messages).values([
    { id: messageId, conversationId, userId, role: 'user', content: text },
    { id: createId(), conversationId: clientThreadId, userId, role: 'user', content: text },
  ]);
  const activityId = createId();
  await db.insert(activityLogs).values({
    id: activityId, timestamp: new Date(), userId, actorEmail: 'someone@example.com', operation: 'message_update',
    resourceType: 'message', resourceId: messageId, driveId: homeId, pageId,
    previousValues: { content: 'before' }, newValues: { content: text }, metadata: { conversationType: 'ai_chat' },
  });
  return { pageId, conversationId, messageId, clientThreadId, activityId, text };
}

beforeAll(async () => {
  await ensureTestDb();
  userId = (await factories.createUser()).id;
  homeId = (await factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
  const { agents } = await provisionImagoAgents(userId);
  const agent = await factories.createPage(homeId, { title: 'Plain', type: 'AI_CHAT' });
  imago = await seedChats(agents.imago, 'marker-imago');
  plain = await seedChats(agent.id, 'marker-plain');
  const old = await factories.createPage(homeId, { title: 'Renamed since', type: 'AI_CHAT' });
  await db.insert(activityLogs).values({
    id: createId(), timestamp: new Date(), userId, actorEmail: 'someone@example.com', operation: 'create', resourceType: 'page',
    resourceId: old.id, resourceTitle: 'Imago Planner', driveId: homeId, pageId: old.id, changeGroupId: createId(), changeGroupType: 'system',
  });
  former = await seedChats(old.id, 'marker-former');
  accountWide = { conversationId: createId(), messageId: createId() };
  await db.insert(conversations).values({ id: accountWide.conversationId, userId, type: 'global' });
  await db.insert(messages).values({ id: accountWide.messageId, conversationId: accountWide.conversationId, userId, role: 'user', content: 'x' });
  driveKey = await mintKey([homeId]);
  accountKey = await mintKey([]);
  const session = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  cookie = `${COOKIE_CONFIG.session.name}=${session}`;
});

afterAll(async () => {
  if (!userId) return;
  await db.delete(activityLogs).where(eq(activityLogs.userId, userId));
  await deleteDrives(eq(drives.ownerId, userId));
  await db.delete(users).where(inArray(users.id, [userId]));
});

const request = (path: string, headers: Record<string, string>, method = 'GET', body?: unknown) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

type Door = (chats: Chats, headers: Record<string, string>) => Promise<Response>;

const READS: Record<string, Door> = {
  'list a page agent\'s conversations': (c, h) => list.GET(request('/x', h), params({ agentId: c.pageId })),
  'read a conversation\'s messages': (c, h) =>
    thread.GET(request('/x', h), params({ agentId: c.pageId, conversationId: c.conversationId })),
  'read a page\'s chat messages': (c, h) =>
    pageMessages.GET(request(`/api/ai/chat/messages?pageId=${c.pageId}&conversationId=${c.conversationId}`, h)),
  'preview an undo': (c, h) => undo.GET(request('/x', h), params({ messageId: c.messageId })),
};
const V1_READ: Door = (c, h) => v1One.GET(request('/x', h), params({ id: c.clientThreadId }));

const WRITES: Record<string, Door> = {
  'start a conversation': (c, h) => list.POST(request('/x', h, 'POST', {}), params({ agentId: c.pageId })),
  'rename a conversation': (c, h) =>
    one.PATCH(request('/x', h, 'PATCH', { title: 'x' }), params({ agentId: c.pageId, conversationId: c.conversationId })),
  'delete a conversation': (c, h) =>
    one.DELETE(request('/x', h, 'DELETE'), params({ agentId: c.pageId, conversationId: c.conversationId })),
  'edit a message in a conversation': (c, h) =>
    threadMessage.PATCH(request('/x', h, 'PATCH', { content: 'x' }), params({ agentId: c.pageId, conversationId: c.conversationId, messageId: c.messageId })),
  'delete a message in a conversation': (c, h) =>
    threadMessage.DELETE(request('/x', h, 'DELETE'), params({ agentId: c.pageId, conversationId: c.conversationId, messageId: c.messageId })),
  'edit a chat message': (c, h) => pageMessage.PATCH(request('/x', h, 'PATCH', { content: 'x' }), params({ messageId: c.messageId })),
  'delete a chat message': (c, h) => pageMessage.DELETE(request('/x', h, 'DELETE'), params({ messageId: c.messageId })),
  'undo': (c, h) => undo.POST(request('/x', h, 'POST', { mode: 'messages_only' }), params({ messageId: c.messageId })),
  'consult the agent': (c, h) => consult.POST(request('/x', h, 'POST', { agentId: c.pageId, question: 'x' })),
  'ask for a completion': (c, h) =>
    completions.POST(request('/x', h, 'POST', { model: `ps-agent://${c.pageId}`, messages: [{ role: 'user', content: 'x' }] })),
  'delete a client thread': (c, h) => v1One.DELETE(request('/x', h, 'DELETE'), params({ id: c.clientThreadId })),
};

describe('routes, with a key limited to the drive the page sits in', () => {
  it.each(Object.entries({ ...READS, 'read a client thread': V1_READ, ...WRITES }))('%s: should refuse on the Imago page', async (_name, door) => {
    const response = await door(imago, bearer(driveKey));

    expect(response.status, await response.clone().text()).toBe(403);
    expect((await response.json()).code).toBe('token_scope_refused');
  });

  it.each(Object.entries({ ...READS, 'read a client thread': V1_READ, ...WRITES }))('%s: should refuse on a former Imago page', async (_name, door) => {
    const response = await door(former, bearer(driveKey));
    expect(response.status, await response.clone().text()).toBe(403);
  });

  it('undo: should refuse on an account-wide chat, to preview and to run', async () => {
    const target = params({ messageId: accountWide.messageId });
    for (const response of [
      await undo.GET(request('/x', bearer(driveKey)), target),
      await undo.POST(request('/x', bearer(driveKey), 'POST', { mode: 'messages_only' }), target),
    ]) {
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe('token_scope_refused');
    }
    const [message] = await db.select().from(messages).where(eq(messages.id, accountWide.messageId));
    expect(message.isActive).toBe(true);
    for (const headers of [bearer(accountKey), { cookie }]) {
      expect((await undo.GET(request('/x', headers), target)).status).toBe(200);
    }
  });

  it('should have changed nothing', async () => {
    const [conversation] = await db.select().from(conversations).where(eq(conversations.id, imago.conversationId));
    const [message] = await db.select().from(messages).where(eq(messages.id, imago.messageId));
    expect(conversation).toMatchObject({ isActive: true, title: null });
    expect(message).toMatchObject({ isActive: true, content: imago.text });
  });

  it.each(Object.entries({ ...READS, 'read a client thread': V1_READ }))('%s: should still answer on an ordinary agent page', async (_name, door) => {
    const response = await door(plain, bearer(driveKey));
    expect(response.status, await response.clone().text()).toBe(200);
  });
});

describe('routes, with a credential for the whole account', () => {
  it.each(Object.entries({ ...READS, 'read a client thread': V1_READ }))('%s: should answer an all-drives key on the Imago page', async (_name, door) => {
    const response = await door(imago, bearer(accountKey));
    expect(response.status, await response.clone().text()).toBe(200);
  });

  it.each(Object.entries(READS))('%s: should answer the signed-in owner on the Imago page', async (_name, door) => {
    const response = await door(imago, { cookie });
    expect(response.status, await response.clone().text()).toBe(200);
  });
});

describe('a completion that names a conversation of another page', () => {
  const ask = (conversationId: string, history: boolean, key = driveKey) =>
    completions.POST(request('/x', bearer(key), 'POST', {
      model: `ps-agent://${plain.pageId}`, messages: [{ role: 'user', content: 'x' }], conversation_id: conversationId, client_manages_history: history,
    }));
  const stored = () => db.select({ id: messages.id }).from(messages).where(eq(messages.userId, userId));

  describe.each([['the server keeps the history', false], ['the client keeps the history', true]])('%s', (_name, history) => {
    it('should refuse, and save and stamp nothing', async () => {
      const accountWide = createId();
      const otherAgent = await factories.createPage(homeId, { title: 'Other', type: 'AI_CHAT' });
      const elsewhere = createId();
      await db.insert(conversations).values([
        { id: accountWide, userId, type: 'global' },
        { id: elsewhere, userId, type: 'page', contextId: otherAgent.id },
      ]);
      const before = await stored();

      for (const id of [imago.conversationId, imago.clientThreadId, former.conversationId, accountWide, elsewhere]) {
        for (const key of [driveKey, accountKey]) {
          const response = await ask(id, history, key);
          expect(response.status, await response.clone().text()).toBe(404);
        }
      }

      expect(await stored()).toHaveLength(before.length);
      const [row] = await db.select().from(conversations).where(eq(conversations.id, accountWide));
      expect(row.agentPageId).toBeNull();
    });

    it('should go on with the page\'s own conversation, and claim a client thread no agent has yet', async () => {
      const unclaimed = createId();
      await db.insert(conversations).values({ id: unclaimed, userId, type: 'client', contextId: homeId });

      for (const id of [plain.conversationId, plain.clientThreadId, unclaimed]) {
        expect((await ask(id, history)).status).not.toBe(404);
      }
      const [row] = await db.select().from(conversations).where(eq(conversations.id, unclaimed));
      expect(row.agentPageId).toBe(plain.pageId);
      await db.delete(conversations).where(eq(conversations.id, unclaimed));
    });

    it('should leave a client thread used once with Imago closed to the limited key', async () => {
      const id = createId();
      await db.insert(conversations).values({ id, userId, type: 'client', contextId: homeId });
      const first = await completions.POST(request('/x', bearer(accountKey), 'POST', {
        model: `ps-agent://${imago.pageId}`, messages: [{ role: 'user', content: 'x' }], conversation_id: id, client_manages_history: history,
      }));
      expect([403, 404], await first.clone().text()).not.toContain(first.status);

      const listed = await v1List.GET(request('/api/v1/conversations', bearer(driveKey)));
      expect(await listed.text()).not.toContain(id);
      expect((await v1One.GET(request('/x', bearer(driveKey)), params({ id }))).status).toBe(403);
      expect((await v1One.DELETE(request('/x', bearer(driveKey), 'DELETE'), params({ id }))).status).toBe(403);
      for (const mode of [false, true]) expect((await ask(id, mode)).status).toBe(404);

      const [row] = await db.select().from(conversations).where(eq(conversations.id, id));
      expect(row).toMatchObject({ agentPageId: imago.pageId, isActive: true });
      await db.delete(conversations).where(eq(conversations.id, id));
    });

    it('should let only the page that won go on when two agents claim a thread at once', async () => {
      const id = createId();
      await db.insert(conversations).values({ id, userId, type: 'client', contextId: homeId });
      const { conversationRepository } = await import('@/lib/repositories/conversation-repository');
      const read = conversationRepository.getConversation.bind(conversationRepository);
      const spy = vi.spyOn(conversationRepository, 'getConversation').mockImplementationOnce(async (conversationId) => {
        const row = await read(conversationId);
        await conversationRepository.stampClientConversationPage(conversationId, imago.pageId);
        return row;
      });
      const before = await stored();
      try {
        expect((await ask(id, history)).status).toBe(404);
      } finally {
        spy.mockRestore();
      }
      expect(await stored()).toHaveLength(before.length);
      await db.delete(conversations).where(eq(conversations.id, id));
    });

    it('should refuse a client thread no agent has yet when it was opened in a drive the key cannot use', async () => {
      const other = await factories.createDrive(userId);
      const unclaimed = createId();
      await db.insert(conversations).values({ id: unclaimed, userId, type: 'client', contextId: other.id });
      const before = await stored();

      expect((await ask(unclaimed, history)).status).toBe(403);
      expect((await db.select().from(conversations).where(eq(conversations.id, unclaimed)))[0].agentPageId).toBeNull();
      expect(await stored()).toHaveLength(before.length);
      expect((await ask(unclaimed, history, accountKey)).status).not.toBe(403);

      await db.delete(conversations).where(eq(conversations.id, unclaimed));
    });
  });
});

describe('lists that span pages', () => {
  const threadIds = async (key: string) => {
    const response = await v1List.GET(request('/api/v1/conversations', bearer(key)));
    return (await response.json()).data.map((row: { id: string }) => row.id);
  };
  const feedIds = async (headers: Record<string, string>) => {
    const response = await activityFeed.GET(request(`/api/activities?context=drive&driveId=${homeId}`, headers));
    expect(response.status).toBe(200);
    return (await response.json()).activities.map((row: { id: string }) => row.id);
  };

  it('client threads: should leave out the Imago ones for the limited key only', async () => {
    expect(await threadIds(driveKey)).toEqual([plain.clientThreadId]);
    expect(await threadIds(accountKey)).toEqual(expect.arrayContaining([plain.clientThreadId, imago.clientThreadId, former.clientThreadId]));
  });

  it('the activity feed: should leave out the Imago chat rows for the limited key only', async () => {
    const limited = await feedIds(bearer(driveKey));
    expect(limited).toContain(plain.activityId);
    expect(limited).not.toContain(imago.activityId);
    expect(limited).not.toContain(former.activityId);
    for (const headers of [bearer(accountKey), { cookie }]) {
      expect(await feedIds(headers)).toEqual(expect.arrayContaining([plain.activityId, imago.activityId]));
    }
  });
});

describe('tools', () => {
  const context = (limited: boolean): ToolExecutionContext => ({
    userId, accessActor: credentialActor(userId, null), conversationId: createId(),
    ...(limited && { mcpAllowedDriveIds: [homeId] }),
  } as ToolExecutionContext);
  const run = async (tool: unknown, input: unknown, limited: boolean): Promise<Record<string, unknown>> =>
    (tool as { execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>> })
      .execute(input, { toolCallId: '1', messages: [], experimental_context: context(limited) });

  it('list_conversations and read_conversation: should close the Imago page to the limited run only', async () => {
    const both = async (chats: Chats, limited: boolean) => [
      (await run(pageReadTools.list_conversations, { pageId: chats.pageId, title: 'x' }, limited)).success,
      (await run(pageReadTools.read_conversation, { pageId: chats.pageId, conversationId: chats.conversationId, title: 'x' }, limited)).success,
    ];
    expect(await both(imago, true)).toEqual([false, false]);
    expect(await both(plain, true)).toEqual([true, true]);
    expect(await both(imago, false)).toEqual([true, true]);
  });

  it('regex_search: should search the Imago chats for the unlimited run only', async () => {
    const search = async (limited: boolean) => JSON.stringify(
      await run(searchTools.regex_search, { driveId: homeId, pattern: 'marker-', searchIn: 'content', contentTypes: ['conversations'] }, limited));
    const limited = await search(true);
    expect(limited).toContain(plain.conversationId);
    expect(limited).not.toContain(imago.conversationId);
    expect(await search(false)).toContain(imago.conversationId);
  });

  it('get_activity: should leave out the Imago chat rows for the limited run only', async () => {
    const activity = async (limited: boolean) => JSON.stringify(await run(activityTools.get_activity, {
      since: '24h', excludeOwnActivity: false, includeAiChanges: true, limit: 50, maxOutputChars: 20000, includeDiffs: true, includeContentDiffs: false,
    }, limited));
    const limited = await activity(true);
    expect(limited).toContain(plain.activityId);
    expect(limited).not.toContain(imago.activityId);
    expect(await activity(false)).toContain(imago.activityId);
  });

  it('list_agents: should say nothing about Imago\'s chats to the limited run only', async () => {
    const withHistory = async (limited: boolean) => {
      const { agents } = await run(agentCommunicationTools.list_agents, { driveId: homeId, includeSystemPrompt: false, includeTools: false }, limited);
      return (agents as { id: string; hasConversationHistory: boolean }[]).filter((agent) => agent.hasConversationHistory).map((agent) => agent.id).sort();
    };
    expect(await withHistory(true)).toEqual([plain.pageId]);
    expect(await withHistory(false)).toEqual([plain.pageId, imago.pageId, former.pageId].sort());
  });

  it('ask_agent: should answer the limited run as if there were no such agent', async () => {
    const ask = (agentId: string) => executeAskAgent({ agentId, agentPath: '/x', question: 'x' }, { experimental_context: context(true) });
    const refusal = (agentId: string) => ({ success: false, error: expect.stringContaining(`"${agentId}" not found`) });
    const unknown = createId();
    expect(await ask(imago.pageId)).toMatchObject(refusal(imago.pageId));
    expect(await ask(unknown)).toMatchObject(refusal(unknown));
  });

  it('session tools: should neither list, open nor start an Imago worker for the limited run', async () => {
    const worker = (chats: Chats) => ({ sessionId: chats.conversationId, name: 'w', agent: { agentId: chats.pageId, title: 'x' } });
    const readTranscript = vi.fn(async () => []);
    const createWorkerSession = vi.fn(async () => ({ ok: true as const, workspaceId: 'ws' }));
    const dispatch = vi.fn<SessionToolsDeps['dispatch']>(async () => ({ ok: true as const, waited: false as const }));
    const tools = createSessionTools({
      newId: createId,
      describeWorkerComputeShortfall: async () => null,
      dispatch,
      findOwnWorkspace: async () => ({ workspaceId: 'ws', driveId: homeId, name: 'Here' }),
      checkWorkspaceAccess: async () => ({ allowed: true }),
      listWorkspaceWorkers: async () => ({ sandbox: 'none', workers: [imago, plain].map((c) => ({ ...worker(c), isCaller: false })), shells: [] }),
      listOwnWorkspaces: async () => [{ workspaceId: 'far', name: 'Far', driveId: homeId, sandbox: 'none', workers: [imago, plain].map(worker) }],
      listSharedWorkspaces: async () => [],
      listEnvironmentShells: async () => [],
      findWorker: async (conversationId) => ({
        conversationId, ownerId: userId, agentPageId: conversationId === imago.conversationId ? imago.pageId : plain.pageId, name: 'w',
        workspaceId: 'ws', isClosed: false, isShared: false, viewerCanViewPage: false, workspaceOwnerId: userId, workspaceDriveId: homeId,
      }),
      countOpenConversations: async () => 0,
      canUseAgent: async () => true,
      readTranscript,
      createWorkerSession,
    } as Partial<SessionToolsDeps> as SessionToolsDeps);

    const listing = JSON.stringify(await run(tools.list_sessions, {}, true));
    expect(listing).toContain(plain.conversationId);
    expect(listing).not.toContain(imago.conversationId);
    expect(JSON.stringify(await run(tools.list_sessions, {}, false))).toContain(imago.conversationId);

    expect(await run(tools.read_session, { sessionId: imago.conversationId }, true)).toMatchObject({ success: false });
    expect(readTranscript).not.toHaveBeenCalled();
    expect(await run(tools.read_session, { sessionId: imago.conversationId }, false)).toMatchObject({ success: true });

    expect(await run(tools.spawn_session, { name: 'w', prompt: 'x', agent: imago.pageId }, true))
      .toMatchObject({ success: false, reason: 'agent_not_found' });
    // No agent at all means the Global Assistant: refused before anything is created.
    expect(await run(tools.spawn_session, { name: 'w', prompt: 'x' }, true)).toMatchObject({ success: false, reason: 'agent_not_found' });
    expect(createWorkerSession).not.toHaveBeenCalled();
    expect(await run(tools.spawn_session, { name: 'w', prompt: 'x' }, false)).toMatchObject({ success: true });
  });

  it('session tools: should hold a worker to the drives of the confined run that starts it', async () => {
    const dispatch = vi.fn<SessionToolsDeps['dispatch']>(async () => ({ ok: true as const, waited: false as const }));
    const createWorkerSession = vi.fn(async () => ({ ok: true as const, workspaceId: 'ws' }));
    const pageOf: Record<string, string | null> = { [plain.conversationId]: plain.pageId, [imago.conversationId]: imago.pageId, whole: null };
    const tools = createSessionTools({
      newId: createId,
      findOwnWorkspace: async () => ({ workspaceId: 'ws', driveId: homeId, name: 'Here' }),
      checkWorkspaceAccess: async () => ({ allowed: true }),
      findWorker: async (conversationId) => ({
        conversationId, ownerId: userId, agentPageId: pageOf[conversationId], name: 'w',
        workspaceId: 'ws', isClosed: false, isShared: false, viewerCanViewPage: false, workspaceOwnerId: userId, workspaceDriveId: homeId,
      }),
      countOpenConversations: async () => 0,
      canUseAgent: async () => true,
      describeAgentToolSurface: async () => ({ configured: null, granted: [], blocked: [], conditional: [], deferred: [], notes: [] }),
      describeWorkerComputeShortfall: async () => null,
      createWorkerSession,
      dispatch,
    } as Partial<SessionToolsDeps> as SessionToolsDeps);
    const as = (tool: unknown, input: unknown, over: Partial<ToolExecutionContext>) =>
      (tool as { execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>> })
        .execute(input, { toolCallId: '1', messages: [], experimental_context: { ...context(false), ...over } });
    const confined = (...driveIds: string[]) => ({ accessActor: automationActor(userId, 'workflow:cron', inDrives(...driveIds)) });
    const spawn = { name: 'w', prompt: 'x', agent: plain.pageId };

    expect(await as(tools.spawn_session, spawn, confined(homeId))).toMatchObject({ success: true });
    expect(await as(tools.send_session, { sessionId: plain.conversationId, input: 'x' }, confined(homeId))).toMatchObject({ success: true });
    expect(dispatch.mock.calls.map(([input]) => input.scope)).toEqual([{ allowedDriveIds: [homeId] }, { allowedDriveIds: [homeId] }]);

    dispatch.mockClear();
    createWorkerSession.mockClear();
    const denied = { success: false, reason: 'confined_run' };
    expect(await as(tools.spawn_session, { ...spawn, agent: imago.pageId }, confined(homeId))).toMatchObject(denied);
    expect(await as(tools.spawn_session, { name: 'w', prompt: 'x' }, confined(homeId))).toMatchObject(denied);
    expect(await as(tools.spawn_session, spawn, confined())).toMatchObject(denied);
    for (const sessionId of [imago.conversationId, 'whole']) {
      expect(await as(tools.send_session, { sessionId, input: 'x' }, confined(homeId)))
        .toMatchObject({ success: false, error: expect.stringContaining('no session') });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(createWorkerSession).not.toHaveBeenCalled();

    expect(await as(tools.spawn_session, { ...spawn, agent: imago.pageId }, {})).toMatchObject({ success: true });
    expect(dispatch.mock.calls[0][0].scope).toEqual({ allowedDriveIds: [] });
  });

  describe('a scheduled or triggered run, with no key at all', () => {
    let otherImago: string;
    beforeAll(async () => {
      otherImago = createId();
      await db.insert(conversations).values({ id: otherImago, userId, type: 'page', contextId: imago.pageId });
      await db.insert(messages).values({ id: createId(), conversationId: otherImago, userId, role: 'user', content: 'marker-other' });
    });

    const confined = (over: Partial<ToolExecutionContext> = {}, ...driveIds: string[]): ToolExecutionContext => ({
      ...context(false), accessActor: automationActor(userId, 'workflow:cron', inDrives(...(driveIds.length ? driveIds : [homeId]))), ...over,
    });
    /** The workflow that runs Imago itself, in its own conversation. */
    const runningImago = () => confined({ conversationId: imago.conversationId, chatSource: { type: 'page', agentPageId: imago.pageId } });
    const as = (tool: unknown, input: unknown, ctx: ToolExecutionContext) =>
      (tool as { execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>> })
        .execute(input, { toolCallId: '1', messages: [], experimental_context: ctx });

    const readTools: Record<string, (ctx: ToolExecutionContext) => Promise<unknown>> = {
      list_conversations: async (ctx) => [
        await as(pageReadTools.list_conversations, { pageId: imago.pageId, title: 'x' }, ctx),
        await as(pageReadTools.list_conversations, { pageId: plain.pageId, title: 'x' }, ctx),
      ],
      read_conversation: async (ctx) => [
        ...await Promise.all([imago.conversationId, otherImago].map(async (conversationId) =>
          ({ conversationId, ...await as(pageReadTools.read_conversation, { pageId: imago.pageId, conversationId, title: 'x' }, ctx) }))),
        { conversationId: plain.conversationId, ...await as(pageReadTools.read_conversation, { pageId: plain.pageId, conversationId: plain.conversationId, title: 'x' }, ctx) },
      ].filter((result) => (result as { success?: boolean }).success),
      regex_search: (ctx) => as(searchTools.regex_search, { driveId: homeId, pattern: 'marker-', searchIn: 'content', contentTypes: ['conversations'] }, ctx),
    };

    it.each(Object.keys(readTools))('%s: should leave Imago\'s chats out, but for the one the run works in', async (name) => {
      const outside = JSON.stringify(await readTools[name](confined()));
      expect(outside).toContain(plain.conversationId);
      expect(outside).not.toContain(imago.conversationId);
      expect(outside).not.toContain(otherImago);

      const own = JSON.stringify(await readTools[name](runningImago()));
      expect(own).toContain(plain.conversationId);
      expect(own).toContain(imago.conversationId);
      expect(own).not.toContain(otherImago);
      expect(own).not.toContain(former.conversationId);
    });

    it('get_activity: should leave out Imago\'s chat rows, but for the chat the run works in', async () => {
      const activity = async (ctx: ToolExecutionContext) => JSON.stringify(await as(activityTools.get_activity, {
        since: '24h', excludeOwnActivity: false, includeAiChanges: true, limit: 50, maxOutputChars: 20000, includeDiffs: true, includeContentDiffs: false,
      }, ctx));
      const outside = await activity(confined());
      expect(outside).toContain(plain.activityId);
      expect(outside).not.toContain(imago.activityId);
      const own = await activity(runningImago());
      expect(own).toContain(imago.activityId);
      expect(own).not.toContain(former.activityId);
    });

    it('list_agents: should say nothing about Imago\'s chats', async () => {
      const { agents } = await as(agentCommunicationTools.list_agents, { driveId: homeId, includeSystemPrompt: false, includeTools: false }, confined());
      expect((agents as { id: string; hasConversationHistory: boolean }[]).filter((agent) => agent.hasConversationHistory).map((agent) => agent.id)).toEqual([plain.pageId]);
    });

    it('ask_agent: should answer as if there were no Imago, in a new chat or an existing one', async () => {
      const count = async () => (await db.select({ id: messages.id }).from(messages).where(eq(messages.userId, userId))).length;
      const before = await count();
      for (const conversationId of [undefined, imago.conversationId]) {
        expect(await executeAskAgent({ agentId: imago.pageId, agentPath: '/x', question: 'x', conversationId }, { experimental_context: confined() }))
          .toMatchObject({ success: false, error: expect.stringContaining(`"${imago.pageId}" not found`) });
      }
      expect(await count()).toBe(before);
    });

    it('session tools: should list, read, stop and message only workers it can hold to its drives', async () => {
      const rows: Record<string, { agentPageId: string | null; workspaceDriveId: string | null }> = {
        [plain.conversationId]: { agentPageId: plain.pageId, workspaceDriveId: homeId },
        [imago.conversationId]: { agentPageId: imago.pageId, workspaceDriveId: homeId },
        [otherImago]: { agentPageId: imago.pageId, workspaceDriveId: homeId },
        'global-worker': { agentPageId: null, workspaceDriveId: homeId },
        'driveless-worker': { agentPageId: plain.pageId, workspaceDriveId: null },
        'other-drive-worker': { agentPageId: plain.pageId, workspaceDriveId: 'other-drive' },
      };
      const entry = (sessionId: string) => ({ sessionId, name: 'w', agent: rows[sessionId].agentPageId ? { agentId: rows[sessionId].agentPageId as string, title: 'x' } : null });
      const at = (driveId: string | null) => Object.keys(rows).filter((id) => rows[id].workspaceDriveId === driveId).map(entry);
      const readTranscript = vi.fn(async () => []);
      const killWorker = vi.fn(async () => ({ ok: true as const, spriteTornDown: false }));
      const dispatch = vi.fn<SessionToolsDeps['dispatch']>(async () => ({ ok: true as const, waited: false as const }));
      const tools = createSessionTools({
        findOwnWorkspace: async () => ({ workspaceId: 'ws', driveId: homeId, name: 'Here' }),
        checkWorkspaceAccess: async () => ({ allowed: true }),
        listWorkspaceWorkers: async () => ({ sandbox: 'none', workers: at(homeId).map((worker) => ({ ...worker, isCaller: false })), shells: [] }),
        listOwnWorkspaces: async () => [null, 'other-drive'].map((driveId) => ({ workspaceId: `ws-${driveId}`, name: 'Far', driveId, sandbox: 'none' as const, workers: at(driveId) })),
        listSharedWorkspaces: async () => [],
        listEnvironmentShells: async () => [],
        findWorker: async (conversationId) => ({
          conversationId, ownerId: userId, name: 'w', workspaceId: 'ws', isClosed: false, isShared: false, viewerCanViewPage: false, workspaceOwnerId: userId, ...rows[conversationId],
        }),
        readTranscript,
        killWorker,
        dispatch,
      } as Partial<SessionToolsDeps> as SessionToolsDeps);
      const named = async (ctx: ToolExecutionContext) => {
        const listing = JSON.stringify(await as(tools.list_sessions, {}, ctx));
        return Object.keys(rows).filter((id) => listing.includes(id));
      };
      const accepted = async (tool: unknown, ctx: ToolExecutionContext) => {
        const results = await Promise.all(Object.keys(rows).map(async (sessionId) => ({ sessionId, ...await as(tool, { sessionId, input: 'x' }, ctx) })));
        return results.filter((result) => (result as { success?: boolean }).success).map((result) => result.sessionId);
      };

      expect(await named(confined())).toEqual([plain.conversationId]);
      for (const tool of [tools.read_session, tools.kill_session, tools.send_session]) {
        expect(await accepted(tool, confined())).toEqual([plain.conversationId]);
      }
      expect(readTranscript).toHaveBeenCalledTimes(1);
      expect(killWorker).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);

      expect(await named(runningImago())).toEqual([plain.conversationId, imago.conversationId]);
      expect(await accepted(tools.read_session, runningImago())).toEqual([plain.conversationId, imago.conversationId]);

      // A key limited to the drive gets the same answers, and no chat by standing in it.
      expect(await named(context(true))).toEqual([plain.conversationId]);
      expect(await named({ ...context(true), conversationId: 'global-worker' })).toEqual([plain.conversationId]);
      for (const tool of [tools.read_session, tools.kill_session, tools.send_session]) {
        expect(await accepted(tool, context(true))).toEqual([plain.conversationId]);
      }

      // The person's own chat, and a key for all drives, keep all of them.
      for (const whole of [context(false), { ...context(false), mcpAllowedDriveIds: [], mcpTokenId: 'key' }]) {
        expect(await named(whole)).toEqual(Object.keys(rows));
        expect(await accepted(tools.read_session, whole)).toEqual(Object.keys(rows));
      }
    });

    it('session tools: should place no worker in a workspace outside its drives, nor message one there', async () => {
      const person = credentialActor(userId, null);
      const farDrive = await factories.createDrive(userId);
      const farAgent = await factories.createPage(farDrive.id, { title: 'Far', type: 'AI_CHAT' });
      const ownChat = createId();
      await db.insert(conversations).values({ id: ownChat, userId, type: 'page', contextId: farAgent.id });
      // Work that belongs to no drive is filed under the person's Home drive, here with a chat of the far agent in it.
      const accountWork = await spawnSession({ actor: person, driveId: null, name: 'Account-wide' });
      if (!accountWork.ok) throw new Error(accountWork.reason);
      expect(accountWork.session.driveId).toBe(homeId);
      const inside = createId();
      await createConversationInSession({ conversationId: inside, actor: person, agentPageId: farAgent.id, workspaceId: accountWork.session.id, title: 'inside' });

      const dispatch = vi.fn<SessionToolsDeps['dispatch']>(async () => ({ ok: true as const, waited: false as const }));
      const deps = { ...buildSessionToolsDeps(), dispatch };
      const tools = createSessionTools(deps);
      const chats = async () => (await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.userId, userId))).length;
      const before = await chats();
      const spawn = { name: 'w', prompt: 'x', agent: farAgent.id };
      const farRun = (conversationId: string) => confined({ conversationId }, farDrive.id);

      expect(await as(tools.spawn_session, spawn, farRun(inside))).toMatchObject({ success: false, reason: 'not_permitted' });
      expect(await as(tools.spawn_session, { ...spawn, workspace: accountWork.session.id }, farRun(ownChat)))
        .toMatchObject({ success: false, reason: 'workspace_not_found' });
      expect(await as(tools.send_session, { sessionId: inside, input: 'x' }, farRun(ownChat))).toMatchObject({ success: false });
      // The placement itself refuses too, whatever the tool above it checked.
      expect(await deps.createWorkerSession({
        conversationId: createId(), callerConversationId: ownChat, actor: person, agentPageId: plain.pageId, name: 'w', workspace: 'new', allowedDriveIds: [farDrive.id],
      })).toMatchObject({ ok: false, reason: 'not_permitted' });
      expect(dispatch).not.toHaveBeenCalled();
      expect(await chats()).toBe(before);

      // The person still messages it, and the run still starts a worker in its own drive.
      expect(await as(tools.send_session, { sessionId: inside, input: 'x' }, context(false))).toMatchObject({ success: true });
      expect(await as(tools.spawn_session, { ...spawn, workspace: 'new' }, farRun(ownChat))).toMatchObject({ success: true });
      expect(dispatch.mock.lastCall?.[0].scope).toEqual({ allowedDriveIds: [farDrive.id] });
    });
  });

  it('pane tools: should neither name nor close an Imago chat for the limited run', async () => {
    const pane = (chats: Chats, nodeId: string) => ({
      nodeId, nodeType: 'pane' as const, parentId: 'root', position: 0, axis: null, kind: 'chat' as const, targetId: chats.conversationId, name: chats.text, fraction: null,
    });
    const applyLayoutCommand = vi.fn(async () => ({ ok: true as const, changed: true }));
    const tools = createSessionTools({
      findOwnWorkspace: async () => ({ workspaceId: 'ws', driveId: homeId, name: 'Here' }),
      checkWorkspaceAccess: async () => ({ allowed: true }),
      readPaneGrid: async () => ({ nodes: [pane(imago, 'pane-imago'), pane(plain, 'pane-plain'), pane({ ...imago, conversationId: accountWide.conversationId, text: 'Global chat' }, 'pane-global')] }),
      applyLayoutCommand,
    } as Partial<SessionToolsDeps> as SessionToolsDeps);
    const inGrid = (tool: unknown, input: unknown, limited: boolean) =>
      (tool as { execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>> }).execute(input, {
        toolCallId: '1', messages: [],
        experimental_context: { ...context(limited), presentationHost: { grid: { workspaceId: 'ws', nodeId: 'pane-plain' } } },
      });

    const listing = await inGrid(tools.list_panes, {}, true);
    expect(listing).toMatchObject({ success: true, nodes: [{ nodeId: 'pane-imago', targetId: null, name: '' }, { targetId: plain.conversationId, name: plain.text }, { nodeId: 'pane-global', targetId: null, name: '' }] });
    const whole = JSON.stringify(await inGrid(tools.list_panes, {}, false));
    expect(whole).toContain(imago.conversationId);
    expect(whole).toContain(accountWide.conversationId);

    const pages = { presentationHost: { grid: { workspaceId: 'ws', nodeId: 'pane-plain' } } };
    const confined = JSON.stringify(await (tools.list_panes as unknown as { execute: (input: unknown, options: unknown) => Promise<unknown> }).execute({}, {
      toolCallId: '1', messages: [], experimental_context: { ...context(false), ...pages, accessActor: automationActor(userId, 'workflow:cron', inDrives(homeId)) },
    }));
    expect(confined).toContain(plain.conversationId);
    expect(confined).not.toContain(imago.conversationId);

    for (const nodeId of ['pane-imago', 'pane-global']) {
      expect(await inGrid(tools.close_pane, { nodeId }, true)).toMatchObject({ success: false, reason: 'unknown_node' });
    }
    expect(applyLayoutCommand).not.toHaveBeenCalled();
    expect(await inGrid(tools.close_pane, { nodeId: 'pane-plain' }, true)).toMatchObject({ success: true });
    expect(await inGrid(tools.close_pane, { nodeId: 'pane-imago' }, false)).toMatchObject({ success: true });
  });
});
