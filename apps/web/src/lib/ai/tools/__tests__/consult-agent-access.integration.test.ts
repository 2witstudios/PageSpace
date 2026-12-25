// @vitest-environment node
/**
 * Which agents a person, or an agent, may consult from a drive they are in, against PostgreSQL: the rule itself, the
 * consult engine, and a channel mention.
 *
 * Faked, and only these: the language model, the credit gate and the mention's credit hold, usage billing and realtime broadcasts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { driveAgentMembers, pagePermissions } from '@pagespace/db/schema/members';
import { channelMessages } from '@pagespace/db/schema/chat';
import { factories } from '@pagespace/db/test/factories';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const model = vi.hoisted(() => ({ calls: 0 }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
  createAIProvider: vi.fn(async () => {
    const { DEFAULT_PROVIDER, DEFAULT_MODEL } = await import('@/lib/ai/core/ai-providers-config');
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    return {
      provider: DEFAULT_PROVIDER,
      modelName: DEFAULT_MODEL,
      model: new MockLanguageModelV3({
        doGenerate: async () => {
          model.calls += 1;
          return { content: [{ type: 'text', text: 'AGENT-REPLY' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
        },
      }),
    };
  }),
}));
vi.mock('@pagespace/lib/billing/credit-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/billing/credit-gate')>()),
  canConsumeAI: vi.fn(async () => ({ allowed: true, reason: 'ok' })),
}));
vi.mock('@/lib/channels/mention-credit-gate', () => ({
  acquireMentionCreditHold: vi.fn(async () => ({ allowed: true, creditSpend: { spend: { kind: 'personal' } }, release: () => {} })),
}));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({ AIMonitoring: { trackUsage: vi.fn(async () => {}) } }));
vi.mock('@/lib/websocket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const stubbed: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) stubbed[name] = typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => {}) : value;
  return stubbed;
});

// The tool registry loads first, as the app's agent routes do.
import '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { canActorConsultAgent } from '../actor-permissions';
import { executeAskAgent } from '../agent-communication-tools';
import { triggerMentionedAgentResponses } from '@/lib/channels/agent-mention-responder';

const createdUsers: string[] = [];

/**
 * A drive with a member in it, and agents that are all members of the drive: three at home there, and two private ones
 * from another drive. The member also belongs to the second one's home drive.
 */
async function fixture() {
  const [owner, admin, member, outsider] = await Promise.all([0, 1, 2, 3].map(() => factories.createUser()));
  createdUsers.push(owner.id, admin.id, member.id, outsider.id);
  const drive = await factories.createDrive(owner.id);
  const elsewhere = await factories.createDrive(owner.id);
  const alsoTheirs = await factories.createDrive(owner.id);
  await factories.createDriveMember(drive.id, admin.id, { role: 'ADMIN' });
  await factories.createDriveMember(drive.id, member.id);
  await factories.createDriveMember(alsoTheirs.id, member.id);
  const channel = await factories.createPage(drive.id, { title: 'General', type: 'CHANNEL', content: '' });
  const agent = (title: string, driveId: string, isPrivate: boolean) => factories.createPage(driveId, { title, type: 'AI_CHAT', content: '', isPrivate, enabledTools: ['send_channel_message'] });
  const open = await agent('Open', drive.id, false);
  const closed = await agent('Closed', drive.id, true);
  const shared = await agent('Shared', drive.id, true);
  const guest = await agent('Guest', elsewhere.id, true);
  const knownGuest = await agent('Known guest', alsoTheirs.id, true);
  await db.insert(pagePermissions).values({ pageId: shared.id, userId: member.id, canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: owner.id });
  await db.insert(driveAgentMembers).values([open, closed, shared, guest, knownGuest].map((page) => ({ driveId: drive.id, agentPageId: page.id, role: 'MEMBER' as const, addedBy: owner.id })));
  return { owner, admin, member, outsider, drive, channel, agents: { open, closed, shared, guest, knownGuest } };
}

const contextFor = (userId: string, driveId: string) => ({
  userId, accessActor: credentialActor(userId, null), timezone: 'UTC', locationContext: { currentDrive: { id: driveId, name: 'Drive', slug: 'drive' } },
}) as ToolExecutionContext;

beforeEach(() => {
  model.calls = 0;
});
beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for this integration suite');
});
afterEach(async () => {
  if (createdUsers.length) await db.delete(users).where(inArray(users.id, createdUsers.splice(0)));
});

