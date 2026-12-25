// @vitest-environment node
/**
 * Every turn reads its chat's summary before it loads the chat's messages, so a message changed at any later moment
 * makes the turn's own summary write lose. Driven through the real routes and `executeAskAgent` against Postgres.
 *
 * A message is changed right after the summary was read: the history must have the change, the summary state must not.
 * Each turn is stopped where its history is prepared, before any model runs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

type Prepared = { history: unknown[]; summaryState: { summaryVersion: number } | null };
const seam = vi.hoisted(() => ({ prepared: [] as Prepared[], afterRead: null as (() => Promise<void>) | null }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
  createAIProvider: vi.fn(async () => ({ model: {}, provider: 'ollama', modelName: 'mock-model', keySource: 'managed' })),
  updateUserProviderSettings: vi.fn(async () => undefined),
}));
vi.mock('@/lib/ai/core/context-assembly', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/context-assembly')>()),
  prepareHistoryForModel: vi.fn(async (params: Prepared) => {
    seam.prepared.push(params);
    throw new Error('stopped before the model');
  }),
}));
vi.mock('@/lib/ai/core/compaction/compaction-repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../compaction-repository')>();
  return {
    ...actual,
    getState: vi.fn(async (...args: Parameters<typeof actual.getState>) => {
      const state = await actual.getState(...args);
      const change = seam.afterRead;
      seam.afterRead = null;
      await change?.();
      return state;
    }),
  };
});

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateToken } from '@pagespace/lib/auth/token-utils';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { POST as postPage } from '@/app/api/ai/chat/route';
import { POST as postGlobal } from '@/app/api/ai/global/[id]/messages/route';
import { POST as postV1 } from '@/app/api/v1/chat/completions/route';
import { executeAskAgent } from '@/lib/ai/tools/agent-communication-tools';
import { ensureTestDb } from '@/test/ensure-test-db';
import { changeSummarisedMessage } from '../change-message';
import { upsertState } from '../compaction-repository';

vi.setConfig({ testTimeout: 60_000 });

let userId: string;
let driveId: string;
let pageId: string;
let sessionHeaders: Record<string, string>;
let apiHeaders: Record<string, string>;

beforeAll(async () => {
  await ensureTestDb();
  userId = (await factories.createUser({ subscriptionTier: 'pro' })).id;
  await db.insert(wallets).values({ userId, monthlyRemainingCents: 100_000 });
  await factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' });
  driveId = (await factories.createDrive(userId)).id;
  pageId = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Agent' })).id;
  const session = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  sessionHeaders = { 'content-type': 'application/json', authorization: `Bearer ${session}`, 'x-browser-session-id': 'browser-summary' };
  const key = generateToken('mcp');
  await db.insert(mcpTokens).values({ userId, tokenHash: key.hash, tokenPrefix: key.tokenPrefix, name: 'key', isScoped: false });
  apiHeaders = { 'content-type': 'application/json', authorization: `Bearer ${key.token}` };
}, 60_000);

afterAll(async () => {
  if (!userId) return;
  await deleteDrives(eq(drives.ownerId, userId));
  await db.delete(users).where(eq(users.id, userId));
});

beforeEach(() => {
  seam.prepared.length = 0;
  seam.afterRead = null;
});

const uiMessages = () => [{ id: createId(), role: 'user', parts: [{ type: 'text', text: 'And now?' }] }];
const post = (url: string, headers: Record<string, string>, body: object) =>
  new Request(`http://localhost${url}`, { method: 'POST', headers, body: JSON.stringify(body) });

const TURNS: Array<[string, 'page' | 'global', (chatId: string) => Promise<unknown>]> = [
  ['a page chat', 'page', (chatId) => postPage(post('/api/ai/chat', sessionHeaders, { messages: uiMessages(), chatId: pageId, conversationId: chatId }))],
  ['a global chat', 'global', (chatId) =>
    postGlobal(post(`/api/ai/global/${chatId}/messages`, sessionHeaders, { messages: uiMessages(), conversationId: chatId }), { params: Promise.resolve({ id: chatId }) })],
  ['the completions API', 'page', (chatId) =>
    postV1(post('/api/v1/chat/completions', apiHeaders, { model: `ps-agent://${pageId}`, conversation_id: chatId, messages: [{ role: 'user', content: 'And now?' }] }))],
  ['ask_agent', 'page', (chatId) =>
    executeAskAgent(
      { agentPath: '/agent', agentId: pageId, question: 'And now?', conversationId: chatId },
      { toolCallId: createId(), messages: [], experimental_context: { userId, accessActor: credentialActor(userId, null) } },
    )],
];

describe.each(TURNS)('a turn of %s', (_name, source, run) => {
  it('reads the summary before the messages, so its own summary loses to a change made meanwhile', async () => {
    const chatId = createId();
    const [first, second] = [createId(), createId()];
    await db.insert(conversations).values({ id: chatId, userId, type: source, contextId: source === 'page' ? pageId : null });
    const at = Date.now() - 60_000;
    await db.insert(messages).values([
      { id: first, conversationId: chatId, userId, role: 'user', content: 'as first written', createdAt: new Date(at) },
      { id: second, conversationId: chatId, userId, role: 'assistant', content: 'an answer', createdAt: new Date(at + 1000) },
    ]);
    const summary = {
      conversationId: chatId, source, pageId: source === 'page' ? pageId : null, summary: 'both', summaryTokens: 5,
      compactedUpToMessageId: second, compactedUpToCreatedAt: new Date(at + 1000), summarizerModel: 'test-model', lastCompactedAt: new Date(),
    };
    expect(await upsertState({ ...summary, expectedVersion: null })).toBe(true);
    seam.afterRead = () => db.transaction(async (tx) => {
      await changeSummarisedMessage(tx, first, () => tx.update(messages).set({ content: 'as changed' }).where(eq(messages.id, first)));
    });

    const answer = await run(chatId);
    await vi.waitFor(() => expect(seam.prepared, JSON.stringify(answer)).toHaveLength(1), { timeout: 15_000 });

    const [{ history, summaryState }] = seam.prepared;
    expect(JSON.stringify(history)).toContain('as changed');
    expect(summaryState).toMatchObject({ summaryVersion: 1 });
    expect(await upsertState({ ...summary, summary: 'from this turn', expectedVersion: summaryState?.summaryVersion ?? null })).toBe(false);
    const stored = await db.select().from(conversationCompactions).where(eq(conversationCompactions.conversationId, chatId));
    expect(stored.map((row) => row.summary)).toEqual(['']);
  });
});
