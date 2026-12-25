// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';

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
  const queues = await Promise.all([import('@/imago/retained/lib/ai/shared/hooks/useQueuedSends'), import('@/imago/retained/lib/ai/shared/hooks/useQueuedSends')]);
  const reload = vi.fn();
  const wrapper = ({ children: inner }: { children: ReactNode }) => <ReloadForNewPerson viewerId={viewerId} reload={reload}>{inner}</ReloadForNewPerson>;
  const field = (key = 'ai:c1') => renderHook(() => useDraft(key), { wrapper });
  const queue = (copy: number, dispatch: () => unknown) => renderHook(() => queues[copy].useQueuedSends({ conversationId: 'c1', status: 'ready', dispatch }), { wrapper });
  const show = () => render(<ReloadForNewPerson viewerId={viewerId} reload={reload}>{children}</ReloadForNewPerson>);
  const name = (id: string) => act(async () => useAuthStore.getState().setUser({ id, name: id, email: null }));
  return { reload, wrapper, show, field, queue, name, sessionEnd, resources: () => store.getUiState().resources, dispatch, transactions };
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

  it('should ask to sign in again, not load over and over, when it keeps coming back for the first person', async () => {
    const first = await loadPage('ada', 'ben');
    first.show();
    await first.name('ben');
    cleanup();
    const second = await loadPage('ada', 'ben', <p>what Ada has open</p>);
    second.show();
    expect(screen.getByText('what Ada has open')).toBeInTheDocument();
    await second.name('ben');
    expect(screen.queryByText('what Ada has open')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
    expect([first.reload.mock.calls.length, second.reload.mock.calls.length]).toEqual([1, 0]);
  });

  it('should not ask to sign in again while it is already loading anew', async () => {
    const page = await loadPage('ada', 'ben', <p>what Ada has open</p>);
    page.show();
    await page.name('ben');
    await page.name('ben');
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull();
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

describe('a document save from a page loaded for Ben, where Ada used the browser last', () => {
  const save = async (page: Awaited<ReturnType<typeof loadPage>>) => {
    const { useDocumentManagerStore } = await import('@/stores/useDocumentManagerStore');
    const { useDocument } = await import('@/imago/retained/hooks/useDocument');
    useDocumentManagerStore.getState().upsertDocument('p1', 'stored', 'html', 1);
    const { result } = renderHook(() => useDocument('p1'), { wrapper: page.wrapper });
    act(() => result.current.updateContent('from Ben'));
    const send = async () => { await act(async () => void (await result.current.forceSave())); };
    const patches = () => api.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PATCH').length;
    return { send, patches, document: () => useDocumentManagerStore.getState().documents.get('p1') };
  };

  it('should go out before the session has named Ben, and after', async () => {
    const page = await loadPage('ben', 'ada');
    const first = await save(page);
    await first.send();
    expect(first.patches()).toBe(1);
    await page.name('ben');
    const second = await save(page);
    await second.send();
    expect(second.patches()).toBe(2);
  });

  it.each(['before the session named Ben', 'after it'])('should not go out once another tab has signed someone else in, %s, and keep the text', async (when) => {
    const page = await loadPage('ben', 'ada');
    page.show();
    if (when === 'after it') await page.name('ben');
    const { send, patches, document } = await save(page);
    localStorage.setItem('ps-last-user-id', when === 'after it' ? 'ada' : 'cy');
    await send();
    expect(patches()).toBe(0);
    expect(document()).toMatchObject({ content: 'from Ben', isDirty: true });
    // Ben signs in again: it is saved after all.
    localStorage.setItem('ps-last-user-id', 'ben');
    await send();
    expect(patches()).toBe(1);
  });

  it('should not go out when it waited behind another and the session names someone else meanwhile', async () => {
    const page = await loadPage('ben', 'ben');
    page.show();
    await page.name('ben');
    const { useDocumentManagerStore } = await import('@/stores/useDocumentManagerStore');
    const { useDocument } = await import('@/imago/retained/hooks/useDocument');
    useDocumentManagerStore.getState().upsertDocument('p1', 'stored', 'html', 1);
    const { result } = renderHook(() => useDocument('p1'), { wrapper: page.wrapper });
    let release: (answer: unknown) => void = () => {};
    api.fetchWithAuth.mockClear();
    api.fetchWithAuth.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const saves: Promise<unknown>[] = [];
    for (const text of ['one', 'two']) {
      act(() => result.current.updateContent(text));
      act(() => void saves.push(result.current.forceSave()));
    }
    await page.name('cy');
    release({ ok: true, json: async () => ({ contentRevision: 2 }) });
    await act(async () => void (await Promise.allSettled(saves)));
    const bodies = api.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(init.body).content);
    expect(bodies).toEqual(['one']);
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
