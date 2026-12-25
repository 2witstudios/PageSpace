// @vitest-environment node
/**
 * Chat history reads on an agent page go through the shared conversation access function: owner, or shared and the
 * page is open to them. Against PostgreSQL, two people on one shared agent, for each reader: the messages route,
 * `list_conversations`, `read_conversation`, `regex_search`, and the invoke-an-agent engine that continues a
 * conversation by id. Real sessions and MCP keys go through the production request path.
 *
 * Faked, and only these: the language model, its credit gate and usage billing, and realtime broadcasts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { MockLanguageModelV3 } from 'ai/test';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, like } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { driveAgentMembers, mcpTokenDrives } from '@pagespace/db/schema/members';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateToken } from '@pagespace/lib/auth/token-utils';
import { automationActor, credentialActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

const model = vi.hoisted(() => ({ prompts: [] as string[] }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
  createAIProvider: vi.fn(async () => {
    const { DEFAULT_PROVIDER, DEFAULT_MODEL } = await import('@/lib/ai/core/ai-providers-config');
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    return {
      provider: DEFAULT_PROVIDER,
      modelName: DEFAULT_MODEL,
      model: new MockLanguageModelV3({
        doGenerate: async (options) => {
          model.prompts.push(JSON.stringify(options.prompt));
          return { content: [{ type: 'text', text: `reply ${model.prompts.length}` }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
        },
      }),
    };
  }),
}));
vi.mock('@/lib/channels/mention-credit-gate', () => ({
  acquireMentionCreditHold: vi.fn(async () => ({ allowed: true, creditSpend: { spend: { kind: 'personal' } }, release: () => {} })),
}));
vi.mock('@/lib/ai/core/user-credit-hold', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  gateUserCall: vi.fn(async () => ({ allowed: true, holdId: undefined })),
}));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({ AIMonitoring: { trackUsage: vi.fn(async () => {}) } }));
vi.mock('@/lib/websocket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual).map(([name, value]) =>
    [name, typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => {}) : value]));
});

// The tool registry and the workflow executor import each other; load the registry first, as the app's agent routes do.
import '@/lib/ai/core/ai-tools';
import { GET as getMessages } from '@/app/api/ai/chat/messages/route';
import { executeAskAgent } from '@/lib/ai/tools/agent-communication-tools';
import { pageReadTools } from '@/lib/ai/tools/page-read-tools';
import { searchTools } from '@/lib/ai/tools/search-tools';
import { triggerMentionedAgentResponses } from '@/lib/channels/agent-mention-responder';
import { conversationRepository } from '../conversation-repository';

const created: string[] = [];
const person = async () => {
  const user = await factories.createUser();
  created.push(user.id);
  return user;
};

/** One conversation holding two messages; every text carries NEEDLE and the conversation's label. */
async function chat(agentId: string, ownerId: string, label: string, isShared = false, minutesAgo = 10) {
  const id = createId();
  const at = (offset: number) => new Date(Date.now() - minutesAgo * 60_000 + offset);
  await db.insert(conversations).values({ id, userId: ownerId, type: 'page', contextId: agentId, isShared, updatedAt: at(0) });
  await db.insert(messages).values([
    { id: createId(), conversationId: id, userId: ownerId, role: 'user', content: `NEEDLE ${label} question`, createdAt: at(0) },
    { id: createId(), conversationId: id, userId: null, role: 'assistant', content: `NEEDLE ${label} answer`, createdAt: at(1) },
  ]);
  return id;
}

/** Ana owns the drive and Ben is a member; both chat with one agent. Cy is in neither. */
async function sharedAgent() {
  const [ana, ben, cy] = [await person(), await person(), await person()];
  const drive = await factories.createDrive(ana.id);
  await factories.createDriveMember(drive.id, ben.id);
  const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Helper', content: '', enabledTools: ['send_channel_message'] });
  const elsewhere = await factories.createDrive(ben.id);
  return {
    ana, ben, cy, drive, agent, elsewhere,
    // Ana's are the oldest, so a limit applied before the filter would be used up by them.
    anaPrivate: await chat(agent.id, ana.id, 'ana-private', false, 30),
    anaShared: await chat(agent.id, ana.id, 'ana-shared', true, 20),
    benOwn: await chat(agent.id, ben.id, 'ben-own', false, 10),
  };
}
type Fixture = Awaited<ReturnType<typeof sharedAgent>>;

