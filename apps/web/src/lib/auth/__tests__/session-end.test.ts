// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn(), clearCSRFToken: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

import { useDriveStore } from '@/hooks/useDrive';
import { useFavorites } from '@/hooks/useFavorites';
import { useFavorites as useRetainedFavorites } from '@/imago/retained/hooks/useFavorites';
import { useSidebarAgentStore } from '@/hooks/page-agents/usePageAgentSidebarState';
import { useSidebarAgentStore as useRetainedSidebarAgentStore } from '@/imago/retained/hooks/page-agents/usePageAgentSidebarState';
import { useAuthStore } from '@/stores/useAuthStore';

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
  localStorage.clear();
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

  it('should drop a session load that was still under way, and let the next one start', async () => {
    const last = answerLater();
    const next = answerLater();
    const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(last.response as never).mockReturnValueOnce(next.response as never);
    const first = useAuthStore.getState().loadSession(true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    endSession();
    expect(useAuthStore.getState().isLoading).toBe(false);
    const second = useAuthStore.getState().loadSession();
    last.answer({ id: 'u1', name: 'First' });
    await first;
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false, isLoading: true });
    expect(localStorage.getItem('ps-last-user-id')).toBeNull();
    next.answer({ id: 'u2', name: 'Second' });
    await second;
    expect(useAuthStore.getState()).toMatchObject({ user: { id: 'u2' }, isAuthenticated: true, isLoading: false });
  });
});
