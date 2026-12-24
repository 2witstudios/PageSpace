// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { UIMessage } from 'ai';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn(), clearCSRFToken: vi.fn(), refreshAuthSession: vi.fn(), clearSessionCache: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

import { completeStreamSession, resetStreamSessionRegistry } from '@/lib/ai/streams/streamSessionRegistry';
import { queuedByOf } from '@/lib/ai/shared/queued-by';
import { useChatSession } from '@/lib/ai/shared/hooks/useChatSession';
import { useChatSession as useRetainedChatSession } from '@/imago/retained/lib/ai/shared/hooks/useChatSession';
import { useQueuedSends } from '@/lib/ai/shared/hooks/useQueuedSends';
import { useQueuedSends as useRetainedQueuedSends } from '@/imago/retained/lib/ai/shared/hooks/useQueuedSends';
import { useConversationMessagesStore } from '@/stores/useConversationMessagesStore';
import { useConversationMessagesStore as useRetainedStore } from '@/imago/retained/stores/useConversationMessagesStore';
import { persistQueuedSends } from '@/stores/conversationMessages/queuedSendsPersistence';
import { useAuthStore } from '@/stores/useAuthStore';

const KEY = 'pagespace:queued-sends:shared';
const signIn = (id: string) => act(() => useAuthStore.getState().setUser({ id, name: id, email: null }));
const endSession = () => act(() => useAuthStore.getState().endSession());
const endTurn = () => act(() => completeStreamSession({ messageId: 'turn', conversationId: 'shared', channelId: 'page' }));
const otherTabStored = (id: string) => act(() => {
  localStorage.setItem('ps-last-user-id', id);
  window.dispatchEvent(new StorageEvent('storage', { key: 'ps-last-user-id', newValue: id }));
});
const textOf = (message: UIMessage) => message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');

beforeEach(() => {
  localStorage.clear();
  for (const store of [useConversationMessagesStore, useRetainedStore]) store.setState({ queuedSendsByConversationId: {} });
  signIn('ada');
});
afterEach(() => { resetStreamSessionRegistry(); vi.restoreAllMocks(); });

describe.each([
  ['classic', useQueuedSends, useConversationMessagesStore, useChatSession],
  ['Imago', useRetainedQueuedSends, useRetainedStore, useRetainedChatSession],
])('%s: who a queued message is sent as', (_name, queue, store, chatSession) => {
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

  it('should stay with its writer when the server refuses it, and go to nobody else', async () => {
    api.fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify({ error: 'queued_by_another_account' }), { status: 409 }));
    const mount = () => renderHook(() => {
      const session = chatSession({ api: '/api/ai/chat', channelId: 'page', conversationId: 'shared', triggeredBy: { userId: 'ada', displayName: 'Ada' }, getBaseMessages: () => [] });
      return queue({ conversationId: 'shared', status: session.status, dispatch: (message) => session.sendMessage(message, 'shared') });
    });
    const { result, unmount } = mount();
    act(() => { result.current.enqueue('from Ada'); });
    endTurn();
    await waitFor(() => expect(api.fetchWithAuth).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.queuedSends.map(textOf)).toEqual(['from Ada']));
    expect(JSON.parse(api.fetchWithAuth.mock.calls[0][1].body).messages[0].metadata).toEqual({ queuedBy: 'ada' });
    expect(localStorage.getItem(KEY)).toContain('from Ada');
    // Refused once: nothing sends it again by itself.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(api.fetchWithAuth).toHaveBeenCalledTimes(1);
    unmount();

    api.fetchWithAuth.mockClear();
    signIn('ben');
    expect(mount().result.current.queuedSends).toEqual([]);
    expect(api.fetchWithAuth.mock.calls.filter(([url]) => url === '/api/ai/chat')).toEqual([]);
  });

  it('should wait for its writer when they come back in another browser tab, and then go by itself', () => {
    const { dispatch } = adaQueues();
    localStorage.setItem('ps-last-user-id', 'ben');
    otherTabStored('ben');
    endTurn();
    expect(dispatch).not.toHaveBeenCalled();
    otherTabStored('ada');
    expect(dispatch.mock.calls.map(([message]) => textOf(message))).toEqual(['from Ada']);
  });

  it('should not be put back when its send fails after someone else signed in here', async () => {
    let fail: (reason: Error) => void = () => {};
    const { result } = open(vi.fn(() => new Promise((_resolve, reject) => { fail = reject; })));
    act(() => { result.current.enqueue('from Ada'); });
    endTurn();
    signIn('ben');
    await act(async () => { fail(new Error('refused')); });
    expect(store.getState().queuedSendsByConversationId.shared ?? []).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('should be put back when its send fails after the session ended', async () => {
    let fail: (reason: Error) => void = () => {};
    const { result } = open(vi.fn(() => new Promise((_resolve, reject) => { fail = reject; })));
    act(() => { result.current.enqueue('from Ada'); });
    endTurn();
    endSession();
    await act(async () => { fail(new Error('expired')); });
    expect(localStorage.getItem(KEY)).toContain('from Ada');
  });

  it('should keep what the new person queued in another tab when this one notices them', () => {
    const { dispatch } = adaQueues();
    const theirs = { id: 'b1', role: 'user', parts: [{ type: 'text', text: 'from Ben' }], metadata: { queuedBy: 'ben' } };
    localStorage.setItem(KEY, JSON.stringify([...JSON.parse(localStorage.getItem(KEY)!), theirs]));
    localStorage.setItem('ps-last-user-id', 'ben');
    // This page still shows Ada, and what it stores leaves Ben's alone.
    act(() => store.getState().clearQueuedSends('shared'));
    act(() => persistQueuedSends('shared', []));
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual([theirs]);
    signIn('ben');
    expect(dispatch.mock.calls.map(([message]) => textOf(message))).toEqual(['from Ben']);
  });

  it('should not be lost when the same person comes back and storage holds only what another tab queued', () => {
    const { result } = adaQueues();
    act(() => { result.current.enqueue('second'); });
    endSession();
    localStorage.setItem(KEY, JSON.stringify([]));
    signIn('ada');
    expect(result.current.queuedSends.map(textOf)).toEqual(['second']);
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