const context = (userId: string, extra: Partial<ToolExecutionContext> = {}): ToolExecutionContext =>
  ({ userId, accessActor: credentialActor(userId, null), ...extra });
const options = (ctx: ToolExecutionContext) => ({ toolCallId: createId(), messages: [], experimental_context: ctx });

const session = (userId: string) => sessionService.createSession({
  userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000,
  authentication: { authenticatedAtMs: Date.now(), assurance: 'single_factor' },
});
async function scopedKey(userId: string, driveId: string) {
  const { token, hash, tokenPrefix } = generateToken('mcp');
  const [row] = await db.insert(mcpTokens).values({ userId, tokenHash: hash, tokenPrefix, name: 'key', isScoped: true }).returning();
  await db.insert(mcpTokenDrives).values({ tokenId: row.id, driveId });
  return { token, context: context(userId, { mcpTokenId: row.id, mcpAllowedDriveIds: [driveId] }) };
}

async function route(token: string, pageId: string, conversationId?: string) {
  const query = new URLSearchParams({ pageId, ...(conversationId && { conversationId }) });
  const response = await getMessages(new Request(`https://app.test/api/ai/chat/messages?${query}`, { headers: { authorization: `Bearer ${token}` } }));
  return { status: response.status, body: await response.json() as unknown };
}
const labels = (value: unknown) => [...new Set(JSON.stringify(value).match(/(ana-private|ana-shared|ben-own)/g) ?? [])].sort();

type Listed = { success: boolean; count?: number; conversations?: { conversationId: string }[] };
const list = async (ctx: ToolExecutionContext, pageId: string) =>
  await pageReadTools.list_conversations.execute!({ pageId, title: 'Helper' }, options(ctx)) as Listed;
type ReadResult = { success: boolean; content?: string; error?: string };
const read = async (ctx: ToolExecutionContext, pageId: string, conversationId: string) =>
  await pageReadTools.read_conversation.execute!({ pageId, conversationId, title: 'Helper' }, options(ctx)) as ReadResult;
type Found = { totalResults: number; truncated?: boolean; stats: { conversationsFound: number }; results: { conversationId?: string }[] };
const search = async (ctx: ToolExecutionContext, driveId: string, maxResults = 50) =>
  await searchTools.regex_search.execute!({ driveId, pattern: 'NEEDLE', searchIn: 'content', maxResults, contentTypes: ['conversations'] }, options(ctx)) as Found;
const ask = (ctx: ToolExecutionContext, agentId: string, conversationId?: string) =>
  executeAskAgent({ agentPath: '/Helper', agentId, question: 'NEXT QUESTION', conversationId }, options(ctx));

const messageCount = async (conversationId: string) =>
  (await db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, conversationId))).length;
const ids = (rows: { conversationId?: string }[] | undefined) => (rows ?? []).map((row) => row.conversationId).sort();
/** A refusal with the id it was asked about taken out, so two refusals can be compared. */
const without = (value: unknown, id: string) => JSON.stringify(value).replaceAll(id, '<id>').replace(/"processingTime":\d+/, '');

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for this integration suite');
});
let f: Fixture;
beforeEach(async () => {
  model.prompts = [];
  f = await sharedAgent();
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (created.length) await db.delete(users).where(inArray(users.id, created.splice(0)));
});

