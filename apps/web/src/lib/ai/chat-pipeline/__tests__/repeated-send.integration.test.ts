// @vitest-environment node
/**
 * IMX-3.65 — THE SAME MESSAGE SENT TWICE IS ANSWERED ONCE.
 *
 * A message is saved once per id, but every request used to start its own generation, so one
 * message sent from two browser tabs could get two replies and two charges.
 *
 * Real: the session, Postgres, both chat routes, the lock, the takeover, `streamText`. Replaced:
 * only the language model, which counts its calls, can be held open to keep a reply running, and can
 * fail as a provider does.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const model = vi.hoisted(() => ({ calls: 0, held: null as Promise<void> | null, fails: false }));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/core/provider-factory')>();
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  return {
    ...actual,
    createAIProvider: vi.fn(async () => ({
      model: new Mock({
        doStream: async () => {
          model.calls += 1;
          if (model.fails) throw new Error('The provider is down.');
          const held = model.held;
          return {
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 't1' });
                controller.enqueue({ type: 'text-delta', id: 't1', delta: 'Only once.' });
                await held;
                controller.enqueue({ type: 'text-end', id: 't1' });
                controller.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 3, text: 3, reasoning: 0 },
                  },
                });
                controller.close();
              },
            }),
          };
        },
      }),
      provider: 'ollama',
      modelName: 'mock-model',
    })),
    updateUserProviderSettings: vi.fn(async () => undefined),
  };
});

import type { UIMessage } from 'ai';
import { db } from '@pagespace/db/db';
import { and, asc, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { aiStreamSessions } from '@pagespace/db/schema/ai-streams';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { creditHolds } from '@pagespace/db/schema/credits';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { globalChannelId } from '@pagespace/lib/ai/global-channel-id';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { ensureTestDb } from '@/test/ensure-test-db';
import { extractStructuredContentFromParts } from '@/lib/ai/core/message-utils';
import { readAdmissionEnvelope, STREAM_MODE_DETACHED, STREAM_MODE_HEADER } from '@/lib/ai/core/detached-stream-mode';
import { readLegacyStreamStart } from '@/lib/ai/core/legacy-stream-start';
import { regenerateTurnRequest, userMessageTurnRequest, type ChatTurnRequest } from '@/lib/ai/shared/chat-turn-request';
import { POST as postPageChat } from '@/app/api/ai/chat/route';
import { POST as postGlobalMessage } from '@/app/api/ai/global/[id]/messages/route';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let userId: string;
let token: string;
let pageId: string;

beforeAll(async () => {
  await ensureTestDb();
  const user = await factories.createUser();
  const drive = await factories.createDrive(user.id);
  userId = user.id;
  pageId = (await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Agent' })).id;
  await db.insert(wallets).values({
    userId, monthlyRemainingCents: 10_000, monthlyAllowanceCents: 10_000,
    monthlyPeriodStart: new Date(), monthlyPeriodEnd: new Date(Date.now() + 86_400_000),
  });
  token = await sessionService.createSession({
    userId, type: 'user', scopes: ['*'], expiresInMs: 60 * 60 * 1000, authentication: null,
  });
});

beforeEach(async () => {
  await onPlan('pro');
  // Each turn releases its reservation shortly after its reply is stored.
  await vi.waitFor(async () => expect(await openHolds()).toEqual([]), { timeout: 10_000 });
  model.calls = 0;
  model.held = null;
  model.fails = false;
});

afterAll(async () => {
  await deleteDrives(eq(drives.ownerId, userId));
  await db.delete(users).where(inArray(users.id, [userId]));
});

const onPlan = (subscriptionTier: 'free' | 'pro') => db.update(users).set({ subscriptionTier }).where(eq(users.id, userId));

type Surface = 'page' | 'global';

const userMessage = (): UIMessage => ({ id: createId(), role: 'user', parts: [{ type: 'text', text: 'Hello?' }] });

function post(surface: Surface, conversationId: string, turn: ChatTurnRequest, detached = true, chatId = pageId): Promise<Response> {
  const request = new Request('http://localhost/api/ai/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-browser-session-id': `tab-${createId()}`,
      ...(detached ? { [STREAM_MODE_HEADER]: STREAM_MODE_DETACHED } : {}),
    },
    body: JSON.stringify({
      ...(surface === 'page' ? { chatId } : {}),
      conversationId,
      selectedProvider: 'openai',
      selectedModel: 'openai/gpt-5.4-nano',
      ...turn,
    }),
  });
  return surface === 'page'
    ? postPageChat(request)
    : postGlobalMessage(request, { params: Promise.resolve({ id: conversationId }) });
}

async function admission(response: Response) {
  expect(response.status, await response.clone().text().catch(() => '')).toBe(200);
  const read = await readAdmissionEnvelope(response);
  if (read.kind !== 'detached') throw new Error(`expected an admission, got ${read.kind}`);
  return read.envelope;
}

/** The reply a send was told to follow. */
const admittedReply = async (response: Response): Promise<string> => (await admission(response)).messageId;

