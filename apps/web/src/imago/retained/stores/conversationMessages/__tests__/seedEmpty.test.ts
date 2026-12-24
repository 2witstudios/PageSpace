// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect } from 'vitest';
import { seedEmpty } from '@/imago/retained/stores/conversationMessages/seedEmpty';

describe('seedEmpty', () => {
  it('given no arguments, should produce an empty cache entry at generation 0', () => {
    expect(seedEmpty()).toEqual({
      messages: [],
      optimisticSends: [],
      loadGeneration: 0,
      pendingMutationsSinceLoad: [],
      loadStatus: 'idle',
      olderCursor: null,
      hasMoreOlder: false,
      isLoadingOlder: false,
      // No rev watermark until a load establishes one — `null` means "cannot
      // prove currency", which `decideConversationApply` answers with a refetch.
      rev: null,
    });
  });

  it('given two calls, should produce referentially independent entries', () => {
    const a = seedEmpty();
    const b = seedEmpty();
    expect(a).not.toBe(b);
    expect(a.messages).not.toBe(b.messages);
  });
});
