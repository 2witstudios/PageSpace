// @vitest-environment node
/**
 * A SIDE QUESTION (/btw) SPENDS WHAT A TYPED MESSAGE SPENDS: in a chat created through the API (IMX-3.67), and in a
 * Global Assistant chat, from the place it is asked (IMX-3.71).
 *
 * Each case asks a side question and sends a message in the same chat (on its agent's page, or from the same place), and compares the wallet the
 * real gate reserves, the wallet finally charged, and whose key runs the call.
 *
 * Real: the session, Postgres, both routes, the key decision, the gate, settlement. Replaced: only the language model,
 * which can be held open so that the reservation can be read.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const plane = vi.hoisted(() => ({ configured: true }));
const model = vi.hoisted(() => ({ held: null as Promise<void> | null, built: [] as Array<{ driveId?: string | null; keySource?: { source: string } }> }));

vi.mock('@/lib/agent-accounts/agent-accounts-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent-accounts/agent-accounts-config')>()),
  isAgentAccountsConfigured: () => plane.configured,
}));
vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  return {
    ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
    createAIProvider: vi.fn(async (_userId: string, _request: unknown, config: { driveId?: string | null; keySource?: { source: string } }) => {
      model.built.push(config);
      return {
        model: new Mock({
          doStream: async () => {
            const held = model.held;
            return {
              stream: new ReadableStream({
                async start(controller) {
                  controller.enqueue({ type: 'stream-start', warnings: [] });
                  controller.enqueue({ type: 'text-start', id: 't1' });
                  controller.enqueue({ type: 'text-delta', id: 't1', delta: 'An answer.' });
                  await held;
                  controller.enqueue({ type: 'text-end', id: 't1' });
                  controller.enqueue({
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 200_000, noCache: 200_000, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 50_000, text: 50_000, reasoning: 0 },
                    },
                  });
                  controller.close();
                },
              }),
            };
          },
        }),
        provider: 'openai',
        modelName: 'openai/gpt-5.4-nano',
      };
    }),
    updateUserProviderSettings: vi.fn(async () => undefined),
  };
});

import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import type { TenantId } from '@pagespace/db/schema/agent-accounts';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { imagoDriveAccess } from '@pagespace/db/schema/imago-drive-access';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { driveAgentMembers, driveMembers } from '@pagespace/db/schema/members';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { createAgentAccountRepository } from '@pagespace/lib/agent-accounts/agent-account-repository';
import type { CanonicalOrigin } from '@pagespace/lib/agent-accounts/canonical-request';
import { MODEL_KEY_PROVIDER_SLUG } from '@pagespace/lib/agent-accounts/inference/model-key';
import { readSpendFallbackHeaders } from '@pagespace/lib/billing/spend-fallback';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { ensureTestDb } from '@/test/ensure-test-db';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { userMessageTurnRequest } from '@/lib/ai/shared/chat-turn-request';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { POST as postPageChat } from '@/app/api/ai/chat/route';
import { POST as postGlobalChat } from '@/app/api/ai/global/[id]/messages/route';
import { POST as postSideQuestion } from '../route';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Person = { id: string; token: string; sessionId: string; walletId: string };
let owner: Person;
let reader: Person;
let lead: string;
let orgId: string;
let orgDriveId: string;
let agentId: string;
let ownDriveId: string;
let ownAgentId: string;
let poolId: string;
let driveWalletId: string;
// The lead's personal drive, which the owner joined: its wallet is empty and its rule moves calls to the caller's own credits.
let friendDriveId: string;
let friendAgentId: string;
let friendDriveWalletId: string;

const ALLOWANCE = 100_000;

async function person(name: string): Promise<Person> {
  const user = await factories.createUser({ name, subscriptionTier: 'pro', currentAiProvider: 'openai', currentAiModel: 'openai/gpt-5.4-nano' });
  const [wallet] = await db.insert(wallets).values({
    userId: user.id, monthlyRemainingCents: ALLOWANCE, monthlyAllowanceCents: ALLOWANCE,
    monthlyPeriodStart: new Date(), monthlyPeriodEnd: new Date(Date.now() + 86_400_000),
  }).returning();
  const token = await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  return { id: user.id, token, sessionId: claims!.sessionId, walletId: wallet.id };
}

beforeAll(async () => {
  await ensureTestDb();
  owner = await person('Owner');
  reader = await person('Reader');
  lead = (await factories.createUser({ name: 'Lead' })).id;
  const [org] = await db.insert(organizations).values({ name: 'Northwind', slug: `northwind-${createId()}`, ownerId: lead }).returning();
  orgId = org.id;
  await factories.createOrgSubscription(orgId);
  await db.insert(orgMembers).values([
    { orgId, userId: lead, role: 'OWNER' }, { orgId, userId: owner.id, role: 'MEMBER' }, { orgId, userId: reader.id, role: 'MEMBER' },
  ]);
  orgDriveId = (await factories.createDrive(lead, { orgId, orgVisibility: 'OPEN', drivePrompt: 'From the organization.' })).id;
  for (const id of [owner.id, reader.id]) await factories.createDriveMember(orgDriveId, id, { source: 'org', role: 'ADMIN' });
  agentId = (await factories.createPage(orgDriveId, { type: 'AI_CHAT', title: 'Agent' })).id;
  ownDriveId = (await factories.createDrive(owner.id)).id;
  ownAgentId = (await factories.createPage(ownDriveId, { type: 'AI_CHAT', title: 'Own agent' })).id;
  poolId = (await db.insert(wallets).values({ ownerType: 'org', orgId, monthlyRemainingCents: 900_000 }).returning())[0].id;
  driveWalletId = (await db.insert(wallets).values({
    ownerType: 'org', orgId, subjectType: 'drive', subjectId: orgDriveId, parentWalletId: poolId,
    monthlyAllowanceCents: ALLOWANCE, monthlyPeriodStart: new Date(Date.now() - 86_400_000),
  }).returning())[0].id;
  friendDriveId = (await factories.createDrive(lead)).id;
  await factories.createDriveMember(friendDriveId, owner.id, { source: 'invite', role: 'ADMIN' });
  friendAgentId = (await factories.createPage(friendDriveId, { type: 'AI_CHAT', title: 'Agent' })).id;
  const [leadWallet] = await db.insert(wallets).values({ userId: lead, monthlyRemainingCents: ALLOWANCE }).returning();
  friendDriveWalletId = (await db.insert(wallets).values({
    userId: lead, subjectType: 'drive', subjectId: friendDriveId, parentWalletId: leadWallet.id, monthlyAllowanceCents: 0, fallbackRule: 'own_credits',
  }).returning())[0].id;
});

const people = () => [owner.id, reader.id];
const openHolds = () => db.select({ userId: creditHolds.userId, walletId: creditHolds.walletId }).from(creditHolds).where(inArray(creditHolds.userId, people()));

beforeEach(async () => {
  await vi.waitFor(async () => expect(await openHolds()).toEqual([]), { timeout: 15_000 });
  await db.update(wallets).set({ spentCents: 0, status: 'active' }).where(eq(wallets.id, driveWalletId));
  model.held = null;
  model.built = [];
});

afterAll(async () => {
  const everyone = [...people(), lead];
  await db.delete(conversations).where(inArray(conversations.userId, everyone));
  await db.delete(creditHolds).where(inArray(creditHolds.userId, everyone));
  await db.delete(creditLedger).where(inArray(creditLedger.userId, everyone));
  await db.delete(aiUsageLogs).where(inArray(aiUsageLogs.userId, everyone));
  await db.delete(wallets).where(eq(wallets.parentWalletId, poolId));
  await db.delete(wallets).where(inArray(wallets.id, [poolId, friendDriveWalletId]));
  await db.delete(wallets).where(inArray(wallets.userId, everyone));
  await deleteDrives(inArray(drives.id, [orgDriveId, ownDriveId, friendDriveId]));
  await db.delete(orgSubscriptions).where(eq(orgSubscriptions.orgId, orgId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(inArray(users.id, everyone));
});

async function apiChat(chosenWalletId: string | null = null, { agent = agentId, drive = orgDriveId }: { agent?: string; drive?: string | null } = {}): Promise<string> {
  const [row] = await db.insert(conversations).values({
    userId: owner.id, type: 'client', contextId: drive, agentPageId: agent, chosenWalletId, isShared: true, updatedAt: new Date(),
  }).returning();
  return row.id;
}

type Way = 'side question' | 'typed message';
/** On its agent's page, or in a global chat from `at`: null for a client that names no place. */
const send = (way: Way, conversationId: string, who: Person, agent = agentId, at?: ContextRef | null): Promise<Response> => {
  const request = (path: string, body: object) => new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', cookie: `session=${who.token}`, origin: 'http://localhost',
      'x-csrf-token': generateCSRFToken(who.sessionId), 'x-browser-session-id': `tab-${createId()}`,
    },
    body: JSON.stringify(body),
  });
  if (way === 'side question') return postSideQuestion(request('/api/ai/btw', { conversationId, question: 'And this?', ...(at && { contextRef: at }) }));
  return at !== undefined
    ? postGlobalChat(request(`/api/ai/global/${conversationId}/messages`, {
      conversationId, ...(at && { contextRef: at }), selectedProvider: 'openai', selectedModel: 'openai/gpt-5.4-nano',
      ...userMessageTurnRequest({ id: createId(), role: 'user', parts: [{ type: 'text', text: 'And this?' }] }),
    }), { params: Promise.resolve({ id: conversationId }) })
    : postPageChat(request('/api/ai/chat', {
      chatId: agent, conversationId, selectedProvider: 'openai', selectedModel: 'openai/gpt-5.4-nano',
      ...userMessageTurnRequest({ id: createId(), role: 'user', parts: [{ type: 'text', text: 'And this?' }] }),
    }));
};

