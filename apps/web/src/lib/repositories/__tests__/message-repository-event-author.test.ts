import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UIMessage } from 'ai';

// -------------------------------------------------------------------------
// A saved message's live event names its author, as a history read does.
//
// Imago tells the viewer's own messages from a collaborator's by `userId`. The
// `conversation:message_created` / `message_updated` event replaces the cached
// copy by id, so an event without the author made a collaborator's message
// render as the viewer's own. The real repository runs here; the DB and the
// event emitter are mocked.
// -------------------------------------------------------------------------

const { mockValues, mockReturning, mockBumpConversationRev, mockUserLimit } = vi.hoisted(() => ({
  mockValues: vi.fn(),
  mockReturning: vi.fn(),
  mockBumpConversationRev: vi.fn(),
  mockUserLimit: vi.fn(),
}));

const txLimit = () => vi.fn().mockResolvedValue([]);
const txMock = {
  select: vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      // `.for('update')` is the streaming placeholder's row lock.
      where: vi.fn().mockReturnValue({ limit: txLimit(), for: vi.fn().mockReturnValue({ limit: txLimit() }) }),
    }),
  }),
  insert: vi.fn().mockReturnValue({ values: mockValues }),
};

vi.mock('@pagespace/db/db', () => ({
  db: {
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(txMock)),
    // The author lookup (message-authors.ts): users left-joined to their profile.
    select: vi.fn(() => ({ from: vi.fn(() => ({ leftJoin: vi.fn(() => ({ where: mockUserLimit })) })) })),
  },
}));
vi.mock('@pagespace/db/schema/core', () => ({}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'users.id', name: 'users.name', image: 'users.image', accountType: 'users.account_type' },
}));
vi.mock('@pagespace/db/schema/members', () => ({
  userProfiles: { userId: 'user_profiles.user_id', displayName: 'user_profiles.display_name' },
}));
vi.mock('@pagespace/db/schema/conversations', () => ({
  messages: { id: 'messages.id', conversationId: 'messages.conversation_id', role: 'messages.role', status: 'messages.status', pageId: 'messages.page_id', isActive: 'messages.is_active', createdAt: 'messages.created_at' },
  conversations: { id: 'conversations.id', isActive: 'conversations.is_active', type: 'conversations.type', contextId: 'conversations.context_id' },
}));
// Names are stored encrypted; the event carries the plaintext, as the history read does.
vi.mock('@pagespace/lib/encryption/field-crypto', () => ({
  decryptField: vi.fn(async (v: unknown) => v),
  decryptFieldValuesOnce: vi.fn(async () => (value: string | null) => (value ? value.replace(/^enc:/, '') : null)),
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field: unknown, value: unknown) => ({ kind: 'eq', field, value })),
  inArray: vi.fn((field: unknown, values: unknown) => ({ kind: 'inArray', field, values })),
  and: vi.fn((...conds: unknown[]) => ({ kind: 'and', conds })),
  or: vi.fn((...conds: unknown[]) => ({ kind: 'or', conds })),
  ne: vi.fn((field: unknown, value: unknown) => ({ kind: 'ne', field, value })),
  lt: vi.fn((field: unknown, value: unknown) => ({ kind: 'lt', field, value })),
  desc: vi.fn((field: unknown) => ({ kind: 'desc', field })),
  sql: Object.assign(vi.fn(), { raw: vi.fn() }),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    ai: { debug: vi.fn(), trace: vi.fn(), warn: vi.fn(), error: vi.fn() },
    api: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    security: { warn: vi.fn() },
  },
}));
vi.mock('@pagespace/lib/ai/global-channel-id', () => ({ globalChannelId: vi.fn((userId: string) => `user:${userId}:global`) }));
vi.mock('@/lib/channels/notify-mentioned-users', () => ({ notifyMentionedUsers: vi.fn() }));
vi.mock('@/lib/websocket/conversation-events', () => ({
  SERVER_TRIGGERED_BROWSER_SESSION: 'server',
  conversationEvents: {
    messageCreated: vi.fn().mockResolvedValue(undefined),
    messageUpdated: vi.fn().mockResolvedValue(undefined),
    created: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('@/lib/websocket/socket-utils', () => ({
  broadcastAiMessageEdited: vi.fn().mockResolvedValue(undefined),
  broadcastAiMessageDeleted: vi.fn().mockResolvedValue(undefined),
  broadcastAiUndoApplied: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/repositories/conversation-rev', () => ({
  bumpConversationRev: mockBumpConversationRev,
  emitContextFromRow: vi.fn((row: { id: string; rev: number; userId: string }, triggeredBy: unknown) => ({
    conversationId: row.id,
    rev: row.rev,
    scope: { kind: 'page', pageId: 'page-1' },
    ownerId: row.userId,
    isShared: true,
    triggeredBy,
  })),
}));

import { messageRepository } from '../message-repository';
import { conversationEvents } from '@/lib/websocket/conversation-events';

type Authored = UIMessage & { userId?: string | null; userName?: string | null; userAccountType?: string | null };

/** The message the `message_created` event carried. */
const emitted = async (): Promise<Authored> => {
  await vi.waitFor(() => expect(vi.mocked(conversationEvents.messageCreated)).toHaveBeenCalledTimes(1));
  return vi.mocked(conversationEvents.messageCreated).mock.calls[0][1] as Authored;
};

const save = (overrides: Partial<Parameters<typeof messageRepository.savePageMessage>[0]> = {}) =>
  messageRepository.savePageMessage({
    messageId: 'msg-1',
    pageId: 'page-1',
    conversationId: 'conv-1',
    userId: 'u-ada',
    role: 'user',
    content: 'Hi all',
    ...overrides,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockValues.mockReturnValue({ onConflictDoUpdate: vi.fn().mockReturnValue({ returning: mockReturning }) });
  mockReturning.mockResolvedValue([{ id: 'msg-1', source: null }]);
  mockBumpConversationRev.mockResolvedValue(null);
  mockUserLimit.mockResolvedValue([{ id: 'u-ada', name: 'enc:Ada Lovelace', accountType: 'agent', profileName: null }]);
});

describe('savePageMessage — the event names the author', () => {
  it('a user message’s event carries its author’s id, decrypted name and account type', async () => {
    await save();
    const message = await emitted();

    expect({ userId: message.userId, userName: message.userName, userAccountType: message.userAccountType })
      .toEqual({ userId: 'u-ada', userName: 'Ada Lovelace', userAccountType: 'agent' });
  });

  it('names the author by their profile’s display name first, as the chat:user_message broadcast does', async () => {
    mockUserLimit.mockResolvedValue([{ id: 'u-ada', name: 'enc:Ada Lovelace', accountType: 'user', profileName: 'Ada L.' }]);
    await save();

    expect((await emitted()).userName).toBe('Ada L.');
  });

  it('the server names the author, not the client-supplied message', async () => {
    const forged = { id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'Hi all' }], userId: 'u-boss', userName: 'The Boss' } as UIMessage;
    await save({ uiMessage: forged });
    const message = await emitted();

    expect([message.userId, message.userName]).toEqual(['u-ada', 'Ada Lovelace']);
  });

  it('a claimed name does not survive a failed author lookup', async () => {
    mockUserLimit.mockRejectedValue(new Error('db down'));
    const forged = { id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'Hi all' }], userName: 'The Boss', userAccountType: 'human' } as UIMessage;
    await save({ uiMessage: forged });
    const message = await emitted();

    expect([message.userId, message.userName, message.userAccountType]).toEqual(['u-ada', undefined, undefined]);
  });

  it('an assistant reply’s event says it has no user author, without looking one up', async () => {
    await save({ role: 'assistant', userId: null, content: 'Hello' });
    const message = await emitted();

    expect(message.userId).toBeNull();
    expect(message.userName).toBeUndefined();
    expect(mockUserLimit).not.toHaveBeenCalled();
  });

  it('a failed author lookup still sends the event, naming the author by id', async () => {
    mockUserLimit.mockRejectedValue(new Error('db down'));
    await save();
    const message = await emitted();

    expect([message.userId, message.userName]).toEqual(['u-ada', undefined]);
  });
});

