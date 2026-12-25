// @vitest-environment node
/**
 * The assistant routes on a chat that is on a page: deleting it, and editing or deleting a message in it, do what the
 * page routes do. A chat on no page keeps its own rules. Requires DATABASE_URL → a migrated Postgres.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const { edited, deleted, sweep, summary } = vi.hoisted(() => ({
  edited: vi.fn(), deleted: vi.fn(), sweep: { fails: false }, summary: { fails: false },
}));

vi.mock('@/lib/websocket/socket-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/websocket/socket-utils')>()),
  broadcastAiMessageEdited: edited,
  broadcastAiMessageDeleted: deleted,
}));
vi.mock('@/lib/repositories/unified-message-leg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/repositories/unified-message-leg')>();
  return {
    ...actual,
    deactivateUnifiedMessagesForConversation: async (...args: Parameters<typeof actual.deactivateUnifiedMessagesForConversation>) => {
      const outcome = await actual.deactivateUnifiedMessagesForConversation(...args);
      if (sweep.fails) throw new Error('sweep failed');
      return outcome;
    },
  };
});
vi.mock('@/lib/ai/core/compaction/compaction-repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/core/compaction/compaction-repository')>();
  return {
    ...actual,
    invalidate: async (...args: Parameters<typeof actual.invalidate>) => {
      if (summary.fails) throw new Error('clean-up failed');
      return actual.invalidate(...args);
    },
  };
});

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { pagePermissions } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { ensureTestDb } from '@/test/ensure-test-db';
import { DELETE as deleteChat } from '../route';
import { DELETE as deleteMessage, PATCH as editMessage } from '../messages/[messageId]/route';

type Kind = 'global' | 'page';

let userId: string;
let homeId: string;
let imagoPageId: string;
let headers: Record<string, string>;

async function sessionHeaders(of: string): Promise<Record<string, string>> {
  const token = await sessionService.createSession({ userId: of, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  return { cookie: `session=${token}`, origin: 'http://localhost:3000', 'x-csrf-token': generateCSRFToken(claims!.sessionId), 'content-type': 'application/json' };
}

async function chat(kind: Kind, onPage = imagoPageId) {
  const id = createId();
  const messageIds = [createId(), createId()];
  await db.insert(conversations).values({ id, userId, type: kind, contextId: kind === 'page' ? onPage : null });
  await db.insert(messages).values(messageIds.map((messageId, i) => ({
    id: messageId, conversationId: id, userId, role: i === 0 ? 'user' : 'assistant', content: `text ${i}`, createdAt: new Date(Date.now() - 60_000 + i),
  })));
  return { id, messageId: messageIds[0] };
}

const request = (method: string, body?: unknown, as = headers) =>
  new Request('http://localhost:3000/x', { method, headers: as, ...(body ? { body: JSON.stringify(body) } : {}) });
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });
const isActive = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0].isActive;
const activeMessages = async (id: string) =>
  (await db.select().from(messages).where(eq(messages.conversationId, id))).filter((row) => row.isActive).length;

const personalChannel = () => `user:${userId}:global`;
/** Where each legacy event went: the channel it names, and the room it was sent to. */
const sentTo = (broadcast: typeof edited) => broadcast.mock.calls.map(([payload, room]) => [payload.pageId, room]);

beforeAll(ensureTestDb);