/** What one call did: its answer, the wallet it reserved from while it ran, and the wallets it charged. */
async function spend(way: Way, conversationId: string, who: Person = owner, agent = agentId, at?: ContextRef | null) {
  let release = () => {};
  model.held = new Promise<void>((resolve) => { release = resolve; });
  model.built = [];
  const before = new Set((await db.select({ id: creditLedger.id }).from(creditLedger).where(inArray(creditLedger.userId, people()))).map((row) => row.id));
  const response = await send(way, conversationId, who, agent, at);
  if (!response.ok) {
    release();
    return { status: response.status, body: await response.json(), reserved: await openHolds(), charged: [], key: null };
  }
  const reserved = await openHolds();
  release();
  const stream = await response.text();
  const key = { driveId: model.built[0]?.driveId, source: model.built[0]?.keySource?.source };
  const charges = async () => (await db
    .select({ id: creditLedger.id, userId: creditLedger.userId, walletId: creditLedger.walletId })
    .from(creditLedger)
    .where(and(inArray(creditLedger.userId, people()), eq(creditLedger.entryType, 'usage'))))
    .filter((row) => !before.has(row.id))
    .map(({ userId, walletId }) => ({ userId, walletId }));
  await vi.waitFor(async () => {
    expect(await openHolds()).toEqual([]);
    if (reserved.length > 0) expect((await charges()).length).toBeGreaterThan(0);
  }, { timeout: 20_000 });
  return { status: response.status, body: null, reserved, charged: await charges(), key, fallback: readSpendFallbackHeaders(response.headers), stream };
}

