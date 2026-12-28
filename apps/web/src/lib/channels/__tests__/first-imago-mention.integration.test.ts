// @vitest-environment node
/**
 * #3571: the first time a person mentions their own Imago in a channel, it answers as it does later. Until then they
 * have no chat with it there, and Imago is only recognised as its person's inside one.
 *
 * Real: Postgres, Imago provisioning, the responder, the consult, and the reply posted to the channel. Replaced: the
 * language model, the reply's credit hold, usage billing and realtime broadcasts.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const calls = vi.hoisted(() => ({ model: 0, creditsLeft: true, readsPageId: null as string | null, prompts: [] as string[] }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  return {
    ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
    createAIProvider: vi.fn(async () => ({
      provider: 'ollama',
      modelName: 'openai/gpt-6-luna',
      model: new Mock({
        doGenerate: async ({ prompt }) => {
          calls.model += 1;
          calls.prompts.push(JSON.stringify(prompt));
          const reads = calls.readsPageId !== null && prompt.at(-1)?.role === 'user';
          return {
            content: reads
              ? [{ type: 'tool-call' as const, toolCallId: 'read', toolName: 'read_page', input: JSON.stringify({ title: 'Plan', pageId: calls.readsPageId }) }]
              : [{ type: 'text' as const, text: 'Here you go.' }],
            finishReason: reads ? { unified: 'tool-calls' as const, raw: 'tool_calls' } : { unified: 'stop' as const, raw: 'stop' },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            warnings: [],
          };
        },
      }),
    })),
  };
});
vi.mock('@/lib/channels/mention-credit-gate', () => ({
  acquireMentionCreditHold: vi.fn(async () => calls.creditsLeft
    ? { allowed: true, creditSpend: { spend: { kind: 'personal' } }, release: () => {} }
    : { allowed: false, error: 'out_of_credits' }),
}));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/ai-monitoring')>()),
  AIMonitoring: { trackUsage: vi.fn(async () => {}) },
}));
vi.mock('@/lib/websocket', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual).map(([name, value]) =>
    [name, typeof value === 'function' && name.startsWith('broadcast') ? vi.fn(async () => {}) : value]));
});

import { db } from '@pagespace/db/db';
import { eq, inArray, like } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations } from '@pagespace/db/schema/conversations';
import { creditHolds } from '@pagespace/db/schema/credits';
import { drives, pages } from '@pagespace/db/schema/core';
import { imagoDriveAccess } from '@pagespace/db/schema/imago-drive-access';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { builtinCommandId } from '@pagespace/lib/commands/command-core';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { ensureTestDb } from '@/test/ensure-test-db';
// The tool registry and the workflow executor import each other; load the registry first, as the app's agent routes do.
import '@/lib/ai/core/ai-tools';
import { triggerMentionedAgentResponses } from '@/lib/channels/agent-mention-responder';

let ownerId: string;
let otherId: string;
let driveId: string;
let othersDriveId: string;
let imagoId: string;
/** The tools an Imago is created with, which do not include send_channel_message. */
let createdWith: unknown;

beforeAll(async () => {
  await ensureTestDb();
  [ownerId, otherId] = [(await factories.createUser()).id, (await factories.createUser()).id];
  await db.insert(wallets).values([ownerId, otherId].map((userId) => ({ userId, monthlyRemainingCents: 100000 })));
  await factories.createDrive(ownerId, { kind: 'HOME', name: 'Home', slug: `home-${createId()}` });
  driveId = (await factories.createDrive(ownerId, { name: 'Acme', slug: `acme-${createId()}` })).id;
  othersDriveId = (await factories.createDrive(otherId, { name: 'Elsewhere', slug: `elsewhere-${createId()}` })).id;
  await factories.createDriveMember(driveId, otherId, { role: 'ADMIN' });
  imagoId = (await provisionImagoAgents(ownerId)).agents.imago;
  createdWith = (await db.select().from(pages).where(eq(pages.id, imagoId)))[0].enabledTools;
  // The other person can open and edit the Imago page itself, so only the rule about whose Imago it is stops them.
  await factories.createPagePermission(imagoId, otherId, { canEdit: true });
}, 60_000);

afterAll(async () => {
  const seeded = [ownerId, otherId].filter(Boolean);
  if (seeded.length === 0) return;
  await deleteDrives(inArray(drives.ownerId, seeded));
  // Tried again when an activity entry still being written in the background deadlocks with it.
  await vi.waitFor(async () => { await db.delete(users).where(inArray(users.id, seeded)); }, { timeout: 5_000 });
});

beforeEach(async () => {
  calls.model = 0;
  calls.creditsLeft = true;
  calls.readsPageId = null;
  calls.prompts.length = 0;
  // Billing is faked, so nothing gives back the credits a reply reserved.
  await db.delete(creditHolds).where(inArray(creditHolds.userId, [ownerId, otherId]));
  await db.update(pages).set({ enabledTools: createdWith }).where(eq(pages.id, imagoId));
  await db.delete(imagoDriveAccess).where(eq(imagoDriveAccess.userId, ownerId));
});

vi.setConfig({ testTimeout: 30_000 });

const newChannel = (inDrive = driveId) => factories.createPage(inDrive, { title: 'General', type: 'CHANNEL', content: '' });

