import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, post: vi.fn(), del: vi.fn() }));
vi.mock('@/hooks/usePageTree', () => ({ usePageTree: () => ({ tree: [], isLoading: false, mutate: vi.fn() }) }));

import { useFavorites } from '@/hooks/useFavorites';
import { runPersonChange } from '@/lib/auth/session-end';
import { FilesFinderContent } from '../FilesFinderContent';

const answerFavorites = (favorites: unknown[]) =>
  fetchWithAuth.mockImplementation(async (url: string) => ({ ok: true, json: async () => (url.includes('/favorites') ? { favorites } : []) }));

describe('FilesFinderContent', () => {
  beforeEach(() => useFavorites.setState({ favorites: [], isSynced: false, isLoading: false }));

  it("given another person signs in while the sidebar is closed, should read their favorites for the items' menus", async () => {
    const favorite = { id: 'f1', itemType: 'page', page: { id: 'p1', title: 'Plans', type: 'DOCUMENT', driveId: 'd1', driveName: 'Drive' } };
    answerFavorites([]);
    render(<FilesFinderContent driveId="d1" currentPageId={null} />);
    await waitFor(() => expect(useFavorites.getState().isSynced).toBe(true));

    answerFavorites([favorite]);
    runPersonChange();

    await waitFor(() => expect(useFavorites.getState().isFavorite('p1', 'page')).toBe(true));
  });
});
