// @vitest-environment node
/**
 * Edit, delete, rename, share and undo on one agent used by several people, against a real Postgres
 * and the real permission rules. Only the credential lookup and the outgoing HTTP call are stubbed,
 * so each test also sees which rooms the chat events were sent to.
 */
import { createId } from '@paralleldrive/cuid2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(),
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn(), audit: vi.fn() }));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({
  findWorkspaceOfConversation: vi.fn(async () => null),
  expelConversationFromSession: vi.fn(),
  expelAfterDelete: vi.fn(),
}));

import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { mcpTokenDrives, pagePermissions } from '@pagespace/db/schema/members';
import { factories } from '@pagespace/db/test/factories';
import { userSessionsRoom } from '@pagespace/lib/realtime/rooms';
import { authenticateRequestWithOptions, type AuthResult } from '@/lib/auth';
import { ensureTestDb } from '@/test/ensure-test-db';
import * as messageRoute from '../messages/[messageId]/route';
import * as undoRoute from '../messages/[messageId]/undo/route';
import * as agentMessageRoute from '../../page-agents/[agentId]/conversations/[conversationId]/messages/[messageId]/route';
import * as conversationRoute from '../../page-agents/[agentId]/conversations/[conversationId]/route';

type Person = { id: string };
const seeded: string[] = [];
let owner: Person;
let editor: Person;
let viewer: Person;
let outsider: Person;
let driveId: string;
let agentId: string;

const sent: { channelId: string; event: string; payload?: unknown }[] = [];

beforeAll(async () => {
  await ensureTestDb();
  vi.stubEnv('INTERNAL_REALTIME_URL', 'http://realtime.test');
  vi.stubEnv('REALTIME_BROADCAST_SECRET', 'test-realtime-broadcast-secret-32-chars-minimum-length');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    if (String(url).endsWith('/api/broadcast')) sent.push(JSON.parse(init.body));
    return new Response('{}');
  }));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