describe('consulting an agent', () => {
  it('a member consults the agents they can view and the drive\'s guest agents', async () => {
    const f = await fixture();
    const allowed = async (userId: string) => {
      const context = contextFor(userId, f.drive.id);
      const names = Object.keys(f.agents) as (keyof typeof f.agents)[];
      const answers = await Promise.all(names.map((name) => canActorConsultAgent(context, f.agents[name].id, f.drive.id)));
      // The engine passes no drive and reads it from the context; both forms answer the same.
      expect(await Promise.all(names.map((name) => canActorConsultAgent(context, f.agents[name].id)))).toEqual(answers);
      return names.filter((_, index) => answers[index]);
    };
    expect(await allowed(f.member.id)).toEqual(['open', 'shared', 'guest', 'knownGuest']);
    expect(await allowed(f.owner.id)).toEqual(['open', 'closed', 'shared', 'guest', 'knownGuest']);
    expect(await allowed(f.admin.id)).toEqual(['open', 'closed', 'shared', 'guest', 'knownGuest']);
    expect(await allowed(f.outsider.id)).toEqual([]);
  });

  it('follows the agent when it moves between drives', async () => {
    const f = await fixture();
    const context = contextFor(f.member.id, f.drive.id);
    await db.update(pages).set({ driveId: f.drive.id }).where(eq(pages.id, f.agents.guest.id));
    expect(await canActorConsultAgent(context, f.agents.guest.id)).toBe(false);
  });

  /** Ask through the engine; what came back, with the agent's id taken out. */
  const ask = async (context: ToolExecutionContext, agentId: string) => {
    const result = await executeAskAgent({ agentPath: '/Agent', agentId, question: 'Hello?' }, { experimental_context: context });
    return { success: result.success, text: JSON.stringify({ ...result, metadata: undefined }).replaceAll(agentId, 'ID') };
  };

  it('the engine answers for an agent the person may consult and refuses any other as an unknown one', async () => {
    const f = await fixture();
    const member = contextFor(f.member.id, f.drive.id);
    const refused = await ask(member, f.agents.closed.id);
    expect(refused).toEqual(await ask(member, createId()));
    expect(refused.success).toBe(false);
    expect(refused.text).not.toContain('Closed');
    expect(model.calls).toBe(0);

    for (const [userId, agent] of [[f.member.id, f.agents.shared], [f.member.id, f.agents.guest], [f.member.id, f.agents.knownGuest], [f.owner.id, f.agents.closed]] as const) {
      const answered = await ask(contextFor(userId, f.drive.id), agent.id);
      expect(answered.text).toContain('AGENT-REPLY');
      expect(answered.success).toBe(true);
    }
  });

  it('an agent consults another agent in its drive when it can view it', async () => {
    const f = await fixture();
    // The agent acts by its own membership, whoever is talking to it.
    const asAgent = { ...contextFor(f.owner.id, f.drive.id), chatSource: { type: 'page', agentPageId: f.agents.shared.id } } as ToolExecutionContext;
    expect(await ask(asAgent, f.agents.open.id)).toMatchObject({ success: true });
    const refused = await ask(asAgent, f.agents.closed.id);
    expect(refused).toEqual(await ask(asAgent, createId()));
    expect(refused.success).toBe(false);
    expect(model.calls).toBe(1);

    await db.update(driveAgentMembers).set({ role: 'ADMIN' }).where(eq(driveAgentMembers.agentPageId, f.agents.shared.id));
    expect(await ask(asAgent, f.agents.closed.id)).toMatchObject({ success: true });
  });

  it('a channel mention is answered by the agents the person may consult', async () => {
    const f = await fixture();
    /** Who replied when `userId` mentioned every agent in one message. */
    const repliers = async (userId: string) => {
      await triggerMentionedAgentResponses({
        sender: credentialActor(userId, null), channelId: f.channel.id, channelTitle: 'General', channelType: 'CHANNEL', sourceMessageId: createId(),
        content: `${Object.values(f.agents).map((agent) => `@[Agent](${agent.id}:page)`).join(' ')} hello`, driveId: f.drive.id, driveName: 'Drive', driveSlug: 'drive',
      });
      const replies = await db.select({ content: channelMessages.content, aiMeta: channelMessages.aiMeta }).from(channelMessages)
        .where(and(eq(channelMessages.pageId, f.channel.id), eq(channelMessages.isActive, true)));
      await db.delete(channelMessages).where(eq(channelMessages.pageId, f.channel.id));
      expect(replies.every((reply) => reply.content.includes('AGENT-REPLY'))).toBe(true);
      expect(model.calls).toBe(replies.length);
      model.calls = 0;
      return replies.map((reply) => reply.aiMeta?.senderName.replace(/ \(.*/, '')).sort();
    };
    expect(await repliers(f.member.id)).toEqual(['Guest', 'Known guest', 'Open', 'Shared']);
    expect(await repliers(f.owner.id)).toEqual(['Closed', 'Guest', 'Known guest', 'Open', 'Shared']);
  });
});
