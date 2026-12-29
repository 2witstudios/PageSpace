// @vitest-environment node
/**
 * Sending an image by naming it instead of uploading it: only one the conversation
 * already holds is accepted, and a refusal leaves nothing behind.
 *
 * Real: the session, Postgres, the chat route. The language model is replaced and
 * must not be reached by a refused send.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const createAIProvider = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
  createAIProvider,
}));

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { ensureTestDb } from '@/test/ensure-test-db';
import { userMessageTurnRequest } from '@/lib/ai/shared/chat-turn-request';
import { UNKNOWN_ATTACHMENT_ERROR } from '@/lib/upload/chat-attachment-access';
import { buildChatAttachmentKey } from '@/lib/upload/chat-attachment-storage';
import { POST } from '@/app/api/ai/chat/route';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const KEY = buildChatAttachmentKey(createId().replace(/[^0-9a-f]/g, 'a').padEnd(64, '0').slice(0, 64));

let userId: string;
let token: string;
let pageId: string;

beforeAll(async () => {
  await ensureTestDb();
  userId = (await factories.createUser()).id;
  const drive = await factories.createDrive(userId);
  pageId = (await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Agent' })).id;
  token = await sessionService.createSession({
    userId, type: 'user', scopes: ['*'], expiresInMs: 60 * 60 * 1000, authentication: null,
  });
});

beforeEach(() => {
  createAIProvider.mockReset();
  // Stops an accepted turn here: whether it got this far is the question.
  createAIProvider.mockResolvedValue({ error: 'stopped by the test', status: 418 });
});

afterAll(async () => {
  await deleteDrives(eq(drives.ownerId, userId));
  await db.delete(users).where(eq(users.id, userId));
});

const send = (conversationId: string | undefined, url: string) => POST(new Request('http://localhost/api/ai/chat', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-browser-session-id': `tab-${createId()}` },
  body: JSON.stringify({
    chatId: pageId,
    conversationId,
    selectedProvider: 'openai',
    selectedModel: 'openai/gpt-5.4-nano',
    ...userMessageTurnRequest({
      id: createId(), role: 'user', parts: [{ type: 'text', text: 'What is this?' }, { type: 'file', url, mediaType: 'image/png' }],
    }),
  }),
}));

/** A conversation of this person's holding a message that attaches the image. */
async function conversationHolding(storageKey: string): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({ id, userId, type: 'page', contextId: pageId, isActive: true, updatedAt: new Date() });
  await db.insert(messages).values({
    id: createId(), conversationId: id, userId, role: 'user',
    content: JSON.stringify({ textParts: ['hi'], fileParts: [{ storageKey, mediaType: 'image/png' }], partsOrder: [{ index: 0, type: 'file' }], originalContent: 'hi' }),
  });
  return id;
}

const messageCount = async (conversationId: string) =>
  (await db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, conversationId))).length;

describe('sending an image by naming it', () => {
  it('is refused in a new conversation, before anything is saved or a model is chosen', async () => {
    const conversationId = createId();
    const response = await send(conversationId, KEY);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: UNKNOWN_ATTACHMENT_ERROR });
    expect(await messageCount(conversationId)).toBe(0);
    expect(createAIProvider).not.toHaveBeenCalled();
  });

  it('is refused with no conversation named', async () => {
    expect((await send(undefined, KEY)).status).toBe(400);
  });

  it('is refused in one conversation when only another holds it, twice over', async () => {
    await conversationHolding(KEY);
    const conversationId = await conversationHolding(buildChatAttachmentKey('f'.repeat(64)));
    for (let attempt = 0; attempt < 2; attempt++) expect((await send(conversationId, KEY)).status).toBe(400);
    expect(await messageCount(conversationId)).toBe(1);
  });

  it('is accepted in the conversation that holds it', async () => {
    const response = await send(await conversationHolding(KEY), KEY);
    expect(response.status).not.toBe(400);
    expect(createAIProvider).toHaveBeenCalled();
  });
});
