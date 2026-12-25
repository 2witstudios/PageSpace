// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TreePage } from '@/hooks/usePageTree';
import PageTree from '@/imago/retained/components/layout/left-sidebar/page-tree/PageTree';

vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ driveId: 'drive-1' }),
}));
vi.mock('@/imago/retained/hooks/usePageTreeSocket', () => ({
  usePageTreeSocket: (driveId: string) => ({
    tree: [{ id: `page-of-${driveId}`, title: 'Roadmap', type: 'DOCUMENT', position: 1, children: [], parentId: null }] as unknown as TreePage[],
    isLoading: false,
    mutate: vi.fn(),
  }),
}));
vi.mock('@/imago/retained/hooks/useFileDrop', () => ({
  useFileDrop: () => ({ isUploading: false, uploadProgress: 0, handleFileDrop: vi.fn() }),
}));
vi.mock('@/imago/retained/hooks/useFavorites', () => ({
  useFavorites: () => ({ addFavorite: vi.fn(), removeFavorite: vi.fn(), isFavorite: () => false }),
}));
vi.mock('@/imago/retained/components/common/PageViewers', () => ({ PageViewersInline: () => null }));

afterEach(cleanup);

describe('PageTree of a drive the address does not name (All drives)', () => {
  it('links its rows to pages in its own drive', () => {
    render(<PageTree driveId="drive-2" nested />);
    expect(screen.getByRole('link', { name: 'Roadmap' }).getAttribute('href')).toMatch(/\/drive-2\/files\/page-of-drive-2$/);
  });
});
