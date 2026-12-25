// @vitest-environment node
/**
 * A deleted chat is in nobody's lists, reads or searches, even when its messages were never marked deleted with it.
 * Against PostgreSQL: one agent page with a live chat beside deleted ones that still hold active messages, asked
 * through every reader, as the owner and as another member the chats are shared with. Each reader must find the live
 * chat, so none of them passes by finding nothing. Memory, Pulse and the page payload have the same
 * case in their own suites.
 *
 * Faked, and only these: realtime broadcasts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateToken } from '@pagespace/lib/auth/token-utils';
import { collectUserMessages } from '@pagespace/lib/compliance/export/gdpr-export';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

vi.mock('@/lib/websocket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual).map(([name, value]) =>
    [name, typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => {}) : value]));
});

// The tool registry and the workflow executor import each other; load the registry first, as the app's agent routes do.
import '@/lib/ai/core/ai-tools';
import { POST as sideQuestion } from '@/app/api/ai/btw/route';
import { GET as pageMessages } from '@/app/api/ai/chat/messages/route';
import { PATCH as editMessage, DELETE as deleteMessage } from '@/app/api/ai/chat/messages/[messageId]/route';
import { GET as undoPreview } from '@/app/api/ai/chat/messages/[messageId]/undo/route';
import { GET as plan } from '@/app/api/ai/conversations/[conversationId]/plan/route';
import { GET as agentChats } from '@/app/api/ai/page-agents/[agentId]/conversations/route';
import { PATCH as renameChat } from '@/app/api/ai/page-agents/[agentId]/conversations/[conversationId]/route';
import { GET as chatMessages } from '@/app/api/ai/page-agents/[agentId]/conversations/[conversationId]/messages/route';
import { GET as pageUsage } from '@/app/api/pages/[pageId]/ai-usage/route';
import { GET as apiChats } from '@/app/api/v1/conversations/route';
import { GET as apiChat } from '@/app/api/v1/conversations/[id]/route';
import { findOwnConversation } from '@/imago/lib/own-conversation';
import { listAllConversationsPaginated } from '@/lib/agent-workspaces/workspace-conversations-runtime';
import { canSubscribeToStream, filterSubscribableStreams } from '@/lib/ai/core/stream-subscription-authz';
import { agentCommunicationTools, executeAskAgent } from '@/lib/ai/tools/agent-communication-tools';
import { pageReadTools } from '@/lib/ai/tools/page-read-tools';
import { searchTools } from '@/lib/ai/tools/search-tools';
import { conversationRepository } from '../conversation-repository';
import { messageRepository } from '../message-repository';

type Chat = { id: string; messageId: string };

/** A shared chat of two active messages, every text carrying `label`. */
async function chat(input: { userId: string; agentId: string; driveId: string; label: string; isActive: boolean; type?: 'page' | 'client' }): Promise<Chat> {
  const id = createId();
  const messageId = createId();
  const type = input.type ?? 'page';
  await db.insert(conversations).values({
    id, userId: input.userId, type, isActive: input.isActive, isShared: true, title: `${input.label} title`, updatedAt: new Date(),
    ...(type === 'page' ? { contextId: input.agentId } : { contextId: input.driveId, agentPageId: input.agentId }),
  });
  await db.insert(messages).values([
    { id: messageId, conversationId: id, userId: input.userId, role: 'user', content: `NEEDLE ${input.label} question` },
    { id: createId(), conversationId: id, userId: null, role: 'assistant', content: `NEEDLE ${input.label} answer` },
  ]);
  return { id, messageId };
}

/** Ana owns the drive, the agent and the chats; Ben is a member the chats are shared with. */
async function setUp() {
  const [ana, ben] = [await factories.createUser(), await factories.createUser()];
  const drive = await factories.createDrive(ana.id);
  await factories.createDriveMember(drive.id, ben.id);
  const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Helper', content: '' });
  const quiet = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Quiet', content: '' });
  const on = { userId: ana.id, driveId: drive.id };
  return {
    ana, ben, drive, agent, quiet,
    live: await chat({ ...on, agentId: agent.id, label: 'LIVE', isActive: true }),
    gone: await chat({ ...on, agentId: agent.id, label: 'GONE', isActive: false }),
    goneThread: await chat({ ...on, agentId: agent.id, label: 'GONE', isActive: false, type: 'client' }),
    // The only chat this agent ever had.
    goneAlone: await chat({ ...on, agentId: quiet.id, label: 'GONE', isActive: false }),
  };
}

