// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn(), clearCSRFToken: vi.fn(), refreshAuthSession: vi.fn(), clearSessionCache: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

import { useDocument } from '@/hooks/useDocument';
import { useDraft } from '@/hooks/useDraft';
import { useDraft as useRetainedDraft } from '@/imago/retained/hooks/useDraft';
import { buildDraftKey } from '@/lib/draft/draft';
import { conversationState } from '@/lib/ai/core/conversation-state';
import { getUiState } from '@/imago/ui/store/store';
import { dispatch as change, transactions } from '@/imago/ui/store/transactions';
import '@/imago/ui/frame/tabs/use-open-tabs';
import { useAuthStore } from '@/stores/useAuthStore';
import { useDirtyStore } from '@/stores/useDirtyStore';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import { LAST_USER_KEY } from '@/lib/auth/clear-user-stores';

const sent = () => api.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PUT' || init?.method === 'DELETE');
const signIn = (id: string) => useAuthStore.getState().setUser({ id, name: id, email: null });

beforeEach(() => {
  localStorage.clear();
  api.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ content: null }) });
  signIn('ada');
});
afterEach(() => vi.clearAllMocks());

describe('what one person had not sent yet', () => {
  it.each([['classic', useDraft], ['Imago', useRetainedDraft]])("should not show in %s when someone else opens the same channel", (_name, draft) => {
    const key = buildDraftKey('channel', 'shared-channel');
    const first = renderHook(() => draft(key));
    first.result.current.setDraft('from Ada');
    first.unmount();
    useAuthStore.getState().endSession();
    signIn('ben');
    expect(renderHook(() => draft(key)).result.current.draft).toBe('');
  });

  it('should all still be there for the same person after an expired session', async () => {
    localStorage.setItem('draft:ada:compose:channel:c1', 'from Ada');
    conversationState.setActiveAgentId('a1');
    change(transactions.setChatDraft, 'from Ada');
    useAuthStore.getState().endSession();
    signIn('ada');
    expect(localStorage.getItem('draft:ada:compose:channel:c1')).toBe('from Ada');
    expect(conversationState.getActiveAgentId()).toBe('a1');
    expect(getUiState().resources.chatDraft).toBe('from Ada');
  });

  it.each([['classic', useDraft], ['Imago', useRetainedDraft]])('should leave an open %s field, and not be saved for the next person', async (_name, draft) => {
    vi.useFakeTimers();
    const { result } = renderHook(() => draft('compose:channel:open'));
    act(() => result.current.setDraft('from Ada'));
    api.fetchWithAuth.mockClear();
    act(() => signIn('ben'));
    expect(result.current.draft).toBe('');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    vi.useRealTimers();
    expect(sent()).toEqual([]);
  });

  it('should stay in the field alone once another tab has signed someone else in', async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useDraft('compose:channel:open'));
    act(() => result.current.setDraft('from Ada'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(sent()).toEqual([]);

    act(() => result.current.setDraft('more from Ada'));
    act(() => result.current.setDraft(''));
    act(() => result.current.setDraft('and more'));
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    vi.useRealTimers();
    expect(sent()).toEqual([]);
    expect(localStorage.getItem('draft:ada:compose:channel:open')).toBe('from Ada');
    expect(localStorage.getItem('draft:ben:compose:channel:open')).toBeNull();
  });

  it("should not take the new person's along when the older tab's session ends, and theirs is still saved", async () => {
    vi.useFakeTimers();
    api.fetchWithAuth.mockClear();
    localStorage.setItem('draft:ben:compose:channel:c1', 'from Ben');
    localStorage.setItem(LAST_USER_KEY, 'ben');
    useAuthStore.getState().endSession();
    expect(localStorage.getItem(LAST_USER_KEY)).toBe('ben');
    expect(localStorage.getItem('draft:ben:compose:channel:c1')).toBe('from Ben');
    signIn('ben');
    const { result } = renderHook(() => useDraft('compose:channel:c1'));
    act(() => result.current.setDraft('more from Ben'));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    vi.useRealTimers();
    expect(sent().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ key: 'compose:channel:c1', content: 'more from Ben' }]);
  });

  it('should be kept for the person the session names, when they typed before it did', async () => {
    vi.useFakeTimers();
    useAuthStore.setState({ user: null });
    api.fetchWithAuth.mockClear();
    const { result } = renderHook(() => useDraft('compose:channel:early'));
    act(() => result.current.setDraft('typed early'));
    act(() => signIn('ada'));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    vi.useRealTimers();
    expect(result.current.draft).toBe('typed early');
    expect(localStorage.getItem('draft:ada:compose:channel:early')).toBe('typed early');
    expect(sent().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ key: 'compose:channel:early', content: 'typed early' }]);
  });

  it("should go from a tab that notices late without taking the new person's along", () => {
    // Another tab: Ben signed in there, wrote something and chose an agent.
    localStorage.setItem(LAST_USER_KEY, 'ben');
    localStorage.setItem('draft:ada:compose:channel:c1', 'from Ada');
    localStorage.setItem('draft:ben:compose:channel:c1', 'from Ben');
    conversationState.setActiveAgentId('bens-agent');
    conversationState.setActiveConversationId('bens-chat');
    signIn('ben');
    expect(localStorage.getItem('draft:ada:compose:channel:c1')).toBeNull();
    expect(localStorage.getItem('draft:ben:compose:channel:c1')).toBe('from Ben');
    expect(conversationState.getActiveAgentId()).toBe('bens-agent');
    expect(conversationState.getActiveConversationId()).toBe('bens-chat');
  });

  it('should not leave an edited document waiting to be saved', () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const documents = useDocumentManagerStore.getState();
    documents.upsertDocument('p1', 'stored', 'html', 1);
    documents.updateDocument('p1', { content: 'from Ada', isDirty: true, saveTimeout: setTimeout(() => save(), 1000) });
    useDirtyStore.getState().setDirty('p1', true);
    signIn('ben');
    vi.advanceTimersByTime(5000);
    vi.useRealTimers();
    expect(save).not.toHaveBeenCalled();
    expect(useDocumentManagerStore.getState().documents.size).toBe(0);
    expect(useDirtyStore.getState().hasDirtyDocuments()).toBe(false);
  });

  it('should not send a classic document save once someone else is signed in, by another tab or behind a save still out', async () => {
    const patches = () => api.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init?.body)).content);
    useDocumentManagerStore.getState().upsertDocument('p2', 'stored', 'html', 1);
    const { result } = renderHook(() => useDocument('p2'));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    act(() => result.current.updateContent('zero'));
    await act(async () => void (await result.current.forceSave()));
    expect(patches()).toEqual([]);
    expect(useDocumentManagerStore.getState().documents.get('p2')).toMatchObject({ content: 'zero', isDirty: true });

    localStorage.setItem(LAST_USER_KEY, 'ada');
    let release: (answer: unknown) => void = () => {};
    api.fetchWithAuth.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const saves: Promise<unknown>[] = [];
    for (const text of ['one', 'two']) {
      act(() => result.current.updateContent(text));
      act(() => void saves.push(result.current.forceSave()));
    }
    act(() => signIn('ben'));
    release({ ok: true, json: async () => ({ contentRevision: 2 }) });
    await act(async () => void (await Promise.allSettled(saves)));
    expect(patches()).toEqual(['one']);
  });

  it.each(['the session ended', 'no session was named yet'])('should not send a classic document save when %s and another tab signed someone else in', async (state) => {
    const patches = () => api.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PATCH');
    useDocumentManagerStore.getState().upsertDocument('p3', 'stored', 'html', 1);
    const { result } = renderHook(() => useDocument('p3'));
    act(() => result.current.updateContent('from Ada'));
    act(() => useAuthStore.getState().endSession());
    if (state === 'no session was named yet') act(() => useAuthStore.setState({ user: { id: 'ada', name: 'Ada', email: null } }));
    localStorage.setItem(LAST_USER_KEY, 'ben');
    await act(async () => void (await result.current.forceSave()));
    expect(patches()).toEqual([]);
    expect(useDocumentManagerStore.getState().documents.get('p3')).toMatchObject({ content: 'from Ada', isDirty: true });
  });

  it('should not leave the chosen agent and conversation in the cookies for the next person', () => {
    conversationState.setActiveAgentId('a1');
    conversationState.setActiveConversationId('c1');
    signIn('ben');
    expect(conversationState.getActiveAgentId()).toBeNull();
    expect(conversationState.getActiveConversationId()).toBeNull();
  });

  it("should not stay in Imago's chat or its unsaved documents", () => {
    change(transactions.setChatDraft, 'from Ada');
    change(transactions.openConversation, 'c1');
    change(transactions.keepDocumentDraft, { pageId: 'p1', draft: { patch: {}, contentRevision: 1 } });
    signIn('ben');
    expect(getUiState().resources).toMatchObject({ chatDraft: '', chatConversationId: null, documentDrafts: {} });
  });
});
