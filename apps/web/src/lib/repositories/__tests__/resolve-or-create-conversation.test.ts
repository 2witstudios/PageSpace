import { describe, it, expect, vi } from 'vitest';

// We test resolveOrCreateConversation in isolation from the route.
// All DB interactions are mocked — no real DB connection.
vi.mock('@pagespace/db/db', () => ({ db: {} }));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((col, val) => ({ col, val, op: 'eq' })),
  and: vi.fn((...args) => ({ args, op: 'and' })),
}));
vi.mock('@pagespace/db/schema/conversations', () => ({
  conversations: {
    id: 'id',
    userId: 'userId',
    isActive: 'isActive',
    type: 'type',
  },
}));

const { emitConversationLifecycle } = vi.hoisted(() => ({ emitConversationLifecycle: vi.fn() }));
vi.mock('../conversation-rev', () => ({ emitConversationLifecycle }));

import { ConversationOwnershipError, ConversationHistoryDeletedError } from '../conversation-id';
import { resolveOrCreateConversation } from '../resolve-or-create-conversation';

// The real query chain is `.select().from().where().for('update').limit()` —
// row-locked so a caller wrapping this in an explicit transaction can
// serialize against a concurrent History-delete (see resolve-or-create-
// conversation.ts's own doc on the `.for('update')` calls).
const selectChain = (result: object[]) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      for: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(result),
      }),
    }),
  }),
});

const makeDb = (selectResult: object[], insertResult: object[] = []) => ({
  select: vi.fn().mockReturnValue(selectChain(selectResult)),
  insert: vi.fn().mockReturnValue({
    values: vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue(insertResult),
      }),
    }),
  }),
});

const CONV = { id: 'conv1', userId: 'user1', isActive: true, type: 'global' };