let f: Awaited<ReturnType<typeof setUp>>;
beforeEach(async () => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for this integration suite');
  f = await setUp();
});
afterEach(async () => {
  await db.delete(aiUsageLogs).where(inArray(aiUsageLogs.userId, [f.ana.id, f.ben.id]));
  await db.delete(users).where(inArray(users.id, [f.ana.id, f.ben.id]));
});

const session = (userId: string) => sessionService.createSession({
  userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000,
  authentication: { authenticatedAtMs: Date.now(), assurance: 'single_factor' },
});
const request = (token: string, path: string, method = 'GET', body?: unknown) => new Request(`https://app.test${path}`, {
  method,
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
const text = async (response: Response) => JSON.stringify(await response.json());
const tool = (userId: string) => ({
  toolCallId: createId(), messages: [],
  experimental_context: { userId, accessActor: credentialActor(userId, null) } as ToolExecutionContext,
});
const deleted = () => [f.gone, f.goneThread];

/** What a listing answered: the live chat, and nothing of a deleted one. */
function onlyLive(answer: unknown) {
  const said = typeof answer === 'string' ? answer : JSON.stringify(answer);
  expect(said).toContain(f.live.id);
  expect(said).not.toContain('GONE');
  for (const { id } of [...deleted(), f.goneAlone]) expect(said).not.toContain(id);
}

describe.each(['ana', 'ben'] as const)('a deleted chat, asked for by %s', (who) => {
  const me = () => f[who].id;

  it('is not in the agent\'s chats, nor in their count', async () => {
    const answer = await agentChats(request(await session(me()), `/api/ai/page-agents/${f.agent.id}/conversations`), params({ agentId: f.agent.id }));
    onlyLive(await text(answer));
    expect(await conversationRepository.countConversations(f.agent.id, me())).toBe(1);
  });

  it('has no messages to show, by page or by its own id', async () => {
    const token = await session(me());
    const all = await text(await pageMessages(request(token, `/api/ai/chat/messages?pageId=${f.agent.id}`)));
    expect(all).toContain('LIVE');
    expect(all).not.toContain('GONE');
    for (const { id } of deleted()) {
      expect(await text(await pageMessages(request(token, `/api/ai/chat/messages?pageId=${f.agent.id}&conversationId=${id}`)))).toBe('[]');
      const own = await chatMessages(request(token, `/api/ai/page-agents/${f.agent.id}/conversations/${id}/messages`), params({ agentId: f.agent.id, conversationId: id }));
      expect(await text(own)).not.toContain('GONE');
      expect(await messageRepository.getPageConversationMessages(f.agent.id, id)).toEqual([]);
    }
    const live = await chatMessages(request(token, `/api/ai/page-agents/${f.agent.id}/conversations/${f.live.id}/messages`), params({ agentId: f.agent.id, conversationId: f.live.id }));
    expect(await text(live)).toContain('LIVE');
  });

  it('is not found by an agent that lists, reads, searches or asks', async () => {
    onlyLive(await pageReadTools.list_conversations.execute!({ pageId: f.agent.id, title: 'Helper' }, tool(me())));
    expect(await pageReadTools.read_conversation.execute!({ pageId: f.agent.id, conversationId: f.live.id, title: 'Helper' }, tool(me()))).toMatchObject({ success: true });
    expect(await pageReadTools.read_conversation.execute!({ pageId: f.agent.id, conversationId: f.gone.id, title: 'Helper' }, tool(me()))).toMatchObject({ success: false });
    onlyLive(await searchTools.regex_search.execute!({ driveId: f.drive.id, pattern: 'NEEDLE', searchIn: 'content', maxResults: 50, contentTypes: ['conversations'] }, tool(me())));
    const before = await messageRepository.getMessagesByConversationId(f.gone.id);
    await expect(executeAskAgent({ agentPath: '/Helper', agentId: f.agent.id, question: 'NEXT', conversationId: f.gone.id }, tool(me()))
      .then((answer) => { if ((answer as { success?: boolean }).success === false) throw new Error('refused'); })).rejects.toThrow();
    expect(await messageRepository.getMessagesByConversationId(f.gone.id)).toEqual(before);
  });

  it('does not count as history of its agent', async () => {
    const answer = await agentCommunicationTools.list_agents.execute!({ driveId: f.drive.id, driveSlug: 'd' } as never, tool(me())) as { agents: { id: string; hasConversationHistory: boolean }[] };
    expect(Object.fromEntries(answer.agents.map((agent) => [agent.id, agent.hasConversationHistory]))).toEqual({ [f.agent.id]: true, [f.quiet.id]: false });
  });

  it('cannot be asked a side question, shows no plan, and its messages cannot be changed', async () => {
    const token = await session(me());
    expect((await plan(request(token, '/plan'), params({ conversationId: f.live.id }))).status).toBe(200);
    for (const { id, messageId } of deleted()) {
      expect((await sideQuestion(request(token, '/api/ai/btw', 'POST', { conversationId: id, question: 'What was it?' }))).status).toBe(404);
      expect((await plan(request(token, '/plan'), params({ conversationId: id }))).status).toBe(404);
      expect((await editMessage(request(token, '/message', 'PATCH', { content: 'changed' }), params({ messageId }))).status).toBe(404);
      expect((await deleteMessage(request(token, '/message', 'DELETE'), params({ messageId }))).status).toBe(404);
      expect((await undoPreview(request(token, '/undo'), params({ messageId }))).status).toBe(404);
    }
  });

  it('is not named in the page\'s usage, whose totals stay', async () => {
    await db.insert(aiUsageLogs).values([f.live, f.gone].map(({ id }) => ({
      userId: f.ana.id, provider: 'openai', model: 'test', conversationId: id, pageId: f.agent.id, driveId: f.drive.id, totalTokens: 5,
    })));
    const answer = await pageUsage(request(await session(me()), '/usage'), params({ pageId: f.agent.id }));
    const body = await answer.json() as { summary: { billing: { totalTokens: number } } };
    onlyLive(body);
    expect(body.summary.billing.totalTokens).toBe(10);
  });
});

describe('a deleted chat', () => {
  it('is not in its owner\'s past chats, and its address opens nothing', async () => {
    onlyLive(await listAllConversationsPaginated({ ownerId: f.ana.id }));
    onlyLive(await listAllConversationsPaginated({ ownerId: f.ana.id, driveId: f.drive.id }));
    const actor = credentialActor(f.ana.id, null);
    expect(await findOwnConversation(actor, f.live.id)).not.toBeNull();
    for (const { id } of deleted()) expect(await findOwnConversation(actor, id)).toBeNull();
  });

  it('cannot be renamed', async () => {
    const rename = async (id: string) => (await renameChat(
      request(await session(f.ana.id), '/chat', 'PATCH', { title: 'New' }), params({ agentId: f.agent.id, conversationId: id }),
    )).status;
    expect(await rename(f.gone.id)).toBe(404);
    expect(await rename(f.live.id)).toBe(200);
  });

  it('is not in the public API', async () => {
    const { token, hash, tokenPrefix } = generateToken('mcp');
    await db.insert(mcpTokens).values({ userId: f.ana.id, tokenHash: hash, tokenPrefix, name: 'key', isScoped: false });
    onlyLive(await text(await apiChats(request(token, '/api/v1/conversations'))));
    for (const { id } of deleted()) expect((await apiChat(request(token, '/api/v1/conversation'), params({ id }))).status).toBe(404);
  });

  it('has no live reply to follow for anyone it was shared with', async () => {
    const actor = credentialActor(f.ben.id, null);
    expect(await canSubscribeToStream({ actor, streamOwnerId: f.ana.id, conversationId: f.live.id })).toBe(true);
    expect(await canSubscribeToStream({ actor, streamOwnerId: f.ana.id, conversationId: f.gone.id })).toBe(false);
    const rows = [f.live, f.gone].map(({ id }) => ({ userId: f.ana.id, conversationId: id }));
    expect((await filterSubscribableStreams({ userId: f.ben.id, rows } as never) as typeof rows).map((row) => row.conversationId)).toEqual([f.live.id]);
  });

  it('stays in the owner\'s own data export', async () => {
    const said = JSON.stringify(await collectUserMessages(db as never, f.ana.id));
    expect(said).toContain('LIVE question');
    expect(said).toContain('GONE question');
  });
});
