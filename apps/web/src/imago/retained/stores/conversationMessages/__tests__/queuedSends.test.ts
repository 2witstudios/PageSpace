// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { UIMessage } from 'ai';
import {
  applyEnqueueQueuedSend,
  applyRemoveQueuedSend,
  applyShiftQueuedSend,
  applyClearQueuedSends,
  applySetQueuedSends,
  applyRequeueQueuedSend,
  MAX_QUEUED_SENDS,
  MAX_HELD_QUEUED_SENDS,
  type QueuedSendsByConversationId,
} from '@/stores/conversationMessages/applyQueuedSends';
import {
  persistQueuedSends,
  readPersistedQueuedSends,
} from '@/stores/conversationMessages/queuedSendsPersistence';
import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';
import { useAuthStore } from '@/stores/useAuthStore';
import { withQueuedBy } from '@/lib/ai/shared/queued-by';

const msg = (id: string, text = id): UIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
});

const resetStore = () => {
  useConversationMessagesStore.setState({ queuedSendsByConversationId: {} });
};

describe('applyQueuedSends (pure functions)', () => {
  it('enqueues into a conversation never seen before', () => {
    const result = applyEnqueueQueuedSend({}, { conversationId: 'c1', message: msg('q1') });
    expect(result.c1).toEqual([msg('q1')]);
  });

  it('preserves FIFO order across enqueues', () => {
    let state: QueuedSendsByConversationId = {};
    state = applyEnqueueQueuedSend(state, { conversationId: 'c1', message: msg('q1') });
    state = applyEnqueueQueuedSend(state, { conversationId: 'c1', message: msg('q2') });
    state = applyEnqueueQueuedSend(state, { conversationId: 'c1', message: msg('q3') });
    expect(state.c1.map((m) => m.id)).toEqual(['q1', 'q2', 'q3']);
  });

  it('does not touch other conversations', () => {
    const initial = applyEnqueueQueuedSend({}, { conversationId: 'c1', message: msg('q1') });
    const result = applyEnqueueQueuedSend(initial, { conversationId: 'c2', message: msg('q2') });
    expect(result.c1).toBe(initial.c1);
  });

  it('no-ops when the id is already queued (idempotent re-enqueue)', () => {
    const initial = applyEnqueueQueuedSend({}, { conversationId: 'c1', message: msg('q1') });
    const result = applyEnqueueQueuedSend(initial, { conversationId: 'c1', message: msg('q1') });
    expect(result).toBe(initial);
  });

  it(`no-ops at the cap (${MAX_QUEUED_SENDS} entries) — queue full`, () => {
    let state: QueuedSendsByConversationId = {};
    for (let i = 0; i < MAX_QUEUED_SENDS; i++) {
      state = applyEnqueueQueuedSend(state, { conversationId: 'c1', message: msg(`q${i}`) });
    }
    const before = state;
    const result = applyEnqueueQueuedSend(state, { conversationId: 'c1', message: msg('overflow') });
    expect(result).toBe(before);
    expect(result.c1).toHaveLength(MAX_QUEUED_SENDS);
  });

  it('removes one entry by id, preserving the order of the rest', () => {
    let state: QueuedSendsByConversationId = {};
    for (const id of ['q1', 'q2', 'q3']) {
      state = applyEnqueueQueuedSend(state, { conversationId: 'c1', message: msg(id) });
    }
    const result = applyRemoveQueuedSend(state, { conversationId: 'c1', messageId: 'q2' });
    expect(result.c1.map((m) => m.id)).toEqual(['q1', 'q3']);
  });

  it('remove no-ops when the conversation has no queue', () => {
    const result = applyRemoveQueuedSend({}, { conversationId: 'c1', messageId: 'q1' });
    expect(result).toEqual({});
  });

  it('remove no-ops when the id is not queued', () => {
    const initial = applyEnqueueQueuedSend({}, { conversationId: 'c1', message: msg('q1') });
    const result = applyRemoveQueuedSend(initial, { conversationId: 'c1', messageId: 'absent' });
    expect(result).toBe(initial);
  });

  it('shift drops the oldest entry', () => {
    let state: QueuedSendsByConversationId = {};
    for (const id of ['q1', 'q2']) {
      state = applyEnqueueQueuedSend(state, { conversationId: 'c1', message: msg(id) });
    }
    const result = applyShiftQueuedSend(state, 'c1');
    expect(result.c1.map((m) => m.id)).toEqual(['q2']);
  });

  it('shift no-ops on an empty or missing queue', () => {
    const emptyQueue = applyClearQueuedSends({}, 'c1');
    expect(applyShiftQueuedSend(emptyQueue, 'c1')).toBe(emptyQueue);
    expect(applyShiftQueuedSend({}, 'c1')).toEqual({});
  });

  it('clear empties the conversation queue', () => {
    const initial = applyEnqueueQueuedSend({}, { conversationId: 'c1', message: msg('q1') });
    const result = applyClearQueuedSends(initial, 'c1');
    expect(result.c1).toEqual([]);
  });

  it('set replaces wholesale, truncating past what the queue can hold', () => {
    const restored = Array.from({ length: MAX_QUEUED_SENDS + 3 }, (_, i) => msg(`r${i}`));
    const result = applySetQueuedSends({}, { conversationId: 'c1', messages: restored });
    expect(result.c1).toHaveLength(MAX_HELD_QUEUED_SENDS);
    expect(result.c1[MAX_HELD_QUEUED_SENDS - 1].id).toBe(`r${MAX_HELD_QUEUED_SENDS - 1}`);
  });

  it('requeue puts a rejected entry back at the head, past the enqueue cap, without duplicating it', () => {
    let state: QueuedSendsByConversationId = {};
    for (let i = 0; i < MAX_QUEUED_SENDS; i++) {
      state = applyEnqueueQueuedSend(state, { conversationId: 'c1', message: msg(`q${i}`) });
    }
    const requeued = applyRequeueQueuedSend(state, { conversationId: 'c1', message: msg('rejected') });
    expect(requeued.c1).toHaveLength(MAX_HELD_QUEUED_SENDS);
    expect(requeued.c1[0].id).toBe('rejected');
    expect(requeued.c1[1].id).toBe('q0');
    expect(applyRequeueQueuedSend(requeued, { conversationId: 'c1', message: msg('rejected') })).toBe(requeued);
  });

  it('requeue into a conversation with no queue entry yet starts one holding just that message', () => {
    // A reload or conversation switch can clear the in-memory entry while the
    // dispatch is in flight; the rejection must still land.
    expect(applyRequeueQueuedSend({}, { conversationId: 'c1', message: msg('rejected') })).toEqual({ c1: [msg('rejected')] });
  });
});

