/**
 * What a page response carries, against a real Postgres: the page and its children, and never its
 * chat history, which loads through the conversation routes a page at a time.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { pageService } from '../page-service';

vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false })),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  writePageContent: vi.fn(async (content: string, format: string) => ({ ref: `${format}:test-${content.length}`, size: content.length })),
}));

const TEXT = 'a line of chat history';

let firstId: string;
let secondId: string;
let agentId: string;

const chat = async (userId: string) => {
  const [conversation] = await db
    .insert(conversations)
    .values({ userId, type: 'page', contextId: agentId, updatedAt: new Date() })
    .returning();
  await db.insert(messages).values(
    (['user', 'assistant'] as const).map((role) => ({ conversationId: conversation.id, userId, role, content: TEXT })),
  );
};

describe('a page response', () => {
  beforeAll(async () => {
    try {
      firstId = (await factories.createUser()).id;
      secondId = (await factories.createUser()).id;
      const drive = await factories.createDrive(firstId);
      agentId = (await factories.createPage(drive.id, { type: 'AI_CHAT' })).id;
      await factories.createPage(drive.id, { type: 'DOCUMENT', parentId: agentId });
    } catch (error) {
      requireDb('page-response-size.integration.test.ts', error);
      throw error;
    }
    await chat(firstId);
    await chat(secondId);
  });

  afterAll(async () => {
    await db.delete(users).where(inArray(users.id, [firstId, secondId]));
  });

  it.each([
    ['first', () => firstId],
    ['second', () => secondId],
  ])('carries the children and no chat history when the %s user opens it', async (_which, readerId) => {
    const result = await pageService.getPage(agentId, credentialActor(readerId(), null), { authorizeView: async () => true });
    if (!result.success) throw new Error(result.error);

    expect(result.page.children).toHaveLength(1);
    expect(result.page.messages).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(TEXT);
  });

  it('carries the children and no chat history when it is saved', async () => {
    const result = await pageService.updatePage(agentId, credentialActor(firstId, null), { title: 'Renamed' });
    if (!result.success) throw new Error(result.error);

    expect(result.page.title).toBe('Renamed');
    expect(result.page.children).toHaveLength(1);
    expect(result.page.messages).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(TEXT);
  });
});
