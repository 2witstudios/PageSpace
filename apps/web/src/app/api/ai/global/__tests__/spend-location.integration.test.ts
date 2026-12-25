// @vitest-environment node
/**
 * THE COMPOSER OF A GLOBAL ASSISTANT CHAT NAMES THE SOURCE ITS NEXT MESSAGE SPENDS (SPEND-2).
 *
 * Each case reads the source as a composer does (the location, then the chat's source there) and then sends a typed
 * message from the same place, and compares the wallet named with the wallet the real gate reserves.
 *
 * Real: the session, Postgres, the routes, the gate. Replaced: only the language model, held open so that the
 * reservation can be read.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const model = vi.hoisted(() => ({ held: null as Promise<void> | null, built: [] as unknown[] }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  return {
    ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
    createAIProvider: vi.fn(async (_userId: string, _request: unknown, config: unknown) => {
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
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { imagoDriveAccess } from '@pagespace/db/schema/imago-drive-access';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { PERSONAL_ROOT_NOT_YET_CREATED } from '@pagespace/lib/billing/spend-target';
import { ensureTestDb } from '@/test/ensure-test-db';
import { userMessageTurnRequest } from '@/lib/ai/shared/chat-turn-request';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { assistantLocationKey } from '@/hooks/useAssistantSpendDrive';
import { conversationSpendKey, driveSpendKey } from '@/hooks/useConversationSpend';
import { GET as getLocation } from '../location/route';
import { GET as getSource } from '@/app/api/wallets/conversations/[conversationId]/route';
import { GET as getDriveSource } from '@/app/api/wallets/drives/[driveId]/route';
import { POST as postMessage } from '../[id]/messages/route';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ALLOWANCE = 100_000;
let ada: { id: string; token: string; sessionId: string; walletId: string };
let friend: string;
let friendWalletId: string;
/** The friend's drive, which Ada joined: calls there spend its wallet. */
let driveId: string;
let driveWalletId: string;
let channelId: string;
let pageId: string;
/** The friend's other drive, which Ada can't open. */
let closedDriveId: string;
let closedChannelId: string;

beforeAll(async () => {
  await ensureTestDb();
  const user = await factories.createUser({ name: 'Ada', subscriptionTier: 'pro', currentAiProvider: 'openai', currentAiModel: 'openai/gpt-5.4-nano' });
  const walletFor = async (userId: string) => (await db.insert(wallets).values({
    userId, monthlyRemainingCents: ALLOWANCE, monthlyAllowanceCents: ALLOWANCE,
    monthlyPeriodStart: new Date(), monthlyPeriodEnd: new Date(Date.now() + 86_400_000),
  }).returning())[0].id;
  const token = await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  ada = { id: user.id, token, sessionId: (await sessionService.validateSession(token))!.sessionId, walletId: await walletFor(user.id) };
  friend = (await factories.createUser({ name: 'Friend' })).id;
  friendWalletId = await walletFor(friend);
  const walletOf = async (id: string) => (await db.insert(wallets).values({
    userId: friend, subjectType: 'drive', subjectId: id, parentWalletId: friendWalletId, monthlyAllowanceCents: ALLOWANCE,
    monthlyPeriodStart: new Date(Date.now() - 86_400_000),
  }).returning())[0].id;
  driveId = (await factories.createDrive(friend, { name: 'Shared' })).id;
  await factories.createDriveMember(driveId, ada.id, { source: 'invite', role: 'ADMIN' });
  driveWalletId = await walletOf(driveId);
  channelId = (await factories.createPage(driveId, { type: 'CHANNEL', title: 'General' })).id;
  pageId = (await factories.createPage(driveId, { type: 'DOCUMENT', title: 'Plan' })).id;
  closedDriveId = (await factories.createDrive(friend, { name: 'Closed' })).id;
  await walletOf(closedDriveId);
  closedChannelId = (await factories.createPage(closedDriveId, { type: 'CHANNEL', title: 'Private' })).id;
});

const newChatsOnThePage = (enabled: boolean) => db.insert(featureFlagUserOverrides)
  .values({ flagKey: 'assistant_page_chats', userId: ada.id, enabled })
  .onConflictDoUpdate({ target: [featureFlagUserOverrides.flagKey, featureFlagUserOverrides.userId], set: { enabled } });

const everyone = () => [ada.id, friend];
const openHolds = () => db.select({ userId: creditHolds.userId, walletId: creditHolds.walletId }).from(creditHolds).where(inArray(creditHolds.userId, everyone()));

beforeEach(async () => {
  await vi.waitFor(async () => expect(await openHolds()).toEqual([]), { timeout: 15_000 });
  await db.delete(imagoDriveAccess).where(eq(imagoDriveAccess.userId, ada.id));
  model.held = null;
});

afterAll(async () => {
  await db.delete(conversations).where(inArray(conversations.userId, everyone()));
  await db.delete(creditHolds).where(inArray(creditHolds.userId, everyone()));
  await db.delete(creditLedger).where(inArray(creditLedger.userId, everyone()));
  await db.delete(aiUsageLogs).where(inArray(aiUsageLogs.userId, everyone()));
  await db.delete(wallets).where(eq(wallets.parentWalletId, friendWalletId));
  await db.delete(wallets).where(inArray(wallets.userId, everyone()));
  await deleteDrives(inArray(drives.ownerId, everyone()));
  await db.delete(users).where(inArray(users.id, everyone()));
});

const request = (path: string, body?: object) => new Request(`http://localhost${path}`, {
  method: body ? 'POST' : 'GET',
  headers: {
    'content-type': 'application/json', cookie: `session=${ada.token}`, origin: 'http://localhost',
    'x-csrf-token': generateCSRFToken(ada.sessionId), 'x-browser-session-id': `tab-${createId()}`,
  },
  ...(body && { body: JSON.stringify(body) }),
});