describe('GET /api/ai/chat/messages', () => {
  it('without a conversationId returns the conversations the caller may open', async () => {
    expect(labels((await route(await session(f.ben.id), f.agent.id)).body)).toEqual(['ana-shared', 'ben-own']);
    expect(labels((await route(await session(f.ana.id), f.agent.id)).body)).toEqual(['ana-private', 'ana-shared']);
  });

  it('with a conversationId reads an own or shared one, and answers any other id as it answers an unknown one', async () => {
    const token = await session(f.ben.id);
    expect(labels((await route(token, f.agent.id, f.benOwn)).body)).toEqual(['ben-own']);
    expect(labels((await route(token, f.agent.id, f.anaShared)).body)).toEqual(['ana-shared']);
    expect(await route(token, f.agent.id, f.anaPrivate)).toEqual(await route(token, f.agent.id, createId()));
  });

  it('keeps an API thread readable by its owner alone', async () => {
    const id = createId();
    await db.insert(conversations).values({ id, userId: f.ben.id, type: 'client', contextId: f.drive.id, agentPageId: f.agent.id, updatedAt: new Date() });
    await db.insert(messages).values({ id: createId(), conversationId: id, userId: f.ben.id, role: 'user', content: 'thread text' });
    expect(JSON.stringify((await route(await session(f.ben.id), f.agent.id, id)).body)).toContain('thread text');
    expect((await route(await session(f.ana.id), f.agent.id, id)).body).toEqual([]);
  });

  it('a key scoped to the drive reads what its owner may open; one scoped elsewhere, or a person without the page, is refused', async () => {
    const here = await scopedKey(f.ben.id, f.drive.id);
    expect(labels((await route(here.token, f.agent.id)).body)).toEqual(['ana-shared', 'ben-own']);
    const away = await scopedKey(f.ben.id, f.elsewhere.id);
    expect((await route(away.token, f.agent.id, f.benOwn)).status).toBe(403);
    expect((await route(await session(f.cy.id), f.agent.id, f.anaShared)).status).toBe(403);
  });
});

describe('list_conversations', () => {
  it('lists and counts own and shared conversations', async () => {
    const ben = await list(context(f.ben.id), f.agent.id);
    expect(ids(ben.conversations)).toEqual([f.benOwn, f.anaShared].sort());
    expect(ben.count).toBe(2);
    expect(ids((await list(context(f.ana.id), f.agent.id)).conversations)).toEqual([f.anaPrivate, f.anaShared].sort());
  });

  it('answers for a scoped key and for a person without the page', async () => {
    expect(ids((await list((await scopedKey(f.ben.id, f.drive.id)).context, f.agent.id)).conversations)).toEqual([f.benOwn, f.anaShared].sort());
    expect((await list((await scopedKey(f.ben.id, f.elsewhere.id)).context, f.agent.id)).success).toBe(false);
    expect((await list(context(f.cy.id), f.agent.id)).success).toBe(false);
  });
});

describe('read_conversation', () => {
  it('reads own and shared, and answers any other id as it answers an unknown one', async () => {
    const ben = context(f.ben.id);
    expect((await read(ben, f.agent.id, f.benOwn)).content).toContain('ben-own answer');
    expect((await read(ben, f.agent.id, f.anaShared)).content).toContain('ana-shared answer');
    const unknown = createId();
    expect(without(await read(ben, f.agent.id, f.anaPrivate), f.anaPrivate)).toBe(without(await read(ben, f.agent.id, unknown), unknown));
  });

  it('answers for a scoped key and for a person without the page', async () => {
    const here = (await scopedKey(f.ben.id, f.drive.id)).context;
    expect((await read(here, f.agent.id, f.benOwn)).success).toBe(true);
    expect((await read(here, f.agent.id, f.anaPrivate)).success).toBe(false);
    expect((await read((await scopedKey(f.ben.id, f.elsewhere.id)).context, f.agent.id, f.benOwn)).success).toBe(false);
    expect((await read(context(f.cy.id), f.agent.id, f.anaShared)).success).toBe(false);
  });

  it('lets an agent recover its own conversation, in a chat and in a scheduled run', async () => {
    await db.insert(driveAgentMembers).values({ driveId: f.drive.id, agentPageId: f.agent.id, role: 'MEMBER', addedBy: f.ana.id });
    const chatSource = { type: 'page' as const, agentPageId: f.agent.id };
    const inChat = context(f.ben.id, { chatSource, conversationId: f.benOwn });
    expect((await read(inChat, f.agent.id, f.benOwn)).content).toContain('ben-own question');
    expect((await read(inChat, f.agent.id, f.anaPrivate)).success).toBe(false);

    const scheduled = context(f.ben.id, {
      chatSource, conversationId: f.benOwn, accessActor: automationActor(f.ben.id, 'workflow', inDrives(f.drive.id)),
    });
    expect((await read(scheduled, f.agent.id, f.benOwn)).content).toContain('ben-own question');
    expect(ids((await search(scheduled, f.drive.id)).results)).toEqual([f.benOwn, f.anaShared].sort());
    expect((await read(scheduled, f.agent.id, f.anaPrivate)).success).toBe(false);
  });
});