beforeEach(async () => {
  edited.mockReset().mockResolvedValue(undefined);
  deleted.mockReset().mockResolvedValue(undefined);
  sweep.fails = false;
  summary.fails = false;
  userId = (await factories.createUser()).id;
  homeId = (await factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
  const { agents } = await provisionImagoAgents(userId);
  imagoPageId = agents.imago;
  headers = await sessionHeaders(userId);
});

afterEach(async () => {
  await db.delete(activityLogs).where(eq(activityLogs.userId, userId));
  await db.delete(conversations).where(eq(conversations.userId, userId));
  await deleteDrives(eq(drives.ownerId, userId));
  await db.delete(users).where(eq(users.id, userId));
});

describe('deleting a chat', () => {
  it.each([['page', 0], ['global', 2]] as const)('closes a %s chat and leaves %i active messages', async (kind, left) => {
    const { id } = await chat(kind);
    const kept = await chat(kind);
    expect((await deleteChat(request('DELETE'), params({ id }))).status).toBe(200);
    expect(await isActive(id)).toBe(false);
    expect(await activeMessages(id)).toBe(left);
    expect([await isActive(kept.id), await activeMessages(kept.id)]).toEqual([true, 2]);
  });

  it('leaves the chat and its messages as they were when closing the messages fails', async () => {
    const { id } = await chat('page');
    sweep.fails = true;
    expect((await deleteChat(request('DELETE'), params({ id }))).status).toBe(500);
    expect([await isActive(id), await activeMessages(id)]).toEqual([true, 2]);
  });

  it.each(['page', 'global'] as const)('answers that a %s chat is deleted when only clearing its summary fails', async (kind) => {
    const { id } = await chat(kind);
    summary.fails = true;
    expect((await deleteChat(request('DELETE'), params({ id }))).status).toBe(200);
    expect(await isActive(id)).toBe(false);
  });

  it("does not touch another person's chat", async () => {
    const { id } = await chat('page');
    const other = await factories.createUser();
    try {
      expect((await deleteChat(request('DELETE', undefined, await sessionHeaders(other.id)), params({ id }))).status).toBe(404);
      expect([await isActive(id), await activeMessages(id)]).toEqual([true, 2]);
    } finally {
      await db.delete(users).where(eq(users.id, other.id));
    }
  });
});

describe('editing and deleting a message', () => {
  const act = {
    edit: { run: editMessage, method: 'PATCH', body: { content: 'new text' }, events: edited, operation: 'message_update' },
    delete: { run: deleteMessage, method: 'DELETE', body: undefined, events: deleted, operation: 'message_delete' },
  } as const;

  it.each([['edit', 'page'], ['delete', 'page'], ['edit', 'global'], ['delete', 'global']] as const)('%s in a %s chat', async (action, kind) => {
    const { run, method, body, events, operation } = act[action];
    const { id, messageId } = await chat(kind);

    expect((await run(request(method, body), params({ id, messageId }))).status).toBe(200);

    const [stored] = await db.select().from(messages).where(eq(messages.id, messageId));
    expect(stored).toMatchObject(action === 'edit' ? { content: 'new text', isActive: true } : { isActive: false });

    // The page event goes to the owner's own sessions, as from the page route; the other to a tab on the old channel.
    const personal = [personalChannel(), personalChannel()];
    await vi.waitFor(() => expect(sentTo(events)).toEqual(
      kind === 'page' ? [[imagoPageId, expect.stringContaining(userId)], personal] : [personal],
    ));

    const place = kind === 'page'
      ? { pageId: imagoPageId, driveId: homeId, metadata: { conversationType: 'ai_chat' } }
      : { pageId: null, driveId: null, metadata: { conversationType: 'global' } };
    await vi.waitFor(async () => {
      const rows = await db.select().from(activityLogs).where(eq(activityLogs.resourceId, messageId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ ...place, operation, aiConversationId: id });
    });
  });

  it.each(['edit', 'delete'] as const)("%s in a chat on a shared page is filed there only while its owner can view the page", async (action) => {
    const { run, method, body, operation } = act[action];
    const other = await factories.createUser();
    try {
      const drive = await factories.createDrive(other.id);
      const page = await factories.createPage(drive.id, { type: 'AI_CHAT' });
      const { id: grantId } = await factories.createPagePermission(page.id, userId, { canView: true });
      const { id } = await chat('page', page.id);
      const [first, second] = await db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(messages.createdAt);

      const filed = async (messageId: string) => {
        expect((await run(request(method, body), params({ id, messageId }))).status).toBe(200);
        return vi.waitFor(async () => {
          const rows = await db.select().from(activityLogs).where(eq(activityLogs.resourceId, messageId));
          expect(rows).toHaveLength(1);
          return rows[0];
        });
      };

      expect(await filed(first.id)).toMatchObject({ operation, pageId: page.id, driveId: drive.id });
      await db.delete(pagePermissions).where(eq(pagePermissions.id, grantId));
      expect(await filed(second.id)).toMatchObject({
        operation, pageId: null, driveId: null, aiConversationId: id, metadata: { conversationType: 'ai_chat' },
      });
    } finally {
      await db.delete(activityLogs).where(eq(activityLogs.userId, userId));
      await deleteDrives(eq(drives.ownerId, other.id));
      await db.delete(users).where(eq(users.id, other.id));
    }
  });
});
