// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect } from 'vitest';
import { applyLoad } from '@/imago/retained/stores/conversationMessages/applyLoad';
import type { ConversationMessagesById } from '@/imago/retained/stores/conversationMessages/seedEmpty';
import type { UIMessage } from 'ai';

const msg = (id: string): UIMessage => ({ id, role: 'user', parts: [] });

describe('applyLoad', () => {
  it('given the current generation, should replace messages with the loaded set', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [msg('old')], optimisticSends: [], loadGeneration: 1, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, { conversationId: 'c1', generation: 1, messages: [msg('m1'), msg('m2')] });
    expect(result.c1.messages).toEqual([msg('m1'), msg('m2')]);
  });

  it('given a stale generation (a newer load has since started), should no-op and return the same reference', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [msg('old')], optimisticSends: [], loadGeneration: 2, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, { conversationId: 'c1', generation: 1, messages: [msg('m1')] });
    expect(result).toBe(initial);
  });

  it('given a conversation never started via startLoad, should no-op', () => {
    const result = applyLoad({}, { conversationId: 'c1', generation: 1, messages: [msg('m1')] });
    expect(result).toEqual({});
  });

  it('given an optimistic send whose id now appears in the loaded set, should reconcile it out of optimisticSends', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [], optimisticSends: [msg('opt1'), msg('opt2')], loadGeneration: 1, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, {
      conversationId: 'c1',
      generation: 1,
      messages: [msg('opt1')],
    });
    expect(result.c1.optimisticSends).toEqual([msg('opt2')]);
  });

  it('given no optimistic sends match the loaded set, should leave optimisticSends untouched', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [], optimisticSends: [msg('opt1')], loadGeneration: 1, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, { conversationId: 'c1', generation: 1, messages: [msg('m1')] });
    expect(result.c1.optimisticSends).toEqual([msg('opt1')]);
  });

  it('given a fresh load, should preserve the loadGeneration value', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [], optimisticSends: [], loadGeneration: 5, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, { conversationId: 'c1', generation: 5, messages: [msg('m1')] });
    expect(result.c1.loadGeneration).toBe(5);
  });

  it('given other conversations tracked, should not touch them', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [], optimisticSends: [], loadGeneration: 1, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
      other: { messages: [msg('x')], optimisticSends: [], loadGeneration: 9, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, { conversationId: 'c1', generation: 1, messages: [] });
    expect(result.other).toBe(initial.other);
  });

  // Epic leaf 6.6: the initial load's pagination envelope must be captured, not dropped —
  // it seeds hasMoreOlder/olderCursor for the "load older" (scroll-to-top) path.
  it('given a pagination envelope, should capture hasMoreOlder and olderCursor', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [], optimisticSends: [], loadGeneration: 1, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, {
      conversationId: 'c1',
      generation: 1,
      messages: [msg('m1')],
      pagination: { hasMore: true, nextCursor: 'm1' },
    });
    expect(result.c1.hasMoreOlder).toBe(true);
    expect(result.c1.olderCursor).toBe('m1');
  });

  it('given NO pagination envelope and no prior cursor, should default to hasMoreOlder=false and olderCursor=null', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [], optimisticSends: [], loadGeneration: 1, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: null, hasMoreOlder: false, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, { conversationId: 'c1', generation: 1, messages: [msg('m1')] });
    expect(result.c1.hasMoreOlder).toBe(false);
    expect(result.c1.olderCursor).toBeNull();
  });

  // PR 6 review (Codex): a caller without an envelope (applyServerSnapshot after stream
  // completion, AiChatView's preloaded fast path) must not clobber a cursor a PRIOR
  // envelope-carrying load already established — otherwise "load older" silently breaks
  // after the very next background refresh.
  it('given NO pagination envelope but an existing cursor from a prior load, should preserve it rather than resetting to false/null', () => {
    const initial: ConversationMessagesById = {
      c1: { messages: [], optimisticSends: [], loadGeneration: 1, pendingMutationsSinceLoad: [], loadStatus: 'loaded', olderCursor: 'existing-cursor', hasMoreOlder: true, isLoadingOlder: false, rev: null },
    };
    const result = applyLoad(initial, { conversationId: 'c1', generation: 1, messages: [msg('m1')] });
    expect(result.c1.hasMoreOlder).toBe(true);
    expect(result.c1.olderCursor).toBe('existing-cursor');
  });
});
