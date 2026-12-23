// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { UIMessage } from 'ai';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn(), clearCSRFToken: vi.fn(), refreshAuthSession: vi.fn(), clearSessionCache: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

import { completeStreamSession, resetStreamSessionRegistry } from '@/lib/ai/streams/streamSessionRegistry';
import { queuedByOf } from '@/lib/ai/shared/queued-by';
import { useQueuedSends } from '@/lib/ai/shared/hooks/useQueuedSends';
import { useQueuedSends as useRetainedQueuedSends } from '@/imago/retained/lib/ai/shared/hooks/useQueuedSends';
import { useConversationMessagesStore } from '@/stores/useConversationMessagesStore';
import { useConversationMessagesStore as useRetainedStore } from '@/imago/retained/stores/useConversationMessagesStore';
import { useAuthStore } from '@/stores/useAuthStore';

const KEY = 'pagespace:queued-sends:shared';
const signIn = (id: string) => act(() => useAuthStore.getState().setUser({ id, name: id, email: null }));
const endSession = () => act(() => useAuthStore.getState().endSession());
const endTurn = () => act(() => completeStreamSession({ messageId: 'turn', conversationId: 'shared', channelId: 'page' }));
const textOf = (message: UIMessage) => message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');

beforeEach(() => {
  localStorage.clear();
  for (const store of [useConversationMessagesStore, useRetainedStore]) store.setState({ queuedSendsByConversationId: {} });
  signIn('ada');
});
afterEach(() => { resetStreamSessionRegistry(); vi.restoreAllMocks(); });

describe.each([
  ['classic', useQueuedSends, useConversationMessagesStore],
  ['Imago', useRetainedQueuedSends, useRetainedStore],
])('%s: who a queued message is sent as', (_name, queue, store) => {
  const open = (dispatch = vi.fn()) => ({ dispatch, ...renderHook(() => queue({ conversationId: 'shared', status: 'ready', dispatch })) });
  const adaQueues = () => {
    const page = open();
    act(() => { page.result.current.enqueue('from Ada'); });
    return page;
  };

  it('should be stored with who wrote it', () => {
    const { result } = adaQueues();
    expect(queuedByOf(result.current.queuedSends[0])).toBe('ada');
    expect(localStorage.getItem(KEY)).toContain('"queuedBy":"ada"');
  });

  it('should neither be sent nor shown when someone else opens the conversation', () => {
    adaQueues().unmount();
    endSession();
    signIn('ben');
    const { dispatch, result } = open();
    endTurn();
    expect(dispatch).not.toHaveBeenCalled();
    expect(result.current.queuedSends).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('should neither be sent nor shown when the change of person was missed', () => {
    const { dispatch, result } = adaQueues();
    const kept = localStorage.getItem(KEY)!;
    const inMemory = store.getState().queuedSendsByConversationId;
    signIn('ben');
    localStorage.setItem(KEY, kept);
    act(() => store.setState({ queuedSendsByConversationId: inMemory }));
    expect(result.current.queuedSends).toEqual([]);
    endTurn();
    expect(dispatch).not.toHaveBeenCalled();
    const second = open();
    expect(second.dispatch).not.toHaveBeenCalled();
  });

  it('should wait when someone else signed in in another browser tab, while this one still shows the first person', () => {
    const { dispatch, result } = adaQueues();
    localStorage.setItem('ps-last-user-id', 'ben');
    endTurn();
    expect(dispatch).not.toHaveBeenCalled();
    act(() => { expect(result.current.enqueue('more')).toBe(false); });
    localStorage.setItem('ps-last-user-id', 'ada');
    endTurn();
    expect(dispatch.mock.calls.map(([message]) => textOf(message))).toEqual(['from Ada']);
  });

  it('should be sent once the same person is back after an expired session, on a page that stayed open too', () => {
    const stayed = adaQueues();
    endSession();
    endTurn();
    expect(stayed.dispatch).not.toHaveBeenCalled();
    signIn('ada');
    expect(stayed.dispatch.mock.calls.map(([message]) => textOf(message))).toEqual(['from Ada']);
  });

  it('should not be sent when it was stored before messages named their writer', () => {
    localStorage.setItem(KEY, JSON.stringify([{ id: 'old', role: 'user', parts: [{ type: 'text', text: 'whose?' }] }]));
    const { dispatch, result } = open();
    expect(dispatch).not.toHaveBeenCalled();
    expect(result.current.queuedSends).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});