const replies = (conversationId: string) =>
  db
    .select({ id: messages.id, status: messages.status, content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.role, 'assistant'), eq(messages.isActive, true)))
    .orderBy(asc(messages.createdAt), asc(messages.id));

const finished = (conversationId: string, count = 1) =>
  vi.waitFor(async () => {
    const rows = await replies(conversationId);
    expect(rows.map((row) => row.status)).toEqual(Array(count).fill('complete'));
    return rows;
  }, { timeout: 20_000 });

const openHolds = () => db.select({ id: creditHolds.id }).from(creditHolds).where(eq(creditHolds.userId, userId));

/** A message that is stored, as a turn that got no further left it. */
async function storedMessage(surface: Surface): Promise<{ conversationId: string; message: UIMessage }> {
  const conversationId = createId();
  const message = userMessage();
  await db.insert(conversations).values({
    id: conversationId, userId, type: surface, contextId: surface === 'page' ? pageId : null, isActive: true, updatedAt: new Date(),
  });
  await db.insert(messages).values({
    id: message.id, conversationId, userId, role: 'user', content: 'Hello?', createdAt: new Date(Date.now() - 600_000),
  });
  return { conversationId, message };
}

describe.each<[Surface]>([['page'], ['global']])('the same message sent twice in a %s chat', (surface) => {
  it('should name the finished reply and not answer again', async () => {
    const conversationId = createId();
    const turn = userMessageTurnRequest(userMessage());
    const first = await admittedReply(await post(surface, conversationId, turn));
    await finished(conversationId);

    const second = await admittedReply(await post(surface, conversationId, turn));

    expect(second).toBe(first);
    expect(model.calls).toBe(1);
    expect((await finished(conversationId)).map((row) => row.id)).toEqual([first]);
    await vi.waitFor(async () => expect(await openHolds()).toEqual([]), { timeout: 10_000 });
  });

  it('should tell a client that reads the body which reply it is', async () => {
    const conversationId = createId();
    const turn = userMessageTurnRequest(userMessage());
    const first = await admittedReply(await post(surface, conversationId, turn));
    await finished(conversationId);

    expect(await readLegacyStreamStart(await post(surface, conversationId, turn, false))).toBe(first);
    expect(model.calls).toBe(1);
  });

  it('should follow a running reply and neither stop it nor start another', async () => {
    let release = () => {};
    model.held = new Promise<void>((resolve) => { release = resolve; });
    const conversationId = createId();
    const turn = userMessageTurnRequest(userMessage());
    const first = await admittedReply(await post(surface, conversationId, turn));
    await vi.waitFor(() => expect(model.calls).toBe(1), { timeout: 20_000 });

    // The free plan runs one reply at a time: the gate would refuse the repeat, so it must not be asked.
    await onPlan('free');
    const second = await admittedReply(await post(surface, conversationId, turn));
    release();

    expect(second).toBe(first);
    const [reply] = await finished(conversationId);
    expect(reply).toMatchObject({ id: first, content: expect.stringContaining('Only once.') });
    expect(model.calls).toBe(1);
  });

  it('should answer once when both arrive together', async () => {
    let release = () => {};
    model.held = new Promise<void>((resolve) => { release = resolve; });
    const conversationId = createId();
    const turn = userMessageTurnRequest(userMessage());

    const [one, two] = await Promise.all(
      [post(surface, conversationId, turn), post(surface, conversationId, turn)].map(async (sent) => admittedReply(await sent)),
    );
    release();

    expect(two).toBe(one);
    await finished(conversationId);
    expect(model.calls).toBe(1);
  });

  it.each([
    ['nothing', null],
    ['an empty reply that failed', 'interrupted'],
    ['a reply whose server died', 'streaming'],
  ] as const)('should be answered when the first try left %s', async (_label, status) => {
    const { conversationId, message } = await storedMessage(surface);
    if (status) {
      const replyId = createId();
      const startedAt = new Date(Date.now() - 599_000);
      await db.insert(messages).values({ id: replyId, conversationId, role: 'assistant', content: '', status, createdAt: startedAt });
      await db.insert(aiStreamSessions).values({
        messageId: replyId, channelId: surface === 'page' ? pageId : `user:${userId}:global`, conversationId, userId,
        answeredMessageId: message.id, status: status === 'streaming' ? 'streaming' : 'aborted', startedAt, lastHeartbeatAt: startedAt,
      });
    }

    const reply = await admittedReply(await post(surface, conversationId, userMessageTurnRequest(message)));

    await vi.waitFor(async () => {
      expect((await replies(conversationId)).find((row) => row.id === reply)).toMatchObject({ status: 'complete' });
    }, { timeout: 20_000 });
    expect(model.calls).toBe(1);
  });

  it('should name a finished reply that is only an image', async () => {
    const { conversationId, message } = await storedMessage(surface);
    const replyId = createId();
    const startedAt = new Date(Date.now() - 599_000);
    const content = await extractStructuredContentFromParts(
      [{ type: 'file', mediaType: 'image/png', url: 'https://images.example/reply.png' }], '',
    );
    await db.insert(messages).values({ id: replyId, conversationId, role: 'assistant', content, status: 'complete', createdAt: startedAt });
    await db.insert(aiStreamSessions).values({
      messageId: replyId, channelId: surface === 'page' ? pageId : `user:${userId}:global`, conversationId, userId,
      answeredMessageId: message.id, status: 'complete', startedAt, lastHeartbeatAt: startedAt,
    });

    expect(await admittedReply(await post(surface, conversationId, userMessageTurnRequest(message)))).toBe(replyId);
    expect(model.calls).toBe(0);
  });

  it('should be answered when the provider failed the first try', async () => {
    const conversationId = createId();
    const turn = userMessageTurnRequest(userMessage());
    model.fails = true;
    const failed = await admittedReply(await post(surface, conversationId, turn));
    // The turn stores its own failure, and stores it as `complete`.
    expect((await finished(conversationId)).map((row) => row.id)).toEqual([failed]);
    await vi.waitFor(async () => expect(await openHolds()).toEqual([]), { timeout: 10_000 });
    model.fails = false;
    model.calls = 0;

    const reply = await admittedReply(await post(surface, conversationId, turn));

    expect(reply).not.toBe(failed);
    await vi.waitFor(async () => {
      expect((await replies(conversationId)).find((row) => row.id === reply)).toMatchObject({
        status: 'complete', content: expect.stringContaining('Only once.'),
      });
    }, { timeout: 20_000 });
    expect(model.calls).toBe(1);
  });

  it('should not take the reply to another message for its own', async () => {
    // Two tabs: the second message is saved while the first turn is still being set up, so the
    // first reply is stored after both.
    const { conversationId, message: one } = await storedMessage(surface);
    const two = userMessage();
    await db.insert(messages).values({
      id: two.id, conversationId, userId, role: 'user', content: 'Hello?', createdAt: new Date(Date.now() - 300_000),
    });
    const replyToOne = await admittedReply(await post(surface, conversationId, userMessageTurnRequest(one)));
    await finished(conversationId);

    const replyToTwo = await admittedReply(await post(surface, conversationId, userMessageTurnRequest(two)));
    await finished(conversationId, 2);

    expect(replyToTwo).not.toBe(replyToOne);
    expect(await admittedReply(await post(surface, conversationId, userMessageTurnRequest(one)))).toBe(replyToOne);
    expect(await admittedReply(await post(surface, conversationId, userMessageTurnRequest(two)))).toBe(replyToTwo);
    expect(model.calls).toBe(2);
  });

  it('should answer a repeated /help directly, never with a stream to follow', async () => {
    const conversationId = createId();
    const turn = userMessageTurnRequest({
      id: createId(), role: 'user', parts: [{ type: 'text', text: '/[help](builtin:help:command)' }],
    });
    for (let sent = 1; sent <= 2; sent += 1) {
      const response = await post(surface, conversationId, turn);
      expect((await readAdmissionEnvelope(response)).kind).toBe('inline');
      expect(await response.text()).toContain('text-delta');
    }
    expect(model.calls).toBe(0);
  });

  it('should still be answered afresh by Retry', async () => {
    const conversationId = createId();
    const message = userMessage();
    const first = await admittedReply(await post(surface, conversationId, userMessageTurnRequest(message)));
    await finished(conversationId);

    const second = await admittedReply(await post(surface, conversationId, regenerateTurnRequest(message.id)));

    expect(second).not.toBe(first);
    expect((await finished(conversationId)).map((row) => row.id)).toEqual([second]);
    expect(model.calls).toBe(2);
    // The reply Retry wrote is now the message's reply.
    expect(await admittedReply(await post(surface, conversationId, userMessageTurnRequest(message)))).toBe(second);
    expect(model.calls).toBe(2);
  });
});

