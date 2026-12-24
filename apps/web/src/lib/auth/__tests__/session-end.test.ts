// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn(), clearCSRFToken: vi.fn(), refreshAuthSession: vi.fn(), clearSessionCache: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

import { useDriveStore } from '@/hooks/useDrive';
import { useFavorites, useFavoritesSync } from '@/hooks/useFavorites';
import { useTokenRefresh } from '@/hooks/useTokenRefresh';
import { useTokenRefresh as useRetainedTokenRefresh } from '@/imago/retained/hooks/useTokenRefresh';
import { useFavorites as useRetainedFavorites, useFavoritesSync as useRetainedFavoritesSync } from '@/imago/retained/hooks/useFavorites';
import { useSidebarAgentStore } from '@/hooks/page-agents/usePageAgentSidebarState';
import { useSidebarAgentStore as useRetainedSidebarAgentStore } from '@/imago/retained/hooks/page-agents/usePageAgentSidebarState';
import { signOut } from '@/imago/lib/auth/sign-out';
import { onPersonChange, onSessionEnd, runPersonChange, runSessionEnd } from '@/lib/auth/session-end';
import { usePageAgentDashboardStore, useRestoredDashboardAgent } from '@/stores/page-agents/usePageAgentDashboardStore';
import { usePageAgentDashboardStore as useRetainedDashboardStore } from '@/imago/retained/stores/page-agents/usePageAgentDashboardStore';
import { useAuthStore } from '@/stores/useAuthStore';
import { useHotkeyStore } from '@/stores/useHotkeyStore';
import { useMCPStore } from '@/stores/useMCPStore';
import { useTabsStore } from '@/stores/useTabsStore';
import { useUIStore } from '@/stores/useUIStore';

type DriveList = ReturnType<typeof useDriveStore.getState>['drives'];
const DRIVES = [{ id: 'd1', name: 'Plans' }] as DriveList;
const FAVORITE = { id: 'f1', itemType: 'page' as const, position: 0, createdAt: '', page: { id: 'p1', title: 'Plans', type: 'DOCUMENT', driveId: 'd1', driveName: 'Plans' } };

function answerLater() {
  let answer!: (body: unknown) => void;
  let refuse!: (error: Error) => void;
  const response = new Promise((resolve, reject) => {
    answer = (body) => resolve({ ok: true, status: 200, json: async () => body });
    refuse = reject;
  });
  return { response, answer, refuse };
}

const stored = () => Object.values({ ...localStorage }).join();
const endSession = () => useAuthStore.getState().endSession();

