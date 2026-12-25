// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TreePage } from '@/hooks/usePageTree';
import { PageTreeItem, type PageTreeItemProps } from '@/imago/retained/components/layout/left-sidebar/page-tree/PageTreeItem';

// The real permissions dialog and hook; only what they ask is counted.
const asked = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('@/lib/auth/auth-fetch', async (original) => ({
  ...(await original<typeof import('@/lib/auth/auth-fetch')>()),
  fetchWithAuth: async (url: string) => { asked.urls.push(url); return Response.json({}); },
}));
vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1' }, isAuthenticated: true }) }));
vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useParams: () => ({ driveId: 'drive-1' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/hooks/usePageTree', () => ({ usePageTree: () => ({ tree: [] }) }));
vi.mock('@/imago/retained/hooks/useFavorites', () => ({
  useFavorites: () => ({ addFavorite: vi.fn(), removeFavorite: vi.fn(), isFavorite: () => false }),
}));
vi.mock('@/imago/retained/components/common/PageViewers', () => ({ PageViewersInline: () => null }));

const props = (at: number): PageTreeItemProps => ({
  item: { id: `page-${at}`, title: `Page ${at}`, type: 'DOCUMENT', position: at, children: [], parentId: null } as unknown as TreePage,
  driveId: 'drive-1',
  depth: 0,
  isActive: false,
  isOver: false,
  dropPosition: null,
  projected: null,
  handleProps: { ref: () => undefined, listeners: undefined, attributes: {} as PageTreeItemProps['handleProps']['attributes'] },
  wrapperProps: { ref: () => undefined, style: {} },
  isExpanded: false,
  onToggleExpand: () => undefined,
  onOpenCreateDialog: () => undefined,
  mutate: () => undefined,
});

const checks = () => asked.urls.filter((url) => url.endsWith('/permissions/check'));

beforeEach(() => { asked.urls = []; });
afterEach(cleanup);

describe('a page list’s requests', () => {
  it('asks for no permissions for 30 rows, and for one page’s when its permissions are opened', async () => {
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        {Array.from({ length: 30 }, (_, at) => <PageTreeItem key={at} {...props(at)} />)}
      </SWRConfig>,
    );
    await act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
    expect(checks()).toEqual([]);

    act(() => { fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Page 7' }), { key: 'Enter' }); });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Permissions' }));
    await waitFor(() => expect(checks()).toEqual(['/api/pages/page-7/permissions/check']));
  });
});