/** A side question and a typed message, each in a new global chat with `picked` as its source, from the same place. */
const both = async (at: ContextRef | null, picked: string | null = null) => {
  const chat = async () => (await db.insert(conversations).values({
    userId: owner.id, type: 'global', chosenWalletId: picked, isActive: true, updatedAt: new Date(),
  }).returning())[0].id;
  return {
    side: await spend('side question', await chat(), owner, agentId, at),
    typed: await spend('typed message', await chat(), owner, agentId, at),
  };
};

describe('a side question, compared with a typed message in a Global Assistant chat', () => {
  let channelId: string;
  let closedDriveId: string;
  beforeAll(async () => {
    channelId = (await factories.createPage(orgDriveId, { type: 'CHANNEL', title: 'General' })).id;
    closedDriveId = (await factories.createDrive(lead)).id;
  });
  afterAll(async () => { await deleteDrives(eq(drives.id, closedDriveId)); });

  const paidBy = ({ side, typed }: Awaited<ReturnType<typeof both>>, walletId: string, driveId: string | null) => {
    const expected = [{ userId: owner.id, walletId }];
    // The final charge is on the wallet the credits were held on.
    expect(side).toMatchObject({ status: 200, reserved: expected, charged: expected, key: { driveId, source: 'managed' } });
    expect(typed).toMatchObject({ status: 200, reserved: expected, key: side.key });
    expect(new Set(typed.charged.map((row) => row.walletId))).toEqual(new Set([walletId]));
  };

  it.each([
    ['the drive wallet', () => driveWalletId, () => driveWalletId],
    ['their seat', () => poolId, () => poolId],
    ['their own credits', () => owner.walletId, () => owner.walletId],
    ['nothing', (): null => null, () => driveWalletId],
  ] as const)('should spend what a typed message does in a drive when they picked %s', async (_label, picked, pays) => {
    paidBy(await both({ routeType: 'drive', driveId: orgDriveId }, picked()), pays(), orgDriveId);
  });

  it.each([
    ['a page', (): ContextRef => ({ routeType: 'page', pageId: agentId, driveId: orgDriveId })],
    ['a channel, which names no drive itself', (): ContextRef => ({ routeType: 'channel', pageId: channelId })],
    ['a page, whatever drive the client names with it', (): ContextRef => ({ routeType: 'page', pageId: agentId, driveId: ownDriveId })],
  ])('should spend from the drive of %s', async (_label, place) => {
    paidBy(await both(place()), driveWalletId, orgDriveId);
  });

  it.each([
    ['in no drive', (): ContextRef => ({ routeType: 'other' })],
    ['from a client that names no place', (): null => null],
    ['in a drive they cannot open', (): ContextRef => ({ routeType: 'drive', driveId: closedDriveId })],
  ])('should spend their own credits %s', async (_label, place) => {
    paidBy(await both(place()), owner.walletId, null);
  });

  it('should spend their own credits in a drive they keep the assistant out of', async () => {
    await db.insert(imagoDriveAccess).values({ userId: owner.id, driveId: orgDriveId, enabled: false });
    try {
      for (const place of [{ routeType: 'drive', driveId: orgDriveId }, { routeType: 'channel', pageId: channelId }] as const) paidBy(await both(place), owner.walletId, null);
    } finally {
      await db.delete(imagoDriveAccess).where(eq(imagoDriveAccess.userId, owner.id));
    }
  });

  it.each([
    ['nothing', (): null => null],
    ['the drive wallet', () => driveWalletId],
  ] as const)('should never spend from a drive whose organization does not accept their sign-in, having picked %s', async (_label, picked) => {
    await db.update(organizations).set({ policies: { requireStrongSignIn: true } }).where(eq(organizations.id, orgId));
    try {
      // A drive wallet they picked earlier does not count either: outside its drive it is no source of theirs.
      paidBy(await both({ routeType: 'drive', driveId: orgDriveId }, picked()), owner.walletId, null);
    } finally {
      await db.update(organizations).set({ policies: {} }).where(eq(organizations.id, orgId));
    }
  });

  it('should be refused as a typed message is when the drive wallet is empty', async () => {
    await db.update(wallets).set({ spentCents: ALLOWANCE }).where(eq(wallets.id, driveWalletId));
    const { side, typed } = await both({ routeType: 'drive', driveId: orgDriveId }, driveWalletId);
    expect(side).toMatchObject({ status: 402, reserved: [], charged: [] });
    expect({ status: side.status, body: side.body }).toEqual({ status: typed.status, body: typed.body });
  });
});