beforeEach(async () => {
  sent.length = 0;
  [owner, editor, viewer, outsider] = await Promise.all([1, 2, 3, 4].map(() => factories.createUser()));
  seeded.push(owner.id, editor.id, viewer.id, outsider.id);
  const driveOwner = await factories.createUser();
  seeded.push(driveOwner.id);
  driveId = (await factories.createDrive(driveOwner.id)).id;
  for (const person of [owner, editor, viewer]) {
    await factories.createDriveMember(driveId, person.id, { role: 'MEMBER', acceptedAt: new Date() });
  }
  agentId = (await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT' })).id;
  for (const person of [owner, editor]) {
    await factories.createPagePermission(agentId, person.id, { canView: true, canEdit: true });
  }
  await factories.createPagePermission(agentId, viewer.id, { canView: true, canEdit: false });
});

const thread = async (isShared: boolean) => {
  const conversationId = createId();
  const messageId = createId();
  await db.insert(conversations).values({
    id: conversationId, userId: owner.id, type: 'page', contextId: agentId, title: 'First title', isShared, updatedAt: new Date(),
  });
  await db.insert(messages).values({
    id: messageId, conversationId, userId: owner.id, role: 'user', content: 'original', status: 'complete', isActive: true,
  });
  return { conversationId, messageId };
};
type Thread = Awaited<ReturnType<typeof thread>>;

const session = (person: Person): AuthResult =>
  ({ userId: person.id, tokenType: 'session', sessionId: 's', role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const scopedKey = async (person: Person, allowedDriveId: string): Promise<AuthResult> => {
  const [token] = await db.insert(mcpTokens)
    .values({ userId: person.id, tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true })
    .returning();
  await db.insert(mcpTokenDrives).values({ tokenId: token.id, driveId: allowedDriveId });
  return { userId: person.id, tokenType: 'mcp', tokenId: token.id, allowedDriveIds: [allowedDriveId], role: 'user', tokenVersion: 0, adminRoleVersion: 0 } as AuthResult;
};

const request = (method: string, body?: unknown) =>
  new Request('http://app.test/', { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const params = <T>(value: T) => ({ params: Promise.resolve(value) });

const ACTIONS: Record<string, (t: Thread) => Promise<Response>> = {
  'edit a message': (t) => messageRoute.PATCH(request('PATCH', { content: 'changed' }), params(t)),
  'delete a message': (t) => messageRoute.DELETE(request('DELETE'), params(t)),
  'edit a message through the agent': (t) => agentMessageRoute.PATCH(request('PATCH', { content: 'changed' }), params({ agentId, ...t })),
  'delete a message through the agent': (t) => agentMessageRoute.DELETE(request('DELETE'), params({ agentId, ...t })),
  'rename the conversation': (t) => conversationRoute.PATCH(request('PATCH', { title: 'Second title' }), params({ agentId, ...t })),
  'delete the conversation': (t) => conversationRoute.DELETE(request('DELETE'), params({ agentId, ...t })),
  'preview an undo': (t) => undoRoute.GET(request('GET'), params(t)),
  'undo': (t) => undoRoute.POST(request('POST', { mode: 'messages_only' }), params(t)),
};
const WRITES = Object.entries(ACTIONS).filter(([name]) => name !== 'preview an undo');

const as = (auth: AuthResult) => vi.mocked(authenticateRequestWithOptions).mockResolvedValue(auth);
const answer = async (response: Response) => [response.status, await response.json()];
const stateOf = async (t: Thread) => {
  const [row] = await db
    .select({ content: messages.content, messageActive: messages.isActive, title: conversations.title, active: conversations.isActive, isShared: conversations.isShared, rev: conversations.rev })
    .from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(eq(messages.id, t.messageId));
  return row;
};
const unknownThread = (): Thread => ({ conversationId: createId(), messageId: createId() });

/** What was sent about this thread. Sends run after the response, so an earlier test's may still arrive. */
const about = (t: Thread) => sent.filter((e) => JSON.stringify(e).includes(t.conversationId));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const sentAbout = async (t: Thread) => {
  await settle();
  return about(t);
};

/** Every room the thread's chat events went to, once the after-commit sends have settled. */
const chatRooms = async (t: Thread) => {
  await vi.waitFor(() => expect(about(t).some((e) => e.event.startsWith('chat:'))).toBe(true));
  await settle();
  return [...new Set(about(t).filter((e) => e.event.startsWith('chat:')).map((e) => e.channelId))];
};

describe.each(Object.entries(ACTIONS))('%s', (_name, act) => {
  it('works for the owner of an unshared conversation', async () => {
    as(session(owner));
    expect((await act(await thread(false))).status).toBe(200);
  });

  it('works for the owner through a key scoped to the drive', async () => {
    as(await scopedKey(owner, driveId));
    expect((await act(await thread(false))).status).toBe(200);
  });

  it('works for an editor of the page when the conversation is shared', async () => {
    as(session(editor));
    expect((await act(await thread(true))).status).toBe(200);
  });

  it('answers an editor about an unshared conversation exactly as about a missing one, and changes nothing', async () => {
    as(session(editor));
    const t = await thread(false);
    const before = await stateOf(t);

    const refused = await answer(await act(t));

    expect(refused[0]).toBe(404);
    expect(refused).toEqual(await answer(await act(unknownThread())));
    expect(await stateOf(t)).toEqual(before);
    expect(await sentAbout(t)).toEqual([]);
  });

  it('refuses a shared conversation to someone who can only view the page', async () => {
    as(session(viewer));
    const t = await thread(true);
    const before = await stateOf(t);

    expect((await act(t)).status).toBe(403);
    expect(await stateOf(t)).toEqual(before);
  });

  it.each(['shared', 'unshared'])('refuses a %s conversation to someone without page access, as a missing one', async (kind) => {
    as(session(outsider));
    const t = await thread(kind === 'shared');
    const before = await stateOf(t);

    const refused = await answer(await act(t));

    expect([403, 404]).toContain(refused[0]);
    expect(refused).toEqual(await answer(await act(unknownThread())));
    expect(await stateOf(t)).toEqual(before);
  });

  it("refuses a shared conversation to an editor's key scoped to another drive", async () => {
    const elsewhere = await factories.createDrive(editor.id);
    as(await scopedKey(editor, elsewhere.id));
    const t = await thread(true);
    const before = await stateOf(t);

    expect([403, 404]).toContain((await act(t)).status);
    expect(await stateOf(t)).toEqual(before);
  });
});

describe.each(WRITES)('chat events after: %s', (_name, act) => {
  it('go to the owner’s own room when the conversation is not shared', async () => {
    as(session(owner));
    const t = await thread(false);
    await act(t);

    expect(await chatRooms(t)).toEqual([userSessionsRoom(owner.id)]);
    expect(about(t).map((e) => e.channelId)).not.toContain(agentId);
  });

  it('go to the page room when it is shared', async () => {
    as(session(owner));
    const t = await thread(true);
    await act(t);

    expect(await chatRooms(t)).toEqual([agentId]);
  });
});

describe('an owner who can view the page but not edit it', () => {
  const change = (t: Thread, body: object) => conversationRoute.PATCH(request('PATCH', body), params({ agentId, ...t }));
  const viewOnly = async () => {
    await db.update(pagePermissions).set({ canEdit: false }).where(and(eq(pagePermissions.pageId, agentId), eq(pagePermissions.userId, owner.id)));
    as(session(owner));
  };

  it.each([[false], [true]])('renames their own conversation (shared: %s), and the event goes to its readers', async (isShared) => {
    await viewOnly();
    const t = await thread(isShared);
    expect((await change(t, { title: 'Second title' })).status).toBe(200);
    expect((await stateOf(t)).title).toBe('Second title');
    expect(await chatRooms(t)).toEqual([isShared ? agentId : userSessionsRoom(owner.id)]);
  });

  it('does not change sharing, and changes nothing when asked for both', async () => {
    await viewOnly();
    const t = await thread(false);
    const before = await stateOf(t);
    for (const body of [{ isShared: true }, { isShared: true, title: 'Second title' }]) {
      expect((await change(t, body)).status).toBe(403);
    }
    expect(await stateOf(t)).toEqual(before);
  });

  it('no longer renames it once they cannot view the page', async () => {
    const t = await thread(false);
    await db.delete(pagePermissions).where(and(eq(pagePermissions.pageId, agentId), eq(pagePermissions.userId, owner.id)));
    await db.update(pages).set({ isPrivate: true }).where(eq(pages.id, agentId));
    as(session(owner));
    expect((await change(t, { title: 'Second title' })).status).toBe(403);
    expect((await stateOf(t)).title).toBe('First title');
  });
});

describe('sharing', () => {
  const share = (t: Thread, body: { isShared: boolean; title?: string }) =>
    conversationRoute.PATCH(request('PATCH', body), params({ agentId, ...t }));

  it('is the owner’s to change; an editor is told so only when the conversation is shared with them', async () => {
    as(session(editor));
    const shared = await thread(true);
    const unshared = await thread(false);

    expect((await share(shared, { isShared: false })).status).toBe(403);
    expect(await answer(await share(unshared, { isShared: true }))).toEqual(await answer(await share(unknownThread(), { isShared: true })));
    expect((await stateOf(shared)).isShared).toBe(true);
    expect((await stateOf(unshared)).isShared).toBe(false);
  });

  it('tells the page room when sharing starts and when it ends, and keeps a title given while ending it to the owner', async () => {
    as(session(owner));
    const t = await thread(false);
    await share(t, { isShared: true });
    expect(await chatRooms(t)).toEqual([agentId]);

    sent.length = 0;
    await share(t, { isShared: false, title: 'Third title' });
    await vi.waitFor(() => expect(about(t).some((e) => e.event === 'chat:conversation_deleted')).toBe(true));

    const roomsOf = (event: string) => about(t).filter((e) => e.event === event).map((e) => e.channelId);
    expect(roomsOf('chat:conversation_deleted')).toEqual([agentId]);
    expect(roomsOf('chat:conversation_renamed')).toEqual([userSessionsRoom(owner.id)]);
  });
});

describe.each(Object.entries(ACTIONS).filter(([name]) => /^(edit|delete) a message/.test(name)))('%s that is still being written', (_name, act) => {
  it('is refused until it is finished, and changes nothing', async () => {
    as(session(owner));
    const t = await thread(false);
    await db.update(messages).set({ role: 'assistant', userId: null, status: 'streaming' }).where(eq(messages.id, t.messageId));
    const before = await stateOf(t);

    const [status, body] = await answer(await act(t));
    expect(status).toBe(409);
    expect(body.error).toMatch(/still generating/);
    expect(await stateOf(t)).toEqual(before);
    expect(await sentAbout(t)).toEqual([]);

    await db.update(messages).set({ status: 'complete' }).where(eq(messages.id, t.messageId));
    expect((await act(t)).status).toBe(200);
  });

  it('is still answered as a missing one to someone who may not open the conversation', async () => {
    as(session(editor));
    const t = await thread(false);
    await db.update(messages).set({ status: 'streaming' }).where(eq(messages.id, t.messageId));
    expect(await answer(await act(t))).toEqual(await answer(await act(unknownThread())));
  });
});
