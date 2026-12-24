// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook } from '@testing-library/react';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn(), clearCSRFToken: vi.fn(), refreshAuthSession: vi.fn(), clearSessionCache: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

/** A freshly loaded page: nothing in memory, `last` still named by the auth store and as the browser's last person. */
const loadPage = async (viewerId: string, last: string, children?: ReactNode) => {
  vi.resetModules();
  localStorage.setItem('ps-last-user-id', last);
  const { useAuthStore } = await import('@/stores/useAuthStore');
  const { ReloadForNewPerson } = await import('@/imago/lib/auth/reload-for-new-person');
  const sessionEnd = await import('@/lib/auth/session-end');
  const store = await import('@/imago/ui/store/store');
  const { dispatch, transactions } = await import('@/imago/ui/store/transactions');
  await import('@/imago/ui/frame/tabs/use-open-tabs');
  useAuthStore.setState({ user: { id: last, name: last, email: null } });
  const { useDraft } = await import('@/imago/retained/hooks/useDraft');
  const queues = await Promise.all([import('@/lib/ai/shared/hooks/useQueuedSends'), import('@/imago/retained/lib/ai/shared/hooks/useQueuedSends')]);
  const reload = vi.fn();
  const wrapper = ({ children: inner }: { children: ReactNode }) => <ReloadForNewPerson viewerId={viewerId} reload={reload}>{inner}</ReloadForNewPerson>;
  const field = (key = 'ai:c1') => renderHook(() => useDraft(key), { wrapper });
  const queue = (copy: number, dispatch: () => unknown) => renderHook(() => queues[copy].useQueuedSends({ conversationId: 'c1', status: 'ready', dispatch }), { wrapper });
  const show = () => render(<ReloadForNewPerson viewerId={viewerId} reload={reload}>{children}</ReloadForNewPerson>);
  const name = (id: string) => act(async () => useAuthStore.getState().setUser({ id, name: id, email: null }));
  return { reload, show, field, queue, name, sessionEnd, resources: () => store.getUiState().resources, dispatch, transactions };
};

const saved = () => api.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  api.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ content: null }) });
});
afterEach(() => vi.clearAllMocks());

describe('a page, once the session has named its person', () => {
  it('should keep what they typed first when it was loaded for them and someone else used the browser last', async () => {
    const page = await loadPage('ben', 'ada');
    page.show();
    page.dispatch(page.transactions.setChatDraft, 'from Ben');
    page.dispatch(page.transactions.keepDocumentDraft, { pageId: 'p1', draft: { patch: {}, contentRevision: 1 } });
    await page.name('ben');
    expect(page.resources().chatDraft).toBe('from Ben');
    expect(Object.keys(page.resources().documentDrafts)).toEqual(['p1']);
    expect(page.reload).not.toHaveBeenCalled();
  });

  it('should be loaded anew when it was loaded for someone else, whoever the browser remembers', async () => {
    const page = await loadPage('ada', 'ben');
    page.show();
    page.dispatch(page.transactions.setChatDraft, 'from Ada');
    await page.name('ben');
    expect(page.resources().chatDraft).toBe('');
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('should be loaded anew when the session named them before the page was shown', async () => {
    const page = await loadPage('ada', 'ben');
    await page.name('ben');
    await act(async () => void page.show());
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('should not be loaded over and over when it keeps coming back for the first person', async () => {
    const first = await loadPage('ada', 'ben');
    first.show();
    await first.name('ben');
    const second = await loadPage('ada', 'ben');
    second.show();
    await second.name('ben');
    expect([first.reload.mock.calls.length, second.reload.mock.calls.length]).toEqual([1, 0]);
  });

  it('should be loaded anew the next time, after one that was right', async () => {
    const first = await loadPage('ada', 'ben');
    first.show();
    await first.name('ben');
    const right = await loadPage('ben', 'ben');
    right.show();
    await right.name('ben');
    const again = await loadPage('ada', 'ben');
    again.show();
    await again.name('ben');
    expect(again.reload).toHaveBeenCalledTimes(1);
  });

  it('should leave no note of whom it showed when the session has named them already', async () => {
    const page = await loadPage('ada', 'ada');
    await page.name('ada');
    page.show();
    expect(sessionStorage.getItem('ps-shown-user-id')).toBeNull();
  });
});

describe('open documents, once the session has named the person', () => {
  it.each([['ben', 1], ['cy', 0]])('should stay on a page loaded for ben when it names %s: %i left', async (named, left) => {
    const page = await loadPage('ben', 'ada');
    const { useDocumentManagerStore } = await import('@/stores/useDocumentManagerStore');
    useDocumentManagerStore.getState().upsertDocument('p1', 'stored', 'html', 1);
    page.show();
    await page.name(named);
    expect(useDocumentManagerStore.getState().documents.size).toBe(left);
  });
});

describe('a draft on a page loaded for Ben, where Ada used the browser last', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });

  it('should be saved once the session names Ben', async () => {
    const page = await loadPage('ben', 'ada');
    const { result } = page.field();
    act(() => result.current.setDraft('from Ben'));
    await wait();
    expect(saved()).toEqual([]);
    await page.name('ben');
    await wait();
    expect(saved()).toEqual([{ key: 'ai:c1', content: 'from Ben' }]);
    expect(localStorage.getItem('draft:ben:ai:c1')).toBe('from Ben');
    expect(result.current.draft).toBe('from Ben');
  });

  it('should be there when Ben leaves the chat and comes back before that', async () => {
    const page = await loadPage('ben', 'ada');
    const { result, unmount } = page.field();
    act(() => result.current.setDraft('from Ben'));
    unmount();
    expect(page.field().result.current.draft).toBe('from Ben');
  });

  it('should be saved when Ben has left the chat by then', async () => {
    const page = await loadPage('ben', 'ada');
    const { result, unmount } = page.field();
    act(() => result.current.setDraft('from Ben'));
    unmount();
    await wait();
    await page.name('ben');
    await wait();
    expect(saved()).toEqual([{ key: 'ai:c1', content: 'from Ben' }]);
    expect(localStorage.getItem('draft:ben:ai:c1')).toBe('from Ben');
  });

  it('should be nobody’s when the session names a third person', async () => {
    const page = await loadPage('ben', 'ada');
    const { result, unmount } = page.field();
    act(() => result.current.setDraft('from Ben'));
    unmount();
    await page.name('cy');
    await wait();
    expect(saved()).toEqual([]);
    expect(JSON.stringify({ ...localStorage })).not.toContain('from Ben');
    expect(page.reload).toHaveBeenCalledTimes(1);
  });
});

describe.each([['classic', 0], ['Imago', 1]])('queued messages in %s, before the session has named anyone', (_name, copy) => {
  const stored = JSON.stringify([{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'from Ben' }], metadata: { queuedBy: 'ben' } }]);

  it('should wait while the page is one loaded for someone else', async () => {
    const page = await loadPage('ada', 'ben');
    localStorage.setItem('pagespace:queued-sends:c1', stored);
    const dispatch = vi.fn();
    const { result } = page.queue(copy, dispatch);
    expect(result.current.queuedSends).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
    let queued = true;
    act(() => { queued = result.current.enqueue('from Ada'); });
    expect(queued).toBe(false);
    expect(localStorage.getItem('pagespace:queued-sends:c1')).toBe(stored);
  });

  it('should go out on the page of the person who wrote them', async () => {
    const page = await loadPage('ben', 'ben');
    localStorage.setItem('pagespace:queued-sends:c1', stored);
    const dispatch = vi.fn();
    page.queue(copy, dispatch);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