describe('a side question, compared with a typed message in the same chat created through the API', () => {
  it.each([
    ['the drive wallet', () => driveWalletId, () => driveWalletId],
    ['their seat', () => poolId, () => poolId],
    ['their own credits', () => owner.walletId, () => owner.walletId],
    ['nothing', (): null => null, () => driveWalletId],
  ] as const)('should reserve from and charge what a typed message does when its owner picked %s', async (_label, picked, pays) => {
    // A chat each: the first call in a chat with nothing picked stores its source there.
    const side = await spend('side question', await apiChat(picked()));
    const typed = await spend('typed message', await apiChat(picked()));

    const expected = [{ userId: owner.id, walletId: pays() }];
    expect(side).toMatchObject({ status: 200, reserved: expected, charged: expected });
    expect(typed).toMatchObject({ status: 200, reserved: expected });
    // A typed message can also pay for naming the chat: every charge is the same wallet's.
    expect(new Set(typed.charged.map((row) => row.walletId))).toEqual(new Set([pays()]));
    expect(side.key).toEqual({ driveId: orgDriveId, source: 'managed' });
    expect(side.key).toEqual(typed.key);
  });

  it.each([
    ['empty', { spentCents: ALLOWANCE }],
    ['paused', { status: 'paused' as const }],
  ])('should be refused as a typed message is when the picked drive wallet is %s', async (_label, state) => {
    await db.update(wallets).set(state).where(eq(wallets.id, driveWalletId));
    const chat = await apiChat(driveWalletId);

    const side = await spend('side question', chat);
    const typed = await spend('typed message', chat);

    expect(side).toMatchObject({ status: 402, reserved: [], charged: [] });
    expect({ status: side.status, body: side.body }).toEqual({ status: typed.status, body: typed.body });
  });

  it('should fall back as a typed message does, and say so, when a personal drive’s rule moves an empty drive wallet to their own credits', async () => {
    const elsewhere = { agent: friendAgentId, drive: friendDriveId };
    const chat = await apiChat(friendDriveWalletId, elsewhere);

    const side = await spend('side question', chat, owner, friendAgentId);
    const typed = await spend('typed message', chat, owner, friendAgentId);

    const expected = [{ userId: owner.id, walletId: owner.walletId }];
    expect(side).toMatchObject({ status: 200, reserved: expected, charged: expected });
    expect(typed).toMatchObject({ status: 200, reserved: expected });
    // The side question says it on its response, the typed message in its stream.
    expect(side.fallback).toEqual({ from: 'drive_wallet', to: 'own_credits', walletId: owner.walletId });
    expect(typed.stream).toContain(JSON.stringify(side.fallback));
  });

  it.each([['the owner’s own credits', () => owner.walletId], ['the seat', () => poolId]] as const)(
    'should never spend for someone it is shared with from %s, though its owner picked it',
    async (_label, picked) => {
      const chat = await apiChat(picked());

      // As before: the side question answers only the owner of such a chat.
      expect(await spend('side question', chat, reader)).toMatchObject({ status: 404, reserved: [], charged: [] });

      const mine = [{ userId: reader.id, walletId: driveWalletId }];
      const typed = await spend('typed message', chat, reader);
      expect(typed).toMatchObject({ status: 200, reserved: mine });
      expect(new Set(typed.charged.map((row) => `${row.userId} ${row.walletId}`))).toEqual(new Set([`${reader.id} ${driveWalletId}`]));
    },
  );

  it.each([
    ['nothing', (): null => null],
    ['the drive wallet', () => friendDriveWalletId],
  ] as const)('should never spend from the drive once its owner has left it, having picked %s', async (_label, picked) => {
    await db.update(wallets).set({ monthlyAllowanceCents: ALLOWANCE }).where(eq(wallets.id, friendDriveWalletId));
    await db.delete(driveMembers).where(and(eq(driveMembers.driveId, friendDriveId), eq(driveMembers.userId, owner.id)));
    const elsewhere = { agent: friendAgentId, drive: friendDriveId };

    const side = await spend('side question', await apiChat(picked(), elsewhere), owner, friendAgentId);
    const typed = await spend('typed message', await apiChat(picked(), elsewhere), owner, friendAgentId);

    // Their own chat still answers them on their own credits, or refuses the pick; the agent's page is closed to them.
    const own = [{ userId: owner.id, walletId: owner.walletId }];
    expect(side).toMatchObject(picked() ? { status: 402, reserved: [], charged: [] } : { status: 200, reserved: own, charged: own });
    expect(typed).toMatchObject({ status: 403, reserved: [], charged: [] });
  });

  it.each([
    ['that names no drive', (): null => null],
    ['of another drive', () => ownDriveId],
  ] as const)('should refuse, in a chat %s, a sign-in the agent’s organization does not accept, as a typed message is refused', async (_label, drive) => {
    await db.update(organizations).set({ policies: { requireStrongSignIn: true } }).where(eq(organizations.id, orgId));
    try {
      const chat = await apiChat(poolId, { drive: drive() });
      const side = await spend('side question', chat);
      const typed = await spend('typed message', chat);

      expect(side).toMatchObject({ status: 403, body: { code: 'org_strong_sign_in_required' }, reserved: [], charged: [], key: null });
      expect(typed).toMatchObject({ status: 403, reserved: [], charged: [], key: null });
      // Someone it is shared with learns nothing of the policy.
      expect(await spend('side question', chat, reader)).toMatchObject({ status: 404, reserved: [], charged: [] });
    } finally {
      await db.update(organizations).set({ policies: {} }).where(eq(organizations.id, orgId));
    }
  });

  describe('when its owner has a model key of their own', () => {
    beforeAll(async () => {
      await db.insert(featureFlagUserOverrides).values({ flagKey: 'byok_model_key', userId: owner.id, enabled: true });
      const accounts = createAgentAccountRepository({ db });
      const row = await accounts.insert({
        draft: { kind: 'api_key', name: 'OpenRouter', allowedOrigins: ['https://openrouter.ai:443' as CanonicalOrigin], acknowledgment: 'dedicated_agent_account', providerSlug: MODEL_KEY_PROVIDER_SLUG },
        owner: { kind: 'user', userId: owner.id },
        tenantId: `user:${owner.id}` as TenantId,
        approvalPolicy: null,
      });
      await accounts.setCredentialVersion({ id: row.id, version: 1 });
    });

    it('should run a global chat on their key in their own drive or none, and on PageSpace’s in an organization’s, as a typed message does', async () => {
      for (const [place, driveId, source] of [
        [{ routeType: 'drive', driveId: ownDriveId }, ownDriveId, 'user_key'],
        [{ routeType: 'other' }, null, 'user_key'],
        [{ routeType: 'drive', driveId: orgDriveId }, orgDriveId, 'managed'],
      ] as const) {
        const { side, typed } = await both(place);
        const reserved = source === 'managed' ? [{ userId: owner.id, walletId: driveWalletId }] : [];
        expect(side).toMatchObject({ status: 200, key: { driveId, source }, reserved, charged: reserved });
        expect(typed).toMatchObject({ status: 200, key: side.key, reserved });
      }
    });

    it('should run on PageSpace’s key in an organization’s drive, as a typed message does', async () => {
      const chat = await apiChat();
      const side = await spend('side question', chat);
      expect(side.key).toEqual({ driveId: orgDriveId, source: 'managed' });
      expect((await spend('typed message', await apiChat())).key).toEqual(side.key);
    });

    it('should run on their key in their own drive, and cost no credits, as a typed message does', async () => {
      const own = { agent: ownAgentId, drive: ownDriveId };
      const side = await spend('side question', await apiChat(null, own), owner, ownAgentId);
      const typed = await spend('typed message', await apiChat(null, own), owner, ownAgentId);
      expect(side).toMatchObject({ key: { driveId: ownDriveId, source: 'user_key' }, reserved: [], charged: [] });
      expect(typed.key).toEqual(side.key);
      expect(typed.reserved).toEqual([]);
    });

    it('should run on PageSpace’s key when the agent carries an organization drive’s prompt, as a typed message does', async () => {
      await db.insert(driveAgentMembers).values({ driveId: orgDriveId, agentPageId: ownAgentId, includeContext: true, addedBy: lead });
      const own = { agent: ownAgentId, drive: ownDriveId };
      const side = await spend('side question', await apiChat(null, own), owner, ownAgentId);
      const typed = await spend('typed message', await apiChat(null, own), owner, ownAgentId);
      expect(side.key).toEqual({ driveId: ownDriveId, source: 'managed' });
      expect(typed.key).toEqual(side.key);
      expect(side.reserved).toEqual(typed.reserved);
    });

    describe('and the chat is an ordinary one, with an agent in their own drive', () => {
      const pageChat = async () => (await db.insert(conversations).values({
        userId: owner.id, type: 'page', contextId: ownAgentId, updatedAt: new Date(),
      }).returning())[0].id;
      const both = async () => ({
        side: await spend('side question', await pageChat(), owner, ownAgentId),
        typed: await spend('typed message', await pageChat(), owner, ownAgentId),
      });
      beforeEach(async () => {
        plane.configured = true;
        await db.delete(driveAgentMembers).where(eq(driveAgentMembers.agentPageId, ownAgentId));
      });
      afterAll(() => { plane.configured = true; });

      it('should run on their key, and cost no credits, as a typed message does', async () => {
        const { side, typed } = await both();
        expect(side).toMatchObject({ key: { driveId: ownDriveId, source: 'user_key' }, reserved: [], charged: [] });
        expect(typed).toMatchObject({ key: side.key, reserved: [] });
      });

      it('should run on PageSpace’s key, and be charged, when the agent carries an organization drive’s prompt, as a typed message is', async () => {
        await db.insert(driveAgentMembers).values({ driveId: orgDriveId, agentPageId: ownAgentId, includeContext: true, addedBy: lead });
        const { side, typed } = await both();
        const own = [{ userId: owner.id, walletId: owner.walletId }];
        expect(side).toMatchObject({ key: { driveId: ownDriveId, source: 'managed' }, reserved: own, charged: own });
        expect(typed).toMatchObject({ key: side.key, reserved: own });
      });

      it('should be refused when their key cannot be used, as a typed message is', async () => {
        plane.configured = false;
        const { side, typed } = await both();
        expect(side).toMatchObject({ status: 503, reserved: [], charged: [], key: null });
        expect({ status: side.status, body: side.body }).toEqual({ status: typed.status, body: typed.body });
      });
    });
  });
});