describe('queuedSendsPersistence', () => {
  const own = (id: string, text = id) => withQueuedBy(msg(id, text), 'u1');

  beforeEach(() => {
    window.localStorage.clear();
    useAuthStore.setState({ user: { id: 'u1', name: 'Ada', email: null } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('round-trips entries preserving ids and order', () => {
    const queue = [own('q1', 'first'), own('q2', 'second')];
    persistQueuedSends('c1', queue);
    expect(readPersistedQueuedSends('c1', 'u1')).toEqual(queue);
  });

  it('an empty list removes the key instead of storing []', () => {
    persistQueuedSends('c1', [own('q1')]);
    expect(window.localStorage.getItem('pagespace:queued-sends:c1')).not.toBeNull();
    persistQueuedSends('c1', []);
    expect(window.localStorage.getItem('pagespace:queued-sends:c1')).toBeNull();
    expect(readPersistedQueuedSends('c1', 'u1')).toEqual([]);
  });

  it('leaves what another account stored alone, whatever is written here', () => {
    const theirs = withQueuedBy(msg('theirs'), 'u2');
    window.localStorage.setItem('pagespace:queued-sends:c1', JSON.stringify([theirs, own('sent')]));
    persistQueuedSends('c1', [own('q1')]);
    persistQueuedSends('c1', []);
    expect(readPersistedQueuedSends('c1', 'u2')).toEqual([theirs]);
    expect(readPersistedQueuedSends('c1', 'u1')).toEqual([]);
  });

  it('returns [] for a missing key', () => {
    expect(readPersistedQueuedSends('never-stored', 'u1')).toEqual([]);
  });

  it('returns [] for corrupt JSON instead of throwing', () => {
    window.localStorage.setItem('pagespace:queued-sends:c1', '{not json');
    expect(readPersistedQueuedSends('c1', 'u1')).toEqual([]);
  });

  it('returns [] for a non-array payload', () => {
    window.localStorage.setItem('pagespace:queued-sends:c1', '{"id":"q1"}');
    expect(readPersistedQueuedSends('c1', 'u1')).toEqual([]);
  });

  it('drops entries that are not queued user messages, keeping valid ones', () => {
    window.localStorage.setItem(
      'pagespace:queued-sends:c1',
      JSON.stringify(['junk', { role: 'user' }, { id: 'q1', role: 'assistant', parts: [] }, own('q2')]),
    );
    expect(readPersistedQueuedSends('c1', 'u1')).toEqual([own('q2')]);
  });

  it('leaves out what someone else queued, and what names nobody', () => {
    persistQueuedSends('c1', [msg('unnamed'), withQueuedBy(msg('theirs'), 'u2'), own('mine')]);
    expect(readPersistedQueuedSends('c1', 'u1').map((m) => m.id)).toEqual(['mine']);
  });

  it('truncates an over-cap payload to MAX_HELD_QUEUED_SENDS (the cap plus one requeued entry)', () => {
    const overcap = Array.from({ length: MAX_QUEUED_SENDS + 5 }, (_, i) => own(`q${i}`));
    persistQueuedSends('c1', overcap);
    expect(readPersistedQueuedSends('c1', 'u1')).toHaveLength(MAX_HELD_QUEUED_SENDS);
  });

  it('persists are capped on write too', () => {
    const overcap = Array.from({ length: MAX_QUEUED_SENDS + 5 }, (_, i) => own(`q${i}`));
    persistQueuedSends('c1', overcap);
    const raw = JSON.parse(window.localStorage.getItem('pagespace:queued-sends:c1') ?? '[]');
    expect(raw).toHaveLength(MAX_HELD_QUEUED_SENDS);
  });

  it('persist no-ops during SSR, where window is undefined', () => {
    vi.stubGlobal('window', undefined);
    expect(() => persistQueuedSends('c1', [own('q1')])).not.toThrow();
    vi.unstubAllGlobals();
    expect(window.localStorage.getItem('pagespace:queued-sends:c1')).toBeNull();
  });

  it('read returns [] during SSR, where window is undefined', () => {
    window.localStorage.setItem('pagespace:queued-sends:c1', JSON.stringify([own('q1')]));
    vi.stubGlobal('window', undefined);
    expect(readPersistedQueuedSends('c1', 'u1')).toEqual([]);
  });

  it('survives a storage write failure (private mode / quota)', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    });
    expect(() => persistQueuedSends('c1', [own('q1')])).not.toThrow();
    expect(readPersistedQueuedSends('c1', 'u1')).toEqual([]);
  });
});

describe('useConversationMessagesStore queue actions', () => {
  beforeEach(resetStore);

  it('enqueueQueuedSend returns true and appends in FIFO order', () => {
    const store = useConversationMessagesStore.getState();
    expect(store.enqueueQueuedSend('c1', msg('q1'))).toBe(true);
    expect(store.enqueueQueuedSend('c1', msg('q2'))).toBe(true);
    expect(useConversationMessagesStore.getState().queuedSendsByConversationId.c1.map((m) => m.id))
      .toEqual(['q1', 'q2']);
  });

  it(`enqueueQueuedSend returns false at ${MAX_QUEUED_SENDS} entries and does not append`, () => {
    for (let i = 0; i < MAX_QUEUED_SENDS; i++) {
      expect(useConversationMessagesStore.getState().enqueueQueuedSend('c1', msg(`q${i}`))).toBe(true);
    }
    expect(useConversationMessagesStore.getState().enqueueQueuedSend('c1', msg('overflow'))).toBe(false);
    expect(useConversationMessagesStore.getState().queuedSendsByConversationId.c1).toHaveLength(MAX_QUEUED_SENDS);
  });

  it('shiftQueuedSend returns the oldest entry and removes it; null when empty', () => {
    const store = useConversationMessagesStore.getState();
    store.enqueueQueuedSend('c1', msg('q1'));
    store.enqueueQueuedSend('c1', msg('q2'));

    expect(useConversationMessagesStore.getState().shiftQueuedSend('c1')?.id).toBe('q1');
    expect(useConversationMessagesStore.getState().shiftQueuedSend('c1')?.id).toBe('q2');
    expect(useConversationMessagesStore.getState().shiftQueuedSend('c1')).toBeNull();
    expect(useConversationMessagesStore.getState().queuedSendsByConversationId.c1).toEqual([]);
  });

  it('shiftQueuedSend returns null for a conversation with no queue', () => {
    expect(useConversationMessagesStore.getState().shiftQueuedSend('never-seen')).toBeNull();
  });

  it('removeQueuedSend drops the named entry only', () => {
    const store = useConversationMessagesStore.getState();
    store.enqueueQueuedSend('c1', msg('q1'));
    store.enqueueQueuedSend('c1', msg('q2'));
    store.enqueueQueuedSend('c1', msg('q3'));
    store.removeQueuedSend('c1', 'q2');
    expect(useConversationMessagesStore.getState().queuedSendsByConversationId.c1.map((m) => m.id))
      .toEqual(['q1', 'q3']);
  });

  it('clearQueuedSends empties the queue', () => {
    const store = useConversationMessagesStore.getState();
    store.enqueueQueuedSend('c1', msg('q1'));
    store.clearQueuedSends('c1');
    expect(useConversationMessagesStore.getState().queuedSendsByConversationId.c1).toEqual([]);
  });

  it('setQueuedSends restores entries with their original ids', () => {
    useConversationMessagesStore.getState().setQueuedSends('c1', [msg('kept-1'), msg('kept-2')]);
    expect(useConversationMessagesStore.getState().queuedSendsByConversationId.c1.map((m) => m.id))
      .toEqual(['kept-1', 'kept-2']);
  });

  it('requeueQueuedSend after a shift puts the message back first', () => {
    const { enqueueQueuedSend, shiftQueuedSend, requeueQueuedSend } = useConversationMessagesStore.getState();
    enqueueQueuedSend('c1', msg('q1'));
    enqueueQueuedSend('c1', msg('q2'));
    const head = shiftQueuedSend('c1');
    requeueQueuedSend('c1', head!);
    expect(useConversationMessagesStore.getState().queuedSendsByConversationId.c1.map((m) => m.id)).toEqual(['q1', 'q2']);
  });
});
