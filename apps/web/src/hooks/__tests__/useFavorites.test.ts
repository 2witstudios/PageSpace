/**
 * useFavorites Tests
 * Tests for favorites state management with database sync
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { useFavorites } from '../useFavorites';
import { useFavorites as useRetainedFavorites } from '@/imago/retained/hooks/useFavorites';
import type { FavoriteItem } from '@/app/api/user/favorites/route';

// Mock auth-fetch
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
}));

import { fetchWithAuth, post, del } from '@/lib/auth/auth-fetch';

// Mock localStorage
const mockLocalStorage = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
    removeItem: vi.fn((key: string) => { delete store[key]; }),
    clear: vi.fn(() => { store = {}; }),
  };
})();

Object.defineProperty(global, 'localStorage', { value: mockLocalStorage });

// Helper to create mock favorite items
function createMockFavorite(overrides: Partial<FavoriteItem> = {}): FavoriteItem {
  return {
    id: 'fav-1',
    itemType: 'page',
    position: 0,
    createdAt: new Date().toISOString(),
    page: {
      id: 'page-123',
      title: 'Test Page',
      type: 'DOCUMENT',
      driveId: 'drive-1',
      driveName: 'Test Drive',
    },
    ...overrides,
  };
}

describe('useFavorites', () => {
  beforeEach(() => {
    // Reset the store before each test
    useFavorites.setState({
      favorites: [],
      pageIds: new Set(),
      driveIds: new Set(),
      isLoading: false,
      isSynced: false,
    });
    mockLocalStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('initial state', () => {
    it('given store is created, should have empty favorites', () => {
      const state = useFavorites.getState();
      expect(state.favorites).toHaveLength(0);
      expect(state.pageIds.size).toBe(0);
      expect(state.driveIds.size).toBe(0);
      expect(state.isSynced).toBe(false);
    });
  });

  describe('fetchFavorites', () => {
    it('given API returns favorites, should populate state correctly', async () => {
      const mockFavorites: FavoriteItem[] = [
        createMockFavorite({ id: 'fav-1', page: { id: 'page-1', title: 'Page 1', type: 'DOCUMENT', driveId: 'd1', driveName: 'Drive' } }),
        createMockFavorite({ id: 'fav-2', itemType: 'drive', page: undefined, drive: { id: 'drive-1', name: 'Test Drive' } }),
      ];

      vi.mocked(fetchWithAuth).mockResolvedValue({
        ok: true,
        json: async () => ({ favorites: mockFavorites }),
      } as never);

      await useFavorites.getState().fetchFavorites();

      const state = useFavorites.getState();
      expect(state.favorites).toHaveLength(2);
      expect(state.pageIds.has('page-1')).toBe(true);
      expect(state.driveIds.has('drive-1')).toBe(true);
      expect(state.isSynced).toBe(true);
    });

    it('given API fails, should handle error gracefully', async () => {
      vi.mocked(fetchWithAuth).mockRejectedValue(new Error('Network error'));

      await useFavorites.getState().fetchFavorites();

      const state = useFavorites.getState();
      expect(state.isLoading).toBe(false);
      expect(state.isSynced).toBe(false);
    });

    it('given already loading, should not make duplicate request', async () => {
      useFavorites.setState({ isLoading: true });

      await useFavorites.getState().fetchFavorites();

      expect(fetchWithAuth).not.toHaveBeenCalled();
    });
  });

  describe('isFavorite', () => {
    it('given a favorited page ID, should return true', () => {
      useFavorites.setState({
        favorites: [createMockFavorite({ page: { id: 'page-123', title: 'Test', type: 'DOCUMENT', driveId: 'd1', driveName: 'D' } })],
        pageIds: new Set(['page-123']),
        driveIds: new Set(),
      });

      expect(useFavorites.getState().isFavorite('page-123')).toBe(true);
      expect(useFavorites.getState().isFavorite('page-123', 'page')).toBe(true);
    });

    it('given a favorited drive ID, should return true when checking drive type', () => {
      useFavorites.setState({
        favorites: [createMockFavorite({ itemType: 'drive', page: undefined, drive: { id: 'drive-1', name: 'Test' } })],
        pageIds: new Set(),
        driveIds: new Set(['drive-1']),
      });

      expect(useFavorites.getState().isFavorite('drive-1', 'drive')).toBe(true);
      // Without itemType, defaults to page
      expect(useFavorites.getState().isFavorite('drive-1')).toBe(false);
    });

    it('given a non-favorited ID, should return false', () => {
      expect(useFavorites.getState().isFavorite('non-existent')).toBe(false);
    });
  });

  describe('addFavorite', () => {
    it('given a page ID, should optimistically add and call API', async () => {
      vi.mocked(post).mockResolvedValue({} as never);
      vi.mocked(fetchWithAuth).mockResolvedValue({
        ok: true,
        json: async () => ({ favorites: [createMockFavorite()] }),
      } as never);

      await useFavorites.getState().addFavorite('page-123', 'page');

      expect(post).toHaveBeenCalledWith('/api/user/favorites', { itemType: 'page', itemId: 'page-123' });
      expect(fetchWithAuth).toHaveBeenCalled(); // Refetches after add
    });

    it('given a drive ID, should add to driveIds', async () => {
      vi.mocked(post).mockResolvedValue({} as never);
      vi.mocked(fetchWithAuth).mockResolvedValue({
        ok: true,
        json: async () => ({ favorites: [] }),
      } as never);

      const addPromise = useFavorites.getState().addFavorite('drive-1', 'drive');

      // Check optimistic update
      expect(useFavorites.getState().driveIds.has('drive-1')).toBe(true);

      await addPromise;
    });

    it('given API fails and the server cannot be reached, should rollback optimistic update', async () => {
      vi.mocked(post).mockRejectedValue(new Error('API error'));
      vi.mocked(fetchWithAuth).mockRejectedValue(new Error('Network error'));

      await expect(useFavorites.getState().addFavorite('page-123', 'page')).rejects.toThrow();

      // Should have rolled back
      expect(useFavorites.getState().pageIds.has('page-123')).toBe(false);
    });

    it('given a stale cache where the item is already favorited on the server, should reconcile and resolve', async () => {
      // POST fails as if the server returned 409 "already favorited"
      vi.mocked(post).mockRejectedValue(new Error('Already favorited'));
      // Reconcile fetch shows the item IS favorited on the server
      vi.mocked(fetchWithAuth).mockResolvedValue({
        ok: true,
        json: async () => ({
          favorites: [createMockFavorite({ id: 'fav-1', page: { id: 'page-123', title: 'T', type: 'DOCUMENT', driveId: 'd1', driveName: 'D' } })],
        }),
      } as never);

      await expect(useFavorites.getState().addFavorite('page-123', 'page')).resolves.toBeUndefined();
      expect(useFavorites.getState().isFavorite('page-123', 'page')).toBe(true);
    });
  });

  describe('removeFavorite', () => {
    it('given a favorited page, should optimistically remove from favorites array and Sets, then call API', async () => {
      useFavorites.setState({
        favorites: [createMockFavorite({ id: 'fav-1', page: { id: 'page-123', title: 'Test', type: 'DOCUMENT', driveId: 'd1', driveName: 'D' } })],
        pageIds: new Set(['page-123']),
        driveIds: new Set(),
      });

      vi.mocked(del).mockResolvedValue({} as never);

      const removePromise = useFavorites.getState().removeFavorite('page-123', 'page');

      // Optimistic update should have already removed from both favorites array and pageIds Set
      expect(useFavorites.getState().favorites).toHaveLength(0);
      expect(useFavorites.getState().pageIds.has('page-123')).toBe(false);

      await removePromise;

      expect(del).toHaveBeenCalledWith('/api/user/favorites/fav-1');
    });

    it('given page not in favorites locally or on the server, should just clean up local state', async () => {
      useFavorites.setState({
        favorites: [],
        pageIds: new Set(['page-123']), // stale: lookup Set says favorited but it is not
        driveIds: new Set(),
      });
      // Reconcile fetch confirms it is not favorited
      vi.mocked(fetchWithAuth).mockResolvedValue({
        ok: true,
        json: async () => ({ favorites: [] }),
      } as never);

      await useFavorites.getState().removeFavorite('page-123', 'page');

      expect(del).not.toHaveBeenCalled();
      expect(useFavorites.getState().pageIds.has('page-123')).toBe(false);
    });

    it('given the favorite is missing from the local array but exists on the server, should reconcile and call the delete API', async () => {
      useFavorites.setState({
        favorites: [], // stale: array empty even though it is favorited on the server
        pageIds: new Set(['page-123']),
        driveIds: new Set(),
      });
      // Reconcile fetch returns the real favorite with its DB id
      vi.mocked(fetchWithAuth).mockResolvedValue({
        ok: true,
        json: async () => ({
          favorites: [createMockFavorite({ id: 'fav-1', page: { id: 'page-123', title: 'T', type: 'DOCUMENT', driveId: 'd1', driveName: 'D' } })],
        }),
      } as never);
      vi.mocked(del).mockResolvedValue({} as never);

      await useFavorites.getState().removeFavorite('page-123', 'page');

      expect(del).toHaveBeenCalledWith('/api/user/favorites/fav-1');
      expect(useFavorites.getState().isFavorite('page-123', 'page')).toBe(false);
    });
  });

  describe('removeFavoriteById', () => {
    it('given a favorite ID, should remove and call API', async () => {
      useFavorites.setState({
        favorites: [createMockFavorite({ id: 'fav-1', page: { id: 'page-123', title: 'Test', type: 'DOCUMENT', driveId: 'd1', driveName: 'D' } })],
        pageIds: new Set(['page-123']),
        driveIds: new Set(),
      });

      vi.mocked(del).mockResolvedValue({} as never);

      await useFavorites.getState().removeFavoriteById('fav-1');

      expect(del).toHaveBeenCalledWith('/api/user/favorites/fav-1');
      expect(useFavorites.getState().favorites).toHaveLength(0);
    });

    it('given non-existent favorite ID, should do nothing', async () => {
      await useFavorites.getState().removeFavoriteById('non-existent');

      expect(del).not.toHaveBeenCalled();
    });
  });

  describe('getFavoriteId', () => {
    it('given a favorited page, should return favorite ID', () => {
      useFavorites.setState({
        favorites: [createMockFavorite({ id: 'fav-1', page: { id: 'page-123', title: 'Test', type: 'DOCUMENT', driveId: 'd1', driveName: 'D' } })],
        pageIds: new Set(['page-123']),
        driveIds: new Set(),
      });

      expect(useFavorites.getState().getFavoriteId('page-123', 'page')).toBe('fav-1');
    });

    it('given a favorited drive, should return favorite ID', () => {
      useFavorites.setState({
        favorites: [createMockFavorite({ id: 'fav-2', itemType: 'drive', page: undefined, drive: { id: 'drive-1', name: 'Test' } })],
        pageIds: new Set(),
        driveIds: new Set(['drive-1']),
      });

      expect(useFavorites.getState().getFavoriteId('drive-1', 'drive')).toBe('fav-2');
    });

    it('given non-favorited item, should return undefined', () => {
      expect(useFavorites.getState().getFavoriteId('non-existent', 'page')).toBeUndefined();
    });
  });

  describe('favorites workflow', () => {
    it('given typical user workflow, should manage favorites correctly', async () => {
      // Track added favorites to return realistic API responses
      const addedFavorites: FavoriteItem[] = [];

      // Setup mocks
      vi.mocked(post).mockImplementation((async (_url: string, body: { itemType: string; itemId: string }) => {
        // Simulate API adding the favorite
        const newFav = createMockFavorite({
          id: `fav-${body.itemId}`,
          itemType: body.itemType as 'page' | 'drive',
          page: body.itemType === 'page' ? { id: body.itemId, title: 'Test', type: 'DOCUMENT', driveId: 'd1', driveName: 'D' } : undefined,
          drive: body.itemType === 'drive' ? { id: body.itemId, name: 'Test Drive' } : undefined,
        });
        addedFavorites.push(newFav);
        return {};
      }) as never);
      vi.mocked(del).mockResolvedValue({} as never);
      vi.mocked(fetchWithAuth).mockImplementation((async () => ({
        ok: true,
        json: async () => ({ favorites: [...addedFavorites] }),
      })) as never);

      // User favorites a page
      await useFavorites.getState().addFavorite('page-1', 'page');

      // After refetch, the favorite should be visible
      expect(useFavorites.getState().isFavorite('page-1', 'page')).toBe(true);

      // User favorites a drive
      await useFavorites.getState().addFavorite('drive-1', 'drive');
      expect(useFavorites.getState().isFavorite('drive-1', 'drive')).toBe(true);
    });
  });
});

describe.each([['classic', useFavorites], ['Imago', useRetainedFavorites]])('%s favorites changed while a read is under way', (_name, store) => {
  const kept = createMockFavorite();
  const added = createMockFavorite({ id: 'fav-2', page: { id: 'page-2', title: 'Second', type: 'DOCUMENT', driveId: 'drive-1', driveName: 'Test Drive' } });
  const answer = (favorites: FavoriteItem[]) => ({ ok: true, json: async () => ({ favorites }) }) as never;
  const slowRead = () => {
    let finish!: (favorites: FavoriteItem[]) => void;
    vi.mocked(fetchWithAuth).mockReturnValueOnce(new Promise((resolve) => { finish = (favorites) => resolve(answer(favorites)); }) as never);
    return { reading: store.getState().fetchFavorites(), finish };
  };

  beforeEach(() => {
    vi.resetAllMocks();
    store.setState({ favorites: [kept], pageIds: new Set(['page-123']), driveIds: new Set(), isLoading: false, isSynced: true });
  });

  it('should keep an added favorite when the older answer arrives, and read once more', async () => {
    const { reading, finish } = slowRead();
    vi.mocked(post).mockResolvedValue({} as never);
    vi.mocked(fetchWithAuth).mockResolvedValue(answer([kept, added]));
    const adding = store.getState().addFavorite('page-2');
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    await Promise.resolve();
    finish([kept]);
    await Promise.all([reading, adding]);
    expect(store.getState().isFavorite('page-2')).toBe(true);
    expect(store.getState()).toMatchObject({ favorites: [kept, added], isLoading: false });
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['removeFavorite', () => store.getState().removeFavorite('page-123')],
    ['removeFavoriteById', () => store.getState().removeFavoriteById('fav-1')],
  ])('should not bring back a favorite removed with %s, whether the older answer arrives before or after the removal is saved', async (_how, remove) => {
    for (const first of ['answer', 'removal']) {
      store.setState({ favorites: [kept], pageIds: new Set(['page-123']) });
      const { reading, finish } = slowRead();
      let saved!: () => void;
      vi.mocked(del).mockReturnValueOnce(new Promise<never>((resolve) => { saved = () => resolve(undefined as never); }));
      vi.mocked(fetchWithAuth).mockResolvedValue(answer([]));
      const removing = remove();
      if (first === 'answer') { finish([kept]); await reading; saved(); await removing; }
      else { saved(); await removing; finish([kept]); await reading; }
      expect(store.getState().favorites).toEqual([]);
      expect(store.getState().isFavorite('page-123')).toBe(false);
    }
  });

  it('should keep a favorite on screen while it is being added, although an older answer lacks it and no read follows', async () => {
    const { reading, finish } = slowRead();
    let saved!: () => void;
    vi.mocked(post).mockReturnValueOnce(new Promise<never>((resolve) => { saved = () => resolve(undefined as never); }));
    vi.mocked(fetchWithAuth).mockRejectedValue(new Error('offline'));
    const adding = store.getState().addFavorite('page-2');
    finish([kept]);
    await reading;
    expect(store.getState().isFavorite('page-2')).toBe(true);
    saved();
    await adding;
    expect(store.getState().isFavorite('page-2')).toBe(true);
  });

  it('should keep a removed favorite away when an older answer still has it and no read follows', async () => {
    const { reading, finish } = slowRead();
    let saved!: () => void;
    vi.mocked(del).mockReturnValueOnce(new Promise<never>((resolve) => { saved = () => resolve(undefined as never); }));
    vi.mocked(fetchWithAuth).mockRejectedValue(new Error('offline'));
    const removing = store.getState().removeFavorite('page-123');
    finish([kept]);
    await reading;
    expect(store.getState().isFavorite('page-123')).toBe(false);
    saved();
    await removing;
    expect(store.getState()).toMatchObject({ favorites: [], pageIds: new Set() });
  });

  it('should bring a favorite back once when it could not be removed, and show it in later answers', async () => {
    const { reading, finish } = slowRead();
    let refuse!: () => void;
    vi.mocked(del).mockReturnValueOnce(new Promise<never>((_resolve, reject) => { refuse = () => reject(new Error('offline')); }));
    const removing = store.getState().removeFavorite('page-123');
    finish([kept, added]);
    await reading;
    refuse();
    await expect(removing).rejects.toThrow('offline');
    expect(store.getState().favorites.map(({ id }) => id).sort()).toEqual(['fav-1', 'fav-2']);
    vi.mocked(fetchWithAuth).mockResolvedValue(answer([kept, added]));
    await store.getState().fetchFavorites();
    expect(store.getState().favorites).toEqual([kept, added]);
  });

  it('should take back only the failed ones when two are added while offline', async () => {
    vi.mocked(post).mockRejectedValue(new Error('offline'));
    vi.mocked(fetchWithAuth).mockRejectedValue(new Error('offline'));

    await Promise.allSettled([store.getState().addFavorite('page-2', 'page'), store.getState().addFavorite('page-3', 'page'), store.getState().addFavorite('drive-2', 'drive')]);

    expect([...store.getState().pageIds]).toEqual(['page-123']);
    expect([...store.getState().driveIds]).toEqual([]);
  });

  it('should keep a star that was already there when adding it again fails', async () => {
    vi.mocked(post).mockRejectedValue(new Error('offline'));
    vi.mocked(fetchWithAuth).mockRejectedValue(new Error('offline'));

    await expect(store.getState().addFavorite('page-123', 'page')).rejects.toThrow('offline');

    expect([...store.getState().pageIds]).toEqual(['page-123']);
  });

  it('should answer everyone who asks during a read with that one read', async () => {
    const { reading, finish } = slowRead();
    const second = store.getState().fetchFavorites();
    finish([kept]);
    await Promise.all([reading, second]);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });
});