const mention = (
  channelId: string,
  over: { senderId?: string; limited?: boolean; text?: string; parentId?: string; inDrive?: string } = {},
) => triggerMentionedAgentResponses({
  sender: credentialActor(over.senderId ?? ownerId, null), senderLimitedToDrives: over.limited ?? false,
  channelId, channelTitle: 'General', sourceMessageId: createId(), parentId: over.parentId,
  content: `@[Imago](${imagoId}:page) ${over.text ?? 'what is new?'}`, driveId: over.inDrive ?? driveId, driveName: 'Acme', driveSlug: 'acme',
});

const repliesIn = (channelId: string) => db.select().from(channelMessages).where(eq(channelMessages.pageId, channelId));
const chatsFor = (channelId: string) => db.select().from(conversations).where(like(conversations.id, `channel:${channelId}:%`));

describe("the first mention of a person's own Imago in a channel", () => {
  it('should be answered, and the next one in the same chat', async () => {
    const channel = await newChannel();

    await mention(channel.id);
    expect(await repliesIn(channel.id)).toMatchObject([{ content: 'Here you go.', aiMeta: { agentPageId: imagoId } }]);

    await mention(channel.id);
    expect(await repliesIn(channel.id)).toHaveLength(2);
    expect(await chatsFor(channel.id)).toMatchObject([{ userId: ownerId, contextId: imagoId, type: 'page', isShared: false }]);
  });

  it('given /help, should be answered', async () => {
    const channel = await newChannel();
    await mention(channel.id, { text: `/[help](${builtinCommandId('help')}:command)` });
    expect(await repliesIn(channel.id)).toHaveLength(1);
    expect(calls.model).toBe(0);
  });

  it('given a thread, should be answered in it', async () => {
    const channel = await newChannel();
    const [root] = await db.insert(channelMessages).values({ pageId: channel.id, userId: ownerId, content: 'Topic' }).returning();
    await mention(channel.id, { parentId: root.id });
    expect(await db.select().from(channelMessages).where(eq(channelMessages.parentId, root.id))).toMatchObject([{ content: 'Here you go.' }]);
  });

  it('given two at the same moment, should answer both in one chat', async () => {
    const channel = await newChannel();
    await Promise.all([mention(channel.id), mention(channel.id)]);
    expect(await repliesIn(channel.id)).toHaveLength(2);
    expect(await chatsFor(channel.id)).toHaveLength(1);
  });

  it('should be answered again after the person deleted that chat', async () => {
    const channel = await newChannel();
    await mention(channel.id);
    await db.update(conversations).set({ isActive: false }).where(like(conversations.id, `channel:${channel.id}:%`));

    await mention(channel.id);

    expect(await repliesIn(channel.id)).toHaveLength(2);
    expect((await chatsFor(channel.id)).filter((chat) => chat.isActive)).toHaveLength(1);
  });
});

describe('what Imago reads for an answer', () => {
  it.each([
    ['a drive its person lets it into', true],
    ['a drive its person keeps it out of', false],
  ])('given a page in %s, should follow that choice', async (_what, enabled) => {
    const { id: elsewhere } = await factories.createDrive(ownerId, { name: 'Private', slug: `private-${createId()}` });
    calls.readsPageId = (await factories.createPage(elsewhere, { type: 'DOCUMENT', title: 'Plan', content: '<p>the launch code is teal</p>' })).id;
    await db.insert(imagoDriveAccess).values({ userId: ownerId, driveId: elsewhere, enabled });

    const channel = await newChannel();
    await mention(channel.id);

    expect(await repliesIn(channel.id)).toHaveLength(1);
    expect(calls.model).toBe(2);
    expect(calls.prompts.some((prompt) => prompt.includes('launch code is teal'))).toBe(enabled);
  });
});

describe('a first mention Imago does not answer', () => {
  /** No reply, no model call, and no chat left behind. */
  async function expectNothing(channelId: string) {
    expect(await repliesIn(channelId)).toEqual([]);
    expect(await chatsFor(channelId)).toEqual([]);
    expect(calls.model).toBe(0);
  }

  it.each([
    ["someone else's Imago", { senderId: () => otherId, limited: false }],
    ['a key limited to drives', { senderId: () => ownerId, limited: true }],
  ])('given %s, whatever tools it was given', async (_what, { senderId, limited }) => {
    await db.update(pages).set({ enabledTools: null }).where(eq(pages.id, imagoId));
    const channel = await newChannel();
    await mention(channel.id, { senderId: senderId(), limited });
    await mention(channel.id, { senderId: senderId(), limited, text: `/[help](${builtinCommandId('help')}:command)` });
    await expectNothing(channel.id);
  });

  it("given someone else's Imago, as it is created", async () => {
    const channel = await newChannel();
    await mention(channel.id, { senderId: otherId });
    await expectNothing(channel.id);
  });

  it('given a drive its person keeps it out of', async () => {
    const channel = await newChannel();
    await db.insert(imagoDriveAccess).values({ userId: ownerId, driveId, enabled: false });
    await mention(channel.id);
    await expectNothing(channel.id);
  });

  it('given a channel its person cannot post in', async () => {
    const channel = await newChannel(othersDriveId);
    await mention(channel.id, { inDrive: othersDriveId });
    await expectNothing(channel.id);
  });

  it('given no credits to pay for it', async () => {
    calls.creditsLeft = false;
    const channel = await newChannel();
    await mention(channel.id);
    await expectNothing(channel.id);
  });
});