describe('regex_search over conversations', () => {
  it('finds own and shared conversations, and its limit and counts cover only those', async () => {
    const all = await search(context(f.ben.id), f.drive.id);
    expect(ids(all.results)).toEqual([f.benOwn, f.anaShared].sort());
    expect([all.totalResults, all.stats.conversationsFound, all.truncated]).toEqual([2, 2, undefined]);

    // Two messages fit: the oldest two Ben may open are the shared conversation's.
    expect(ids((await search(context(f.ben.id), f.drive.id, 2)).results)).toEqual([f.anaShared]);
  });

  it('answers for a scoped key and for a person without the drive', async () => {
    expect(ids((await search((await scopedKey(f.ben.id, f.drive.id)).context, f.drive.id)).results)).toEqual([f.benOwn, f.anaShared].sort());
    await expect(search((await scopedKey(f.ben.id, f.elsewhere.id)).context, f.drive.id)).rejects.toThrow('access to this drive');
    await expect(search(context(f.cy.id), f.drive.id)).rejects.toThrow('access to this drive');
  });
});

describe('ask_agent continuing a conversation', () => {
  it('continues own and shared conversations with their history', async () => {
    for (const [id, label] of [[f.benOwn, 'ben-own'], [f.anaShared, 'ana-shared']] as const) {
      model.prompts = [];
      expect(await ask(context(f.ben.id), f.agent.id, id)).toMatchObject({ success: true, conversationId: id });
      expect(model.prompts[0]).toContain(`${label} answer`);
      expect(await messageCount(id)).toBe(4);
    }
  });

  it('refuses any other conversation alike, before the model runs or anything is written', async () => {
    const otherAgent = await factories.createPage(f.drive.id, { type: 'AI_CHAT', title: 'Other', content: '' });
    const elsewhere = await chat(otherAgent.id, f.ben.id, 'ben-own');
    const refusals = [];
    for (const id of [f.anaPrivate, elsewhere]) {
      const result = await ask(context(f.ben.id), f.agent.id, id);
      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
      refusals.push(without(result, id));
      expect(await messageCount(id)).toBe(2);
    }
    expect(refusals[0]).toBe(refusals[1]);
    expect(model.prompts).toEqual([]);
  });

  it('answers for a scoped key and for a person without the page', async () => {
    const here = (await scopedKey(f.ben.id, f.drive.id)).context;
    expect((await ask(here, f.agent.id, f.benOwn)).success).toBe(true);
    expect((await ask(here, f.agent.id, f.anaPrivate)).success).toBe(false);
    expect((await ask((await scopedKey(f.ben.id, f.elsewhere.id)).context, f.agent.id, f.benOwn)).success).toBe(false);
    expect((await ask(context(f.cy.id), f.agent.id, f.anaShared)).success).toBe(false);
    expect(model.prompts).toHaveLength(1);
  });

  it('stops when the conversation cannot be created', async () => {
    vi.spyOn(conversationRepository, 'createConversation').mockRejectedValue(new Error('no database'));
    expect(await ask(context(f.ben.id), f.agent.id, f.benOwn)).toMatchObject({ success: false });
    expect(model.prompts).toEqual([]);
    expect(await messageCount(f.benOwn)).toBe(2);
  });
});

