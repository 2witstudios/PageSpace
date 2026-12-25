// @vitest-environment node
/**
 * What memory discovery reads, against a real Postgres: whose words, and which
 * chats an organization's model rule keeps out. Only the model, its key and the
 * credit gate are stand-ins.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversationMoves } from '@pagespace/db/schema/conversation-moves';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { ensureTestDb } from '@/test/ensure-test-db';

const stand = vi.hoisted(() => ({
  generateObject: vi.fn(async (_call: { messages: Array<{ content: string }> }) => ({ object: { claims: [] }, usage: {} })),
  createAIProvider: vi.fn(async (_userId: string, _choice: unknown, _options: { keyOnlyContent: { orgIds: string[] } }) => ({ model: {}, provider: 'p', modelName: 'm' })),
}));
vi.mock('ai', async (original) => ({ ...(await original<typeof import('ai')>()), generateObject: stand.generateObject }));
vi.mock('@/lib/ai/core/provider-factory', () => ({ createAIProvider: stand.createAIProvider, isProviderError: () => false }));
vi.mock('../memory-credit', () => ({ reserveMemoryCall: async () => ({ allowed: true, holdId: 'h', walletId: 'w', release: () => {} }) }));

vi.mock('@/lib/channels/mention-credit-gate', () => ({
  acquireMentionCreditHold: vi.fn(async () => ({ allowed: true, creditSpend: { spend: { kind: 'personal' } }, release: () => {} })),
}));

// The tool registry and the workflow executor import each other; load the registry first, as the app's agent routes do.
import '@/lib/ai/core/ai-tools';
import { executeAskAgent } from '@/lib/ai/tools/agent-communication-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { triggerMentionedAgentResponses } from '@/lib/channels/agent-mention-responder';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { runDiscoveryPasses } from '../discovery-service';

let userId: string;
let homeId: string;
let orgId: string;
let imagoPageId: string;
let plainPageId: string;

/** A chat of three questions and three replies: discovery needs at least three messages to run. */
async function chat(pageId: string | null, name: string): Promise<string> {
  const conversationId = createId();
  await db.insert(conversations).values({ id: conversationId, userId, type: pageId ? 'page' : 'global', contextId: pageId });
  for (let i = 0; i < 3; i++) {
    // A reply is stored under the person's id too.
    await db.insert(messages).values([
      { id: createId(), conversationId, userId, role: 'user', content: `asked-${name}` },
      { id: createId(), conversationId, userId, role: 'assistant', content: `replied-${name}` },
    ]);
  }
  return conversationId;
}

async function discover(): Promise<{ read: string; keyOrgIds: string[]; orgIds: string[] }> {
  const { orgIds } = await runDiscoveryPasses(userId);
  return {
    read: stand.generateObject.mock.calls[0]?.[0].messages[0].content ?? '',
    keyOrgIds: stand.createAIProvider.mock.calls[0]?.[2].keyOnlyContent.orgIds ?? [],
    orgIds,
  };
}
const allowOnly = (models: string[] | null) =>
  db.update(organizations).set({ policies: models ? { modelAllowlist: models } : {} }).where(eq(organizations.id, orgId));

beforeAll(async () => {
  await ensureTestDb();
  // On a paid plan, so the agents asked below may run whatever model the stand-in names.
  userId = (await factories.createUser({ subscriptionTier: 'pro' })).id;
  const home = await factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' });
  homeId = home.id;
  imagoPageId = (await provisionImagoAgents(userId)).agents.imago;
  plainPageId = (await factories.createPage(home.id, { title: 'Plain', type: 'AI_CHAT' })).id;
  const [org] = await db.insert(organizations).values({ name: 'Org', slug: `org-${createId()}`, ownerId: userId, policies: {} }).returning();
  orgId = org.id;
  await db.insert(orgMembers).values({ orgId, userId, role: 'OWNER' });
  await factories.createDrive(userId, { orgId, orgVisibility: 'OPEN' });
});
beforeEach(async () => {
  stand.generateObject.mockClear();
  stand.createAIProvider.mockClear();
  await db.delete(conversations).where(eq(conversations.userId, userId));
});
afterAll(async () => {
  if (!userId) return;
  await deleteDrives(eq(drives.ownerId, userId));
  if (orgId) await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(inArray(users.id, [userId]));
});