beforeEach(() => {
  endSession();
  useAuthStore.getState().reset();
  useTabsStore.setState({ tabs: [], activeTabId: null });
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('when a session ends', () => {
  it('should empty every store that keeps data for one person, in memory and in storage', () => {
    const agent = { id: 'a1', title: 'Plans agent', driveId: 'd1', driveName: 'Plans' };
    useDriveStore.setState({ drives: DRIVES, currentDriveId: 'd1', lastFetched: 1 });
    for (const store of [useFavorites, useRetainedFavorites]) store.setState({ favorites: [FAVORITE], pageIds: new Set(['p1']), isSynced: true });
    for (const store of [useSidebarAgentStore, useRetainedSidebarAgentStore]) store.getState().selectAgent(agent);
    expect(stored()).toContain('Plans');

    endSession();

    expect(useDriveStore.getState()).toMatchObject({ drives: [], currentDriveId: null, lastFetched: 0 });
    for (const store of [useFavorites, useRetainedFavorites]) expect(store.getState()).toMatchObject({ favorites: [], pageIds: new Set(), isSynced: false });
    for (const store of [useSidebarAgentStore, useRetainedSidebarAgentStore]) expect(store.getState().selectedAgent).toBeNull();
    expect(stored()).not.toContain('Plans');
  });

  it('should leave the stored lists of someone another browser tab signed in since, and still empty its own memory', () => {
    useAuthStore.getState().setUser({ id: 'u1', name: 'First', email: null });
    useDriveStore.setState({ drives: DRIVES, currentDriveId: 'd1', lastFetched: 1 });
    localStorage.setItem('ps-last-user-id', 'u2');
    const theirs = ['drive-storage', 'favorites-storage', 'pagespace:sidebar:selectedAgentData'];
    for (const key of theirs) localStorage.setItem(key, `of the second: ${key}`);
    endSession();
    expect(theirs.map((key) => localStorage.getItem(key))).toEqual(theirs.map((key) => `of the second: ${key}`));
    expect(useDriveStore.getState()).toMatchObject({ drives: [], currentDriveId: null });
  });

  it('should remove the stored lists of a store this page never loaded', () => {
    for (const key of ['drive-storage', 'favorites-storage', 'pagespace:sidebar:selectedAgentData']) localStorage.setItem(key, 'Plans');
    localStorage.setItem('unrelated', 'keep');
    endSession();
    expect(stored()).not.toContain('Plans');
    expect(localStorage.getItem('unrelated')).toBe('keep');
  });

  it("should happen on Imago's own sign-out too, which also closes the open tabs", async () => {
    useAuthStore.getState().setUser({ id: 'u1', name: 'First', email: null });
    useDriveStore.setState({ drives: DRIVES });
    localStorage.setItem('tabs-storage', 'Plans');
    localStorage.setItem('imago:tabs:d1', 'Plans');
    let atNavigation = 'not reached';
    await signOut({
      fetch: async () => new Response(),
      navigate: () => { atNavigation = stored(); },
      device: { platform: 'web', read: async () => null, clear: async () => {} },
      unregisterPush: async () => {},
    });
    expect(atNavigation).not.toMatch(/Plans|First|not reached/);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('should forget hotkeys but keep the open tabs, for an expired session the same person resumes', () => {
    useHotkeyStore.getState().setUserBindings([{ hotkeyId: 'x', binding: '' }]);
    useTabsStore.getState().createTab({ path: '/dashboard/d1' });
    endSession();
    expect(useHotkeyStore.getState()).toMatchObject({ userBindings: new Map(), loaded: false });
    expect(useTabsStore.getState().tabs).toHaveLength(1);
  });

  it.each([
    ['a first read', () => useDriveStore.getState().fetchDrives()],
    ['a refresh', () => {
      useDriveStore.setState({ lastFetched: 1 });
      return useDriveStore.getState().refreshDrives();
    }],
  ])('should drop the drives of %s that was still under way', async (_name, read) => {
    const { response, answer } = answerLater();
    api.fetchWithAuth.mockReturnValue(response);
    const reading = read();
    endSession();
    answer(DRIVES);
    await reading;
    expect(useDriveStore.getState()).toMatchObject({ drives: [], lastFetched: 0, isLoading: false });
    expect(stored()).not.toContain('Plans');
  });

  it('should keep the next session loading when a read of the last one fails', async () => {
    const last = answerLater();
    const next = answerLater();
    api.fetchWithAuth.mockReturnValueOnce(last.response).mockReturnValueOnce(next.response);
    const first = useDriveStore.getState().fetchDrives();
    endSession();
    const second = useDriveStore.getState().fetchDrives();
    last.refuse(new Error('offline'));
    await first;
    expect(useDriveStore.getState().isLoading).toBe(true);
    next.answer(DRIVES);
    await second;
    expect(useDriveStore.getState().drives).toEqual(DRIVES);
  });

  it.each([['classic', useFavorites], ['Imago', useRetainedFavorites]])('should drop %s favorites that were still being read', async (_name, store) => {
    const { response, answer } = answerLater();
    api.fetchWithAuth.mockReturnValue(response);
    const reading = store.getState().fetchFavorites();
    endSession();
    answer({ favorites: [FAVORITE] });
    await reading;
    expect(store.getState()).toMatchObject({ favorites: [], isSynced: false, isLoading: false });
    expect(stored()).not.toContain('Plans');
  });

  it.each([['classic', useFavorites], ['Imago', useRetainedFavorites]])('should not put %s favorites back when a change fails afterwards', async (_name, store) => {
    for (const change of [
      () => store.getState().addFavorite('p2'),
      () => store.getState().removeFavorite('p1'),
      () => store.getState().removeFavoriteById('f1'),
    ]) {
      const { response, refuse } = answerLater();
      api.post.mockReturnValue(response);
      api.del.mockReturnValue(response);
      store.setState({ favorites: [FAVORITE], pageIds: new Set(['p1']), isSynced: true });
      const changing = change();
      endSession();
      refuse(new Error('offline'));
      await expect(changing).rejects.toThrow('offline');
      expect(store.getState()).toMatchObject({ favorites: [], pageIds: new Set() });
    }
    expect(api.fetchWithAuth).not.toHaveBeenCalled();
  });

  it('should not remove a favorite of the next session for a removal the last one started', async () => {
    const { response, answer } = answerLater();
    api.fetchWithAuth.mockReturnValue(response);
    const removing = useFavorites.getState().removeFavorite('p1');
    endSession();
    useFavorites.setState({ favorites: [FAVORITE], pageIds: new Set(['p1']) });
    answer({ favorites: [] });
    await removing;
    expect(api.del).not.toHaveBeenCalled();
    expect(useFavorites.getState().favorites).toEqual([FAVORITE]);
  });

  it.each([
    ['a forced load is refused', true, () => ({ ok: false, status: 401 })],
    ['a load is refused', false, () => ({ ok: false, status: 401 })],
    ['a load fails on the server', true, () => ({ ok: false, status: 500 })],
    ['a load cannot reach the server', true, () => { throw new Error('offline'); }],
  ])('should leave the next session alone when %s late', async (_name, force, answer) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((async () => { await held; return answer(); }) as never);
    const late = useAuthStore.getState().loadSession(force);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    endSession();
    useAuthStore.getState().setUser({ id: 'u2', name: 'Second', email: null });
    release();
    await late;
    expect(useAuthStore.getState()).toMatchObject({ user: { id: 'u2' }, isAuthenticated: true, authFailedPermanently: false, failedAuthAttempts: 0 });
    expect(api.refreshAuthSession).not.toHaveBeenCalled();
  });

  it('should leave the next session alone when a refresh of the last one fails late', async () => {
    let refuse!: (result: object) => void;
    api.refreshAuthSession.mockReturnValue(new Promise((resolve) => { refuse = resolve; }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 401 } as never);
    const late = useAuthStore.getState().loadSession();
    await vi.waitFor(() => expect(api.refreshAuthSession).toHaveBeenCalled());
    endSession();
    useAuthStore.getState().setUser({ id: 'u2', name: 'Second', email: null });
    refuse({ success: false, shouldLogout: true });
    await late;
    expect(useAuthStore.getState()).toMatchObject({ user: { id: 'u2' }, authFailedPermanently: false });
  });

  it('should still record a refresh that ended the session itself', async () => {
    api.refreshAuthSession.mockImplementation(async () => { endSession(); return { success: false, shouldLogout: true }; });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 401 } as never);
    await useAuthStore.getState().loadSession();
    expect(useAuthStore.getState().authFailedPermanently).toBe(true);
    useAuthStore.setState({ authFailedPermanently: false, failedAuthAttempts: 0, lastFailedAuthCheck: null });
  });

  it('should drop a session load that was still under way, and let the next one start', async () => {
    const last = answerLater();
    const next = answerLater();
    const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(last.response as never).mockReturnValueOnce(next.response as never);
    const first = useAuthStore.getState().loadSession(true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    endSession();
    // The session's end stores who was here, which earlier tests decide.
    localStorage.removeItem('ps-last-user-id');
    expect(useAuthStore.getState().isLoading).toBe(false);
    const second = useAuthStore.getState().loadSession();
    last.answer({ id: 'u1', name: 'First' });
    await first;
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false, isLoading: true });
    // The dropped load named nobody.
    expect(localStorage.getItem('ps-last-user-id')).toBeNull();
    next.answer({ id: 'u2', name: 'Second' });
    await second;
    expect(useAuthStore.getState()).toMatchObject({ user: { id: 'u2' }, isAuthenticated: true, isLoading: false });
  });

  it('should run every reset and finish, although one of them throws', () => {
    const later = vi.fn();
    const stop = [onSessionEnd(() => { throw new Error('broken store'); }), onSessionEnd(later)];
    localStorage.setItem('drive-storage', 'Plans');
    expect(() => runSessionEnd(null)).not.toThrow();
    expect(later).toHaveBeenCalledTimes(1);
    expect(stored()).not.toContain('Plans');
    for (const take of stop) take();
    runSessionEnd(null);
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('should finish and not throw when storage is full', () => {
    useDriveStore.setState({ drives: DRIVES });
    useAuthStore.setState({ user: { id: 'u1', name: 'First', email: null }, isAuthenticated: true });
    expect(stored()).toMatch(/Plans.*First|First.*Plans/);
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    expect(endSession).not.toThrow();
    expect(full).toHaveBeenCalled();
    full.mockRestore();
    expect(useDriveStore.getState().drives).toEqual([]);
    expect(localStorage.getItem('drive-storage')).toBeNull();
    // Nor may the next page load bring the person back.
    expect(localStorage.getItem('auth-storage')).toBeNull();
  });

  it.each([['classic', useFavorites], ['Imago', useRetainedFavorites]])('should still read the %s favorites when storage is full', async (_name, store) => {
    api.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ favorites: [FAVORITE] }) });
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    await store.getState().fetchFavorites();
    expect(full).toHaveBeenCalled();
    full.mockRestore();
    expect(store.getState()).toMatchObject({ favorites: [FAVORITE], isLoading: false, isSynced: true });
  });

  it('should reset the stores when the server refuses the session for good', async () => {
    useDriveStore.setState({ drives: DRIVES });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 401 } as never);
    await useAuthStore.getState().loadSession(true);
    expect(useAuthStore.getState().user).toBeNull();
    expect(useDriveStore.getState().drives).toEqual([]);
  });

  it('should reset the stores when too many attempts lock the session out', async () => {
    useDriveStore.setState({ drives: DRIVES });
    useAuthStore.setState({ authAttemptTimestamps: Array.from({ length: 5 }, () => Date.now()) });
    await useAuthStore.getState().loadSession(true);
    expect(useDriveStore.getState().drives).toEqual([]);
    useAuthStore.setState({ authFailedPermanently: false });
  });

  it('should leave the next session alone when the desktop app answers late that nothing is stored', async () => {
    let answer!: (session: null) => void;
    const getSession = vi.fn(() => new Promise<null>((resolve) => { answer = resolve; }));
    vi.stubGlobal('electron', { isDesktop: true, auth: { getSessionToken: async () => null, getSession } });
    const late = useAuthStore.getState().loadSession(true);
    await vi.waitFor(() => expect(getSession).toHaveBeenCalled());
    endSession();
    useAuthStore.getState().setUser({ id: 'u2', name: 'Second', email: null });
    answer(null);
    await late;
    vi.unstubAllGlobals();
    expect(useAuthStore.getState()).toMatchObject({ user: { id: 'u2' }, isAuthenticated: true });
  });

  it.each([['classic', usePageAgentDashboardStore], ['Imago', useRetainedDashboardStore]])(
    "should forget the %s dashboard's agent and conversation, and drop one still being restored",
    async (_name, store) => {
      store.setState({ selectedAgent: { id: 'a1', title: 'Plans agent', driveId: 'd1', driveName: 'Plans' }, conversationId: 'c1', conversationAgentId: 'a1', isInitialized: true });
      endSession();
      expect(store.getState()).toMatchObject({ selectedAgent: null, conversationId: null, conversationAgentId: null, isInitialized: false });

      const { response, answer } = answerLater();
      api.fetchWithAuth.mockReturnValue(response);
      window.history.replaceState({}, '', '/dashboard?agent=a1');
      const restoring = store.getState().initializeFromUrlOrCookie();
      endSession();
      answer({ agentsByDrive: [{ agents: [{ id: 'a1', title: 'Plans agent', driveId: 'd1', driveName: 'Plans' }] }] });
      await restoring;
      window.history.replaceState({}, '', '/');
      expect(store.getState()).toMatchObject({ selectedAgent: null, isInitialized: false });
    },
  );
});