describe('agent mentions in a channel', () => {
  async function mention(channelId: string, userId: string) {
    model.prompts = [];
    await triggerMentionedAgentResponses({
      sender: credentialActor(userId, null), channelId, channelTitle: 'General', channelType: 'CHANNEL', sourceMessageId: createId(),
      content: `@[Helper](${f.agent.id}:page) hello`, driveId: f.drive.id, driveName: f.drive.name, driveSlug: f.drive.slug,
    });
    return model.prompts;
  }
  async function channel() {
    await db.insert(driveAgentMembers).values({ driveId: f.drive.id, agentPageId: f.agent.id, role: 'MEMBER', addedBy: f.ana.id });
    return factories.createPage(f.drive.id, { type: 'CHANNEL', title: 'General', content: '' });
  }
  const replies = async (channelId: string) =>
    (await db.select({ id: channelMessages.id }).from(channelMessages).where(eq(channelMessages.pageId, channelId))).length;

  it('answers each person, continuing that person\'s own conversation', async () => {
    const { id } = await channel();
    for (const userId of [f.ana.id, f.ben.id, f.ana.id, f.ben.id]) expect(await mention(id, userId)).toHaveLength(1);
    expect(await replies(id)).toBe(4);
    const rows = await db.select({ id: conversations.id, userId: conversations.userId }).from(conversations)
      .where(like(conversations.id, `channel:${id}:%`));
    expect(rows.map((row) => row.userId).sort()).toEqual([f.ana.id, f.ben.id].sort());
    for (const row of rows) expect(await messageCount(row.id)).toBe(4);
  });

  it('goes on with the channel\'s existing conversation for the person who owns it', async () => {
    const { id } = await channel();
    const existing = `channel:${id}:agent:${f.agent.id}`;
    await db.insert(conversations).values({ id: existing, userId: f.ana.id, type: 'page', contextId: f.agent.id, updatedAt: new Date() });
    await db.insert(messages).values({ id: createId(), conversationId: existing, userId: f.ana.id, role: 'user', content: 'EARLIER TURN' });

    expect((await mention(id, f.ana.id))[0]).toContain('EARLIER TURN');
    const bens = await mention(id, f.ben.id);
    expect(bens).toHaveLength(1);
    expect(bens[0]).not.toContain('EARLIER TURN');
    expect(await db.select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, existing), eq(messages.userId, f.ben.id)))).toEqual([]);
  });

  const ownConversations = async (channelId: string, userId: string) =>
    (await db.select({ id: conversations.id, isActive: conversations.isActive }).from(conversations)
      .where(and(like(conversations.id, `channel:${channelId}:%`), eq(conversations.userId, userId)))).sort((a, b) => a.id.localeCompare(b.id));

  it('uses only a conversation that belongs to the sender', async () => {
    const { id } = await channel();
    const base = `channel:${id}:agent:${f.agent.id}`;
    const others = [base, `${base}:user:${f.ben.id}`];
    await db.insert(conversations).values(others.map((conversationId) => (
      { id: conversationId, userId: f.ana.id, type: 'page' as const, contextId: f.agent.id, isShared: true, updatedAt: new Date() })));
    await db.insert(messages).values(others.map((conversationId) => (
      { id: createId(), conversationId, userId: f.ana.id, role: 'user' as const, content: 'ANOTHER PERSON\'S TURN' })));

    for (let turn = 0; turn < 2; turn += 1) {
      const prompts = await mention(id, f.ben.id);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain('ANOTHER PERSON');
    }
    for (const conversationId of others) expect(await messageCount(conversationId)).toBe(1);
    const bens = await ownConversations(id, f.ben.id);
    expect(bens).toHaveLength(1);
    expect(await messageCount(bens[0].id)).toBe(4);
  });

  it('starts a fresh conversation after a deleted one, and goes on with it', async () => {
    const { id } = await channel();
    await mention(id, f.ben.id);
    const [first] = await ownConversations(id, f.ben.id);
    await conversationRepository.softDeleteConversation(f.agent.id, first.id);

    for (let turn = 0; turn < 3; turn += 1) expect(await mention(id, f.ben.id)).toHaveLength(1);
    const rows = await ownConversations(id, f.ben.id);
    expect(rows.map((row) => row.isActive)).toEqual([false, true]);
    expect(await messageCount(first.id)).toBe(2);
    expect(await messageCount(rows[1].id)).toBe(6);

    // Cleanup removes deleted conversations for good; the one in use is still found.
    await db.delete(conversations).where(eq(conversations.id, first.id));
    await mention(id, f.ben.id);
    expect((await ownConversations(id, f.ben.id)).map((row) => row.id)).toEqual([rows[1].id]);
    expect(await messageCount(rows[1].id)).toBe(8);
  });

  it('two mentions at once by one person share one conversation', async () => {
    const { id } = await channel();
    const twice = () => Promise.all([mention(id, f.ben.id), mention(id, f.ben.id)]);
    await twice();
    const [first, ...more] = await ownConversations(id, f.ben.id);
    expect(more).toEqual([]);
    expect(await messageCount(first.id)).toBe(4);

    await conversationRepository.softDeleteConversation(f.agent.id, first.id);
    await twice();
    const rows = await ownConversations(id, f.ben.id);
    expect(rows).toHaveLength(2);
    expect(await messageCount(rows[1].id)).toBe(4);
  });
});