describe('resolveOrCreateConversation', () => {
  it('given existing conversation owned by the user, returns it without inserting and isNew=false', async () => {
    const db = makeDb([CONV]);
    const result = await resolveOrCreateConversation('user1', 'conv1', db as never);
    expect(result).toEqual({ conversation: CONV, isNew: false });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('Given an explicitly selected draft source, should insert it atomically with the global conversation', async () => {
    const db = makeDb([], [{ ...CONV, chosenWalletId: 'wallet-own' }]);
    await resolveOrCreateConversation('user1', 'conv1', db as never, { initialChosenWalletId: 'wallet-own' });
    expect(db.insert().values).toHaveBeenCalledWith(expect.objectContaining({ chosenWalletId: 'wallet-own' }));
  });

  it('given no existing conversation, creates one with the correct fields and isNew=true', async () => {
    const created = { id: 'conv1', userId: 'user1', type: 'global', isActive: true };
    const db = makeDb([], [created]);
    const result = await resolveOrCreateConversation('user1', 'conv1', db as never);
    expect(result).toEqual({ conversation: created, isNew: true });
    expect(db.insert).toHaveBeenCalled();
  });

  it('given a new row and no afterCommit, announces conversation:created at once', async () => {
    emitConversationLifecycle.mockClear();
    const created = { id: 'conv1', userId: 'user1', type: 'global', isActive: true, rev: 0 };
    await resolveOrCreateConversation('user1', 'conv1', makeDb([], [created]) as never);
    expect(emitConversationLifecycle.mock.calls).toEqual([['created', created]]);
  });

  it('given afterCommit, hands the announcement to the caller instead of making it inside its transaction', async () => {
    emitConversationLifecycle.mockClear();
    const created = { id: 'conv1', userId: 'user1', type: 'global', isActive: true, rev: 0 };
    const held: Array<() => void> = [];
    await resolveOrCreateConversation('user1', 'conv1', makeDb([], [created]) as never, {
      afterCommit: (announce) => held.push(announce),
    });
    expect({ before: emitConversationLifecycle.mock.calls.length, held: held.length }).toEqual({ before: 0, held: 1 });
    held[0]();
    expect(emitConversationLifecycle.mock.calls).toEqual([['created', created]]);
  });

  it('given an existing row, announces nothing and hands nothing over', async () => {
    emitConversationLifecycle.mockClear();
    const held: Array<() => void> = [];
    await resolveOrCreateConversation('user1', 'conv1', makeDb([CONV]) as never, {
      afterCommit: (announce) => held.push(announce),
    });
    expect({ emitted: emitConversationLifecycle.mock.calls.length, held: held.length }).toEqual({ emitted: 0, held: 0 });
  });

  it('given existing conversation owned by a different user, throws ConversationOwnershipError', async () => {
    const otherUserConv = { ...CONV, userId: 'user2' };
    const db = {
      select: vi.fn().mockReturnValue(selectChain([otherUserConv])),
      insert: vi.fn(),
    };
    await expect(
      resolveOrCreateConversation('user1', 'conv1', db as never)
    ).rejects.toThrow(ConversationOwnershipError);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('given idempotent call (conversation already exists), does not insert a second row', async () => {
    const db = makeDb([CONV]);
    const first = await resolveOrCreateConversation('user1', 'conv1', db as never);
    const second = await resolveOrCreateConversation('user1', 'conv1', db as never);
    expect(first.isNew).toBe(false);
    expect(second.isNew).toBe(false);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('given an invalid conversationId (not CUID2 format), throws ConversationOwnershipError without hitting DB', async () => {
    const db = makeDb([]);
    await expect(
      resolveOrCreateConversation('user1', 'INVALID_ID!!', db as never)
    ).rejects.toThrow(ConversationOwnershipError);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('given an existing conversation with a non-global type, throws ConversationOwnershipError', async () => {
    const pageConv = { ...CONV, type: 'page' };
    const db = makeDb([pageConv]);
    await expect(
      resolveOrCreateConversation('user1', 'conv1', db as never)
    ).rejects.toThrow(ConversationOwnershipError);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('given a concurrent insert race (ON CONFLICT returns no row), falls back to select and returns winner with isNew=true', async () => {
    // insert returns [] (another writer won the race), then fallback select finds the winner
    const winner = { ...CONV };
    const db = {
      select: vi.fn()
        // First call: no existing row (triggers insert path)
        .mockReturnValueOnce(selectChain([]))
        // Second call: fallback select finds the winner
        .mockReturnValueOnce(selectChain([winner])),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]), // empty — conflict
          }),
        }),
      }),
    };
    const result = await resolveOrCreateConversation('user1', 'conv1', db as never);
    expect(result).toEqual({ conversation: winner, isNew: true });
    expect(db.insert).toHaveBeenCalledTimes(1);
  });

  // The initial SELECT filters isActive: true, so a history-deleted row reads as "no
  // existing row" and falls into this same insert-then-conflict path — the INSERT
  // collides with the inactive row's id, onConflictDoNothing swallows it, and the
  // fallback "who won the race" select has no isActive filter of its own. Without this
  // guard it would silently hand back the STALE INACTIVE row mislabeled isNew: true,
  // letting a caller resume sending into a conversation excluded from every session
  // listing (review finding — chatgpt-codex-connector on PR #2296, the same class of
  // bug fixed on the page-agent send route via an explicit isActive check).
  it('given the conflict winner is a history-deleted (isActive: false) row, throws ConversationHistoryDeletedError', async () => {
    const deletedWinner = { ...CONV, isActive: false };
    const db = {
      select: vi.fn()
        .mockReturnValueOnce(selectChain([]))
        .mockReturnValueOnce(selectChain([deletedWinner])),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    };
    await expect(
      resolveOrCreateConversation('user1', 'conv1', db as never)
    ).rejects.toThrow(ConversationHistoryDeletedError);
  });

  // The `type` check existed on the `existing` branch and NOT on this one, so
  // the two branches enforced different rules. Reaching it needs an isActive
  // flip between the two statements, but a gate whose branches disagree is a
  // gate that will eventually be wrong on the reachable side too — this is the
  // mirror of the page-side defect (a global conversation "belonging" to every
  // page) that the same PR fixes in page-chat-turn.ts.
  it('given the conflict winner is a non-global (page) row, throws ConversationOwnershipError', async () => {
    const pageWinner = { ...CONV, type: 'page' };
    const db = {
      select: vi.fn()
        .mockReturnValueOnce(selectChain([]))
        .mockReturnValueOnce(selectChain([pageWinner])),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    };
    await expect(
      resolveOrCreateConversation('user1', 'conv1', db as never)
    ).rejects.toThrow(ConversationOwnershipError);
  });
});