describe('when a different person signs in to the same page', () => {
  it("should reset what an expired session had kept, and read the new person's drives", async () => {
    localStorage.setItem('ps-last-user-id', 'u1');
    useDriveStore.setState({ drives: DRIVES });
    useTabsStore.getState().createTab({ path: '/dashboard/d1' });
    useMCPStore.getState().setServerEnabled('c1', 'files', false);
    useUIStore.getState().setTreeExpanded('p1', true);
    const theirs = [{ id: 'd2', name: 'Second drive' }];
    api.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => theirs });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'u2', name: 'Second' }) } as never);

    await useAuthStore.getState().loadSession(true);

    await vi.waitFor(() => expect(useDriveStore.getState().drives).toEqual(theirs));
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(useMCPStore.getState().perChatServerMCP).toEqual({});
    expect(useUIStore.getState().treeExpanded.size).toBe(0);
  });

  it('should keep it all when the same person comes back', async () => {
    useAuthStore.getState().setUser({ id: 'u1', name: 'First', email: null });
    endSession();
    useTabsStore.setState({ tabs: [], activeTabId: null });
    useTabsStore.getState().createTab({ path: '/dashboard/d1' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'u1', name: 'First' }) } as never);
    await useAuthStore.getState().loadSession(true);
    expect(useTabsStore.getState().tabs).toHaveLength(1);
  });

  /** This page showed the first person; the second then signed in in another browser tab, which stored their id. */
  const changeInAnotherTab = () => {
    useAuthStore.getState().setUser({ id: 'u1', name: 'First', email: null });
    localStorage.setItem('ps-last-user-id', 'u2');
    localStorage.setItem('imago:tabs:d1', 'Plans');
    useTabsStore.getState().createTab({ path: '/dashboard/d1' });
    api.fetchWithAuth.mockImplementation(async (url: string) => ({ ok: true, json: async () => (url === '/api/auth/me' ? { id: 'u2', name: 'Second' } : []) }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'u2', name: 'Second' }) } as never);
  };
  const refreshWith = (hook: typeof useTokenRefresh) => async () => {
    api.refreshAuthSession.mockResolvedValue({ success: true, shouldLogout: false });
    const { result, unmount } = renderHook(() => hook());
    await act(async () => { await result.current.refreshToken(); });
    unmount();
  };

  it.each([
    ['a session load', () => useAuthStore.getState().loadSession(true)],
    ['a session load after the session ended', () => { endSession(); return useAuthStore.getState().loadSession(true); }],
    ['a token refresh', refreshWith(useTokenRefresh)],
    ["Imago's token refresh", refreshWith(useRetainedTokenRefresh)],
  ])('should also reset when another browser tab stored the new account first, and %s finds out', async (_name, find) => {
    changeInAnotherTab();
    await find();
    expect(useAuthStore.getState().user?.id).toBe('u2');
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(localStorage.getItem('imago:tabs:d1')).toBeNull();
  });

  it.each(['a session load', 'a sign-in or a token refresh'])('should count the person a page load restored, when %s names another', async (by) => {
    changeInAnotherTab();
    // A new document: nobody was named in it yet, and the auth store restored the first person.
    vi.resetModules();
    const { onPersonChange: onChange } = await import('@/lib/auth/session-end');
    const { useAuthStore: store } = await import('@/stores/useAuthStore');
    const reset = vi.fn();
    onChange(reset);
    store.setState({ user: { id: 'u1', name: 'First', email: null }, isAuthenticated: true });
    if (by === 'a session load') await store.getState().loadSession(true);
    else store.getState().setUser({ id: 'u2', name: 'Second', email: null });
    expect(reset).toHaveBeenCalledTimes(1);
    expect(store.getState().user?.id).toBe('u2');
  });

  it.each(['the same page', 'the page loaded anew'])('should count the restored person when the session ended before anyone was named, and another signs in to %s', async (where) => {
    changeInAnotherTab();
    const freshPage = async () => {
      vi.resetModules();
      const { onPersonChange: onChange } = await import('@/lib/auth/session-end');
      const { useAuthStore: store } = await import('@/stores/useAuthStore');
      const reset = vi.fn();
      onChange(reset);
      return { store, reset };
    };
    let page = await freshPage();
    page.store.setState({ user: { id: 'u1', name: 'First', email: null }, isAuthenticated: true });
    page.store.getState().endSession();
    if (where === 'the page loaded anew') page = await freshPage();
    page.store.getState().setUser({ id: 'u2', name: 'Second', email: null });
    expect(page.reset).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('imago:tabs:d1')).toBeNull();
  });

  it.each(['the same page', 'the page loaded anew'])('should start clean for the first person too, when another browser tab stored someone else before the session ended, on %s', async (where) => {
    const freshPage = async () => {
      vi.resetModules();
      return (await import('@/stores/useAuthStore')).useAuthStore;
    };
    let store = await freshPage();
    store.setState({ user: { id: 'u1', name: 'First', email: null }, isAuthenticated: true });
    localStorage.setItem('ps-last-user-id', 'u2');
    localStorage.setItem('imago:tabs:d2', 'the second person');
    localStorage.setItem('tabs-storage', 'the second person');
    store.getState().endSession();
    if (where === 'the page loaded anew') store = await freshPage();
    store.getState().setUser({ id: 'u1', name: 'First', email: null });
    expect(localStorage.getItem('imago:tabs:d2')).toBeNull();
    expect(localStorage.getItem('tabs-storage') ?? '').not.toContain('the second person');
    expect(localStorage.getItem('ps-last-user-id')).toBe('u1');
  });

  it('should still know who failed checks took off the page after the page loaded anew', async () => {
    const freshPage = async () => {
      vi.resetModules();
      return (await import('@/stores/useAuthStore')).useAuthStore;
    };
    let store = await freshPage();
    store.setState({ user: { id: 'u1', name: 'First', email: null }, isAuthenticated: true, failedAuthAttempts: 5, lastFailedAuthCheck: Date.now() });
    localStorage.setItem('ps-last-user-id', 'u2');
    localStorage.setItem('imago:tabs:d1', 'the first person');
    await store.getState().loadSession();
    expect(store.getState().user).toBeNull();
    store = await freshPage();
    store.getState().setUser({ id: 'u2', name: 'Second', email: null });
    expect(localStorage.getItem('imago:tabs:d1')).toBeNull();
    // Known once: the next page starts from the person who signed in.
    expect(sessionStorage.length).toBe(0);
  });

  it.each(['repeated failed checks', 'a refresh the desktop app could not finish'])('should still know who a page restored when %s took them off it before the session ended', async (what) => {
    vi.resetModules();
    const { useAuthStore: store } = await import('@/stores/useAuthStore');
    store.setState({ user: { id: 'u1', name: 'First', email: null }, isAuthenticated: true });
    localStorage.setItem('ps-last-user-id', 'u2');
    localStorage.setItem('imago:tabs:d2', 'the second person');
    if (what === 'repeated failed checks') {
      store.setState({ failedAuthAttempts: 5, lastFailedAuthCheck: Date.now() });
    } else {
      vi.stubGlobal('electron', { isDesktop: true, auth: { getSessionToken: async () => null, getSession: async () => ({ deviceToken: 'd' }) } });
      api.refreshAuthSession.mockResolvedValue({ success: false, shouldLogout: false });
    }
    await store.getState().loadSession();
    vi.unstubAllGlobals();
    expect(store.getState().user).toBeNull();
    // It may pass, so nothing is reset yet.
    expect(localStorage.getItem('imago:tabs:d2')).toBe('the second person');
    store.getState().endSession();
    // The second person goes on using it in the other tab.
    expect(localStorage.getItem('imago:tabs:d2')).toBe('the second person');
    expect(localStorage.getItem('ps-last-user-id')).toBe('u2');
    store.getState().setUser({ id: 'u1', name: 'First', email: null });
    expect(localStorage.getItem('imago:tabs:d2')).toBeNull();
    expect(localStorage.getItem('ps-last-user-id')).toBe('u1');
  });

  it('should reset the stores a new page restored, and keep the open tabs', async () => {
    localStorage.setItem('auth-storage', JSON.stringify({ state: { user: { id: 'u1', name: 'First' }, isAuthenticated: true }, version: 0 }));
    localStorage.setItem('drive-storage', 'Plans');
    localStorage.setItem('imago:tabs:d1', 'theirs');
    vi.resetModules();
    const { useAuthStore: store } = await import('@/stores/useAuthStore');
    expect(store.getState().user?.name).toBe('First');
    store.getState().endSession();
    expect(stored()).not.toMatch(/First|Plans/);
    expect(localStorage.getItem('imago:tabs:d1')).toBe('theirs');
    expect(localStorage.getItem('ps-last-user-id')).toBe('u1');
  });

  it("should keep the new person's own organization setup, saved in another browser tab", async () => {
    changeInAnotherTab();
    localStorage.setItem('pagespace.orgSetup.u1.o1', 'theirs');
    localStorage.setItem('pagespace.orgSetup.u2.o2', 'mine');
    await useAuthStore.getState().loadSession(true);
    expect(localStorage.getItem('pagespace.orgSetup.u1.o1')).toBeNull();
    expect(localStorage.getItem('pagespace.orgSetup.u2.o2')).toBe('mine');
  });

  it('should still reset, and not throw, when storage is blocked', () => {
    useAuthStore.getState().setUser({ id: 'u1', name: 'First', email: null });
    const reset = vi.fn();
    const stop = onPersonChange(reset);
    const blocked = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('blocked'); });
    expect(() => useAuthStore.getState().setUser({ id: 'u2', name: 'Second', email: null })).not.toThrow();
    expect(blocked).toHaveBeenCalled();
    blocked.mockRestore();
    stop();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().user?.id).toBe('u2');
  });

  it('should keep the current drive, which follows the address', () => {
    api.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => [] });
    useDriveStore.setState({ drives: DRIVES, currentDriveId: 'd2' });
    runPersonChange();
    expect(useDriveStore.getState()).toMatchObject({ drives: [], currentDriveId: 'd2' });
  });

  it.each([['classic', useFavorites, useFavoritesSync], ['Imago', useRetainedFavorites, useRetainedFavoritesSync]])(
    'should drop %s favorites asked for before the change, and read them again',
    async (_name, store, useSync) => {
      const first = answerLater();
      api.fetchWithAuth.mockReturnValueOnce(first.response);
      const { unmount } = renderHook(() => useSync());
      const theirs = { ...FAVORITE, id: 'f2' };
      api.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ favorites: [theirs] }) });
      await act(async () => {
        runPersonChange();
        first.answer({ favorites: [FAVORITE] });
      });
      await vi.waitFor(() => expect(store.getState()).toMatchObject({ favorites: [theirs], isSynced: true, isLoading: false }));
      unmount();
    },
  );

  it.each([['classic', useFavorites, useFavoritesSync], ['Imago', useRetainedFavorites, useRetainedFavoritesSync]])(
    'should read %s favorites again although the last read failed',
    async (_name, store, useSync) => {
      api.fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 500 });
      const { unmount } = renderHook(() => useSync());
      await vi.waitFor(() => expect(store.getState().isLoading).toBe(false));
      api.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ favorites: [FAVORITE] }) });
      await act(async () => runPersonChange());
      await vi.waitFor(() => expect(store.getState()).toMatchObject({ favorites: [FAVORITE], isSynced: true }));
      unmount();
    },
  );

  it("should restore the dashboard's agent again only while its view is open", async () => {
    const theirs = { ok: true, json: async () => ({ agentsByDrive: [{ agents: [{ id: 'a2', title: 'Second agent' }] }] }) };
    api.fetchWithAuth.mockResolvedValue(theirs);
    window.history.replaceState({}, '', '/dashboard?agent=a2');
    const { unmount } = renderHook(() => useRestoredDashboardAgent());
    await act(async () => runPersonChange());
    await vi.waitFor(() => expect(usePageAgentDashboardStore.getState()).toMatchObject({ selectedAgent: { id: 'a2' }, isInitialized: true }));
    unmount();
    await act(async () => runPersonChange());
    expect(usePageAgentDashboardStore.getState()).toMatchObject({ selectedAgent: null, isInitialized: false });
    window.history.replaceState({}, '', '/');
  });

  it('should stop calling a reset that was taken back', () => {
    const reset = vi.fn();
    onPersonChange(reset)();
    runPersonChange();
    expect(reset).not.toHaveBeenCalled();
  });
});
