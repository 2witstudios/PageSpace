// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn(), clearCSRFToken: vi.fn(), refreshAuthSession: vi.fn(), clearSessionCache: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

import { useDraft } from '@/hooks/useDraft';
import { useDraft as useRetainedDraft } from '@/imago/retained/hooks/useDraft';
import { buildDraftKey } from '@/lib/draft/draft';
import { conversationState } from '@/lib/ai/core/conversation-state';
import { getUiState } from '@/imago/ui/store/store';
import { dispatch as change, transactions } from '@/imago/ui/store/transactions';
import '@/imago/ui/frame/tabs/use-open-tabs';
import { useAuthStore } from '@/stores/useAuthStore';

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
    localStorage.setItem('draft:compose:channel:c1', 'from Ada');
    conversationState.setActiveAgentId('a1');
    change(transactions.setChatDraft, 'from Ada');
    useAuthStore.getState().endSession();
    signIn('ada');
    expect(localStorage.getItem('draft:compose:channel:c1')).toBe('from Ada');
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
    expect(api.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PUT')).toEqual([]);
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