describe('the channel an answer names for a chat on the own Imago page', () => {
  let imagoPageId: string;

  beforeAll(async () => {
    // An earlier test's send may have made the Home already.
    await provisionHomeDriveIfNeeded(userId);
    imagoPageId = (await provisionImagoAgents(userId)).agents.imago;
  });

  const newChat = async () => {
    const id = createId();
    await db.insert(conversations).values({ id, userId, type: 'page', contextId: imagoPageId, isActive: true, updatedAt: new Date() });
    return id;
  };

  it.each<[Surface, string, () => string]>([
    ['global', 'the global channel', () => globalChannelId(userId)],
    ['page', 'the page', () => imagoPageId],
  ])('sent by the %s URL: a new reply, a repeat of it and two at once all name %s', async (surface, _named, expected) => {
    const send = async (id: string, turn: ChatTurnRequest) => admission(await post(surface, id, turn, true, imagoPageId));

    const conversationId = await newChat();
    const turn = userMessageTurnRequest(userMessage());
    const first = await send(conversationId, turn);
    await finished(conversationId);
    const repeated = await send(conversationId, turn);
    expect(repeated.messageId).toBe(first.messageId);
    expect([first.channelId, repeated.channelId]).toEqual([expected(), expected()]);

    let release = () => {};
    model.held = new Promise<void>((resolve) => { release = resolve; });
    const together = await newChat();
    const both = userMessageTurnRequest(userMessage());
    const [one, two] = await Promise.all([send(together, both), send(together, both)]);
    release();
    expect(two.messageId).toBe(one.messageId);
    expect([one.channelId, two.channelId]).toEqual([expected(), expected()]);
    await finished(together);

    // Only the answer differs: the reply itself runs on the page's channel by either URL.
    const rows = await db
      .select({ channelId: aiStreamSessions.channelId })
      .from(aiStreamSessions)
      .where(inArray(aiStreamSessions.messageId, [first.messageId, one.messageId]));
    expect(rows).toEqual([{ channelId: imagoPageId }, { channelId: imagoPageId }]);
  });

  it('does not take the channel from the body', async () => {
    const conversationId = await newChat();
    const turn = { ...userMessageTurnRequest(userMessage()), answerChannelId: 'claimed' };
    expect((await admission(await post('page', conversationId, turn, true, imagoPageId))).channelId).toBe(imagoPageId);
    await finished(conversationId);
  });
});
