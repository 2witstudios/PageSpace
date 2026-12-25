// @vitest-environment node
/**
 * Which chats a call may start with the earlier messages of, by what their tool calls name.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { organizations } from '@pagespace/db/schema/organizations';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { messageRepository } from '@/lib/repositories/message-repository';
import { ensureTestDb } from '@/test/ensure-test-db';
import { resolveRealtimeModel } from '../session';
import { voiceMayReplay } from '../voice-runtime-deps';

const orgId = createId();
const allow = (model: string) => db.update(organizations).set({ policies: { modelAllowlist: [model] } }).where(eq(organizations.id, orgId));
let person: string, lead: string, sharedPageId: string, ownPageId: string;

beforeAll(async () => {
  await ensureTestDb();
  [person, lead] = [(await factories.createUser()).id, (await factories.createUser()).id];
  await db.insert(organizations).values({ id: orgId, name: 'Northwind', slug: `nw-${orgId}`, ownerId: lead, policies: {} });
  // The person is in neither the organization nor its drive.
  sharedPageId = (await factories.createPage((await factories.createDrive(lead, { orgId })).id, { type: 'DOCUMENT' })).id;
  ownPageId = (await factories.createPage((await factories.createDrive(person)).id, { type: 'DOCUMENT' })).id;
});
afterAll(async () => {
  await db.delete(conversations).where(eq(conversations.userId, person));
  await deleteDrives(inArray(drives.ownerId, [person, lead]));
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(inArray(users.id, [person, lead]));
});

async function chatThatRead(type: 'global' | 'page', pageId: string): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({ id, userId: person, type, contextId: type === 'page' ? ownPageId : null });
  await db.insert(messages).values([
    { id: createId(), conversationId: id, userId: person, role: 'user', content: 'Read it.', createdAt: new Date(1_000) },
    {
      id: createId(), conversationId: id, userId: null, role: 'assistant', content: 'It says hello.', createdAt: new Date(2_000),
      toolCalls: JSON.stringify([{ toolCallId: 'c', toolName: 'read_page', input: { pageId }, state: 'output-available' }]),
      toolResults: JSON.stringify([{ toolCallId: 'c', toolName: 'read_page', output: { content: 'hello' }, state: 'output-available' }]),
    },
  ] as (typeof messages.$inferInsert)[]);
  return id;
}

it.each(['global', 'page'] as const)('a %s chat that read a page follows the rules of that page\'s organization', async (type) => {
  const [shared, own] = [await chatThatRead(type, sharedPageId), await chatThatRead(type, ownPageId)];
  await allow('another/model');
  expect([await voiceMayReplay(shared), await voiceMayReplay(own)]).toEqual([false, true]);
  await allow(resolveRealtimeModel(process.env));
  expect(await voiceMayReplay(shared)).toBe(true);
});

it('is not replayed when its messages cannot be read', async () => {
  const id = await chatThatRead('page', ownPageId);
  const read = vi.spyOn(messageRepository, 'getMessagesByConversationId').mockRejectedValueOnce(new Error('down'));
  expect(await voiceMayReplay(id)).toBe(false);
  read.mockRestore();
});