describe('event order', () => {
  /** A conversations row as `bumpConversationRev` returns it, at a given rev. */
  const bumped = (rev: number) => ({
    id: 'conv-1', rev, userId: 'u-owner', isShared: true, title: 'T', type: 'page', contextId: 'page-1',
    createdAt: new Date(), lastMessageAt: new Date(),
  });

  it('a user message’s event (rev N) goes out before the reply placeholder’s (rev N+1), however slow the author lookup', async () => {
    mockBumpConversationRev.mockResolvedValueOnce(bumped(7)).mockResolvedValueOnce(bumped(8));
    mockUserLimit.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([{ id: 'u-ada', name: 'enc:Ada', accountType: 'user', profileName: null }]), 20)));

    // The chat turn: save the prompt, then plant the reply's streaming placeholder.
    await save();
    await messageRepository.insertPageStreamingPlaceholder({ messageId: 'reply-1', pageId: 'page-1', conversationId: 'conv-1' });

    await vi.waitFor(() => expect(vi.mocked(conversationEvents.messageCreated)).toHaveBeenCalledTimes(2));
    const order = vi.mocked(conversationEvents.messageCreated).mock.calls.map(([ctx, message]) => [ctx.rev, (message as UIMessage).id]);
    expect(order).toEqual([[7, 'msg-1'], [8, 'reply-1']]);
    expect((vi.mocked(conversationEvents.messageCreated).mock.calls[0][1] as Authored).userName).toBe('Ada');
  });
});