const chat = async (chosenWalletId: string | null = null) => (await db.insert(conversations).values({
  userId: ada.id, type: 'global', chosenWalletId, isActive: true, updatedAt: new Date(),
}).returning())[0].id;

/** The wallet a composer standing at `place` names: the two reads its hooks make. */
async function shown(conversationId: string, place: ContextRef): Promise<string | null> {
  const locationKey = assistantLocationKey(place);
  const drive = locationKey ? (await (await getLocation(request(locationKey))).json()).driveId : null;
  let response = await getSource(request(conversationSpendKey(conversationId, drive, true)!), { params: Promise.resolve({ conversationId }) });
  if (response.status === 404) {
    // A new chat is stored with its first message. Until then the composer shows what the drive the answer names would
    // pay for, or else the drive in view (useConversationSpend).
    const spendDrive = (await response.json()).newChatDriveId ?? drive;
    if (!spendDrive) return ada.walletId;
    response = await getDriveSource(request(driveSpendKey(spendDrive)!), { params: Promise.resolve({ driveId: spendDrive }) });
  }
  expect(response.status).toBe(200);
  const { resolved } = await response.json();
  if (resolved.kind !== 'spend') return null;
  return resolved.walletId === PERSONAL_ROOT_NOT_YET_CREATED ? ada.walletId : resolved.walletId;
}

/** The wallets a message typed at `place` reserves from while it runs. */
async function reserved(conversationId: string, place: ContextRef): Promise<(string | null)[]> {
  let release = () => {};
  model.held = new Promise<void>((resolve) => { release = resolve; });
  const response = await postMessage(request(`/api/ai/global/${conversationId}/messages`, {
    conversationId, contextRef: place, selectedProvider: 'openai', selectedModel: 'openai/gpt-5.4-nano',
    ...userMessageTurnRequest({ id: createId(), role: 'user', parts: [{ type: 'text', text: 'And this?' }] }),
  }), { params: Promise.resolve({ id: conversationId }) });
  const holds = await openHolds();
  release();
  expect(response.status).toBe(200);
  await response.text();
  return holds.map((hold) => hold.walletId);
}

describe('the source a global assistant composer names, against the one a message typed there reserves', () => {
  it.each([
    ['in a drive', (): ContextRef => ({ routeType: 'drive', driveId }), () => driveWalletId],
    ['on a page', (): ContextRef => ({ routeType: 'page', pageId, driveId }), () => driveWalletId],
    ['in a channel, which names no drive itself', (): ContextRef => ({ routeType: 'channel', pageId: channelId }), () => driveWalletId],
    ['in no drive', (): ContextRef => ({ routeType: 'other' }), () => ada.walletId],
    ['in a drive they cannot open', (): ContextRef => ({ routeType: 'drive', driveId: closedDriveId }), () => ada.walletId],
    ['in a channel they cannot open', (): ContextRef => ({ routeType: 'channel', pageId: closedChannelId }), () => ada.walletId],
  ])('should be the same %s', async (_label, place, pays) => {
    const conversationId = await chat();
    expect(await shown(conversationId, place())).toBe(pays());
    expect(await reserved(conversationId, place())).toEqual([pays()]);
  });

  it.each([
    ['its page', (): ContextRef => ({ routeType: 'page', pageId, driveId })],
    ['its channel', (): ContextRef => ({ routeType: 'channel', pageId: channelId })],
    ['the drive', (): ContextRef => ({ routeType: 'drive', driveId })],
  ])('should be their own credits when they keep the assistant out of the drive and are at %s', async (_label, place) => {
    await db.insert(imagoDriveAccess).values({ userId: ada.id, driveId, enabled: false });
    const conversationId = await chat();
    expect(await shown(conversationId, place())).toBe(ada.walletId);
    expect(await reserved(conversationId, place())).toEqual([ada.walletId]);
  });

  const newChatPlaces: [string, () => ContextRef, boolean, () => string][] = [
    ['at a page', () => ({ routeType: 'page', pageId, driveId }), true, () => driveWalletId],
    ['in a channel', () => ({ routeType: 'channel', pageId: channelId }), true, () => driveWalletId],
    ['in a drive they keep the assistant out of', () => ({ routeType: 'drive', driveId }), false, () => ada.walletId],
  ];

  it.each(newChatPlaces)('given new chats go on no page, should be the same for one that is not stored yet, %s', async (_label, place, enabled, pays) => {
    await newChatsOnThePage(false);
    await db.insert(imagoDriveAccess).values({ userId: ada.id, driveId, enabled });
    const conversationId = createId();
    expect(await shown(conversationId, place())).toBe(pays());
    expect(await reserved(conversationId, place())).toEqual([pays()]);
  });

  it.each(newChatPlaces)('should be the credits of their Home for a new chat that is not stored yet, %s', async (_label, place, enabled) => {
    await newChatsOnThePage(true);
    await db.insert(imagoDriveAccess).values({ userId: ada.id, driveId, enabled });
    const conversationId = createId();
    expect(await shown(conversationId, place())).toBe(ada.walletId);
    expect(await reserved(conversationId, place())).toEqual([ada.walletId]);
  });

  it('should be the one they picked for the chat, in a channel too', async () => {
    const conversationId = await chat(ada.walletId);
    const place: ContextRef = { routeType: 'channel', pageId: channelId };
    expect(await shown(conversationId, place)).toBe(ada.walletId);
    expect(await reserved(conversationId, place)).toEqual([ada.walletId]);
  });
});