describe('runDiscoveryPasses (integration)', () => {
  it('should read the person\'s own messages and no reply, in every kind of chat', async () => {
    await allowOnly(null);
    for (const [pageId, name] of [[null, 'global'], [imagoPageId, 'imago'], [plainPageId, 'plain']] as const) await chat(pageId, name);

    const { read } = await discover();

    for (const name of ['global', 'imago', 'plain']) expect(read).toContain(`asked-${name}`);
    expect(read).not.toContain('replied-');
  });

  it('should not read a deleted chat, though its messages are still there', async () => {
    await allowOnly(null);
    for (const [pageId, name] of [[null, 'global'], [imagoPageId, 'imago'], [plainPageId, 'plain']] as const) {
      await chat(pageId, name);
      const deleted = await chat(pageId, `deleted-${name}`);
      await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, deleted));
    }

    const { read } = await discover();

    for (const name of ['global', 'imago', 'plain']) expect(read).toContain(`asked-${name}`);
    expect(read).not.toContain('asked-deleted-');
  });

  it('should count only what the person typed or said, not what an agent or automation wrote under their id', async () => {
    await allowOnly(null);
    for (const pageId of [null, plainPageId]) {
      const conversationId = createId();
      await db.insert(conversations).values({ id: conversationId, userId, type: pageId ? 'page' : 'global', contextId: pageId });
      const row = { conversationId, userId, role: 'user' };
      await db.insert(messages).values([
        { ...row, id: createId(), content: 'typed-words' },
        { ...row, id: createId(), content: 'spoken-words', source: 'voice' },
        { ...row, id: createId(), content: 'more-typed-words' },
        { ...row, id: createId(), content: 'other-agent', source: 'agent' },
        { ...row, id: createId(), content: 'other-wakeup', source: 'wakeup' },
        { ...row, id: createId(), content: 'other-workflow', source: 'workflow' },
        { ...row, id: createId(), content: 'other-named', sourceAgentId: plainPageId },
      ]);
    }

    const { read } = await discover();

    for (const own of ['typed-words', 'spoken-words', 'more-typed-words']) expect(read.split(own).length - 1).toBeGreaterThanOrEqual(2);
    expect(read).not.toContain('other-');
  });

  it('should not count a question an agent asks another one, whatever page is in view', async () => {
    await allowOnly(null);
    await chat(plainPageId, 'plain');
    const asking = (await factories.createPage(homeId, { title: 'Asking', type: 'AI_CHAT' })).id;
    // A member of the drive, so it may consult the other agent there.
    await db.insert(driveAgentMembers).values({ driveId: homeId, agentPageId: asking, role: 'MEMBER', addedBy: userId });
    const inView = (id: string, type: string) => ({ currentPage: { id, title: 'x', type, path: '/x' } });
    const context = (over: Partial<ToolExecutionContext>) =>
      ({ userId, accessActor: credentialActor(userId, null), conversationId: createId(), ...over }) as ToolExecutionContext;
    const from = [
      context({ chatSource: { type: 'page', agentPageId: asking }, locationContext: inView(homeId, 'FOLDER') }),
      context({ locationContext: inView(plainPageId, 'AI_CHAT') }),
      context({}),
    ];
    // The model is a stand-in, so there is no answer; the question is stored before it is asked.
    for (const experimental_context of from) await executeAskAgent({ agentId: plainPageId, agentPath: '/Plain', question: 'other-question' }, { experimental_context });

    const stored = await db.select({ source: messages.source, sourceAgentId: messages.sourceAgentId, content: messages.content })
      .from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId)).where(eq(conversations.userId, userId));
    const questions = stored.filter((row) => row.content.includes('other-question'));
    expect(questions.map((row) => row.source)).toEqual(['agent', 'agent', 'agent']);
    expect(questions.map((row) => row.sourceAgentId).filter(Boolean)).toEqual([asking]);

    const { read } = await discover();
    expect(read).toContain('asked-plain');
    expect(read).not.toContain('other-question');
  });

  it('should count what the person writes to an agent they mention in a channel', async () => {
    await allowOnly(null);
    const channel = await factories.createPage(homeId, { title: 'General', type: 'CHANNEL', content: '' });
    const agent = await factories.createPage(homeId, { title: 'Helper', type: 'AI_CHAT', content: '', enabledTools: ['send_channel_message'] });
    await db.insert(driveAgentMembers).values({ driveId: homeId, agentPageId: agent.id, role: 'MEMBER', addedBy: userId });
    for (let i = 0; i < 3; i++) {
      await triggerMentionedAgentResponses({
        sender: credentialActor(userId, null), channelId: channel.id, channelTitle: 'General', channelType: 'CHANNEL', sourceMessageId: createId(),
        content: `@[Helper](${agent.id}:page) mentioned-words`, driveId: homeId, driveName: 'Home', driveSlug: 'home',
      });
    }

    const { read } = await discover();
    expect(read).toContain('mentioned-words');
  });

  it('should leave Imago chats out, like global ones, when one of the person\'s orgs does not allow the model', async () => {
    await allowOnly(['some/other-model']);
    for (const [pageId, name] of [[null, 'global'], [imagoPageId, 'imago'], [plainPageId, 'plain']] as const) await chat(pageId, name);

    const { read } = await discover();

    expect(read).toContain('asked-plain');
    expect(read).not.toContain('asked-global');
    expect(read).not.toContain('asked-imago');
  });

  it('should count every org of the person for the key when an Imago chat is read, and none for another agent\'s', async () => {
    await allowOnly(null);
    await chat(plainPageId, 'plain');
    expect(await discover()).toMatchObject({ keyOrgIds: [], orgIds: [] });

    stand.createAIProvider.mockClear();
    await chat(imagoPageId, 'imago');
    expect(await discover()).toMatchObject({ keyOrgIds: [orgId], orgIds: [] });
  });

  it('should read a moved chat only from its move on, and every other chat whole', async () => {
    await allowOnly(null);
    const moved = await chat(imagoPageId, 'moved');
    await chat(imagoPageId, 'imago');
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
    await db.update(messages).set({ createdAt: hoursAgo(5) }).where(eq(messages.conversationId, moved));
    await db.insert(conversationMoves).values({
      conversationId: moved, userId, targetPageId: imagoPageId, previousIsShared: false, runId: 'run', movedAt: hoursAgo(3),
    });
    const [{ movedAt }] = await db.select().from(conversationMoves).where(eq(conversationMoves.conversationId, moved));
    await db.insert(messages).values([
      { id: createId(), conversationId: moved, userId, role: 'user', content: 'asked-just-before', createdAt: new Date(movedAt.getTime() - 1) },
      { id: createId(), conversationId: moved, userId, role: 'user', content: 'asked-at-the-move', createdAt: movedAt },
    ]);
    await db.insert(messages).values({ id: createId(), conversationId: moved, userId, role: 'user', content: 'asked-since', createdAt: hoursAgo(1) });

    const { read } = await discover();

    expect(read).toContain('asked-since');
    expect(read).toContain('asked-at-the-move');
    expect(read).not.toContain('asked-just-before');
    expect(read).toContain('asked-imago');
    expect(read).not.toContain('asked-moved');
  });
});
