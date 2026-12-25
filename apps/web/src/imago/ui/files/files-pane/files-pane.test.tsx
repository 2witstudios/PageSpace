// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { click, mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { createInitialState } from '@/imago/ui/store/state';
import { setUiState, getUiState } from '@/imago/ui/store/store';
import { useUIStore } from '@/imago/retained/stores/useUIStore';
const drive = vi.hoisted(() => ({ permission: undefined as boolean | undefined, fetch: async () => {} }));
vi.mock('@/hooks/useDrive', () => ({ useDriveStore: <T,>(selector: (state: { drives: { id: string; canCreatePages?: boolean }[]; fetchDrives: () => Promise<void> }) => T) => selector({ drives: [{ id: 'd1', canCreatePages: drive.permission }], fetchDrives: drive.fetch }) }));
vi.mock('@/imago/retained/components/layout/left-sidebar/page-tree/PageTree', () => ({ default: ({ driveId, searchQuery, roomyRows }: { driveId: string; searchQuery: string; roomyRows?: boolean }) => <div data-retained-tree={driveId} data-filter={searchQuery} data-roomy={String(roomyRows)} /> }));
const pointer = vi.hoisted(() => ({ touch: false }));
vi.mock('@/hooks/useTouchDevice', () => ({ useTouchDevice: () => pointer.touch }));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: import('react').ReactNode }) => children }));
const { FilesPane } = await import('./files-pane');
beforeEach(() => { pointer.touch = false; drive.permission = undefined; setUiState(createInitialState()); useUIStore.getState().closeQuickCreate(); });
afterEach(unmountAll);
const show = () => mount(<FilesPane driveId="d1" createDriveId="d1" scope={null} selectedPageId="p1" variant="tree" title="Files" />);
it('mounts the retained tree in the existing list pane', () => {
  const container = show(); expect(container.querySelector('[data-retained-tree]')?.getAttribute('data-retained-tree')).toBe('d1');
});
it('a touch tablet gets the 44px page rows a phone has', () => {
  const desktop = show().querySelector('[data-retained-tree]')?.getAttribute('data-roomy');
  unmountAll();
  pointer.touch = true;
  const tablet = show().querySelector('[data-retained-tree]')?.getAttribute('data-roomy');
  expect([desktop, tablet]).toEqual(['false', 'true']);
});
it.each([undefined, false])('creation fails closed for permission %s', permission => {
  drive.permission = permission; const container = show(); expect((container.querySelector('[aria-label="New page"]') as HTMLButtonElement).disabled).toBe(true);
});
it('creation opens the retained type palette when the server permits it', () => {
  drive.permission = true; const container = show(); click(container.querySelector('[aria-label="New page"]')!); expect(useUIStore.getState().quickCreateOpen).toBe(true);
});
it('typing filters the retained tree', () => {
  const container = show(); typeInto(container.querySelector('input')!, 'Notes'); expect(container.querySelector('[data-retained-tree]')?.getAttribute('data-filter')).toBe('Notes');
});
it('Close sidebar collapses the files section through the per-section shell state', () => {
  const container = show(); click(container.querySelector('[aria-label="Close sidebar"]')!); expect(getUiState().resources.collapsedSections).toContain('files');
});

it('lists this drive’s favorites and recents above the pages (IMC-1.8)', async () => {
  const { createApiClient } = await import('@/imago/api/client');
  const { ImagoSWRProvider } = await import('@/imago/api/swr-provider');
  const { act } = await import('react');
  // A fixed midday clock: "2 hours ago" must land on the same calendar day whenever CI runs.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-12T12:00:00'));
  const now = Date.now();
  const bodies: Record<string, unknown> = {
    '/api/user/favorites': { favorites: [
      { id: 'f1', itemType: 'page', page: { id: 'plan', title: 'Q4 Launch Plan', type: 'DOCUMENT', driveId: 'd1' } },
      { id: 'f2', itemType: 'page', page: { id: 'other', title: 'Elsewhere', type: 'DOCUMENT', driveId: 'd2' } },
    ] },
    '/api/user/recents': { recents: [
      { id: 'ops', title: 'launch-ops', type: 'CHANNEL', driveId: 'd1', viewedAt: new Date(now - 2 * 3600_000).toISOString() },
    ] },
  };
  const client = createApiClient({
    fetch: async (input) => Response.json(bodies[new URL(input, 'http://x').pathname] ?? {}),
    navigate: () => {},
    location: () => ({ pathname: '/imago/d1/files' }),
    refreshSession: async () => false,
  });
  const container = mount(<ImagoSWRProvider client={client}><FilesPane driveId="d1" createDriveId="d1" scope={null} selectedPageId="plan" variant="tree" title="Files" /></ImagoSWRProvider>);
  await act(() => vi.waitFor(() => { if (!container.textContent?.includes('#launch-ops')) throw new Error('not loaded: ' + container.textContent); }, { timeout: 1000 }));
  // The group labels fold their groups; the head's scope switch opens a menu instead.
  const groups = [...container.querySelectorAll('button[aria-expanded]:not([aria-haspopup])')].map((button) => button.textContent);
  const rows = [...container.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('aria-current')]);
  expect(groups).toEqual(['Favorites', 'Recents', 'Pages']);
  expect(rows).toEqual([['Q4 Launch Plan', 'page'], ['#launch-ops2h', null]]);
  expect(container.querySelector('input')?.getAttribute('placeholder')).toBe('Search pages');
  vi.useRealTimers();
});
it.each([['d1', '/dm/c1?scope=drive%3Ad1'], [null, '/dm/c1']])('lists a favorited DM in the user’s order, opening it and unfavoriting it from its menu (drive %s)', async (driveId, href) => {
  const { createApiClient } = await import('@/imago/api/client');
  const { ImagoSWRProvider } = await import('@/imago/api/swr-provider');
  const { fireEvent, render, screen, cleanup, waitFor } = await import('@testing-library/react');
  const page = (id: string, title: string) => ({ id: `f-${id}`, itemType: 'page', page: { id, title, type: 'DOCUMENT', driveId: 'd1' } });
  let favorites: object[] = [
    page('plan', 'Plan'),
    { id: 'f-dm', itemType: 'dm', dm: { id: 'c1', userId: 'u1', name: 'Dana', avatarUrl: '/dana.png', accountType: 'human' } },
    page('notes', 'Notes'),
  ];
  const client = createApiClient({
    fetch: async (input, init) => {
      const path = new URL(String(input), 'http://x').pathname;
      if (init?.method === 'DELETE' && path === '/api/user/favorites/f-dm') favorites = favorites.filter((favorite) => !('dm' in favorite));
      return Response.json(path === '/api/user/favorites' ? { favorites } : path === '/api/auth/csrf' ? { csrfToken: 't' } : {});
    },
    navigate: () => {},
    location: () => ({ pathname: '/imago/d1/files' }),
    refreshSession: async () => false,
  });
  render(<ImagoSWRProvider client={client}><FilesPane driveId={driveId} createDriveId="d1" scope={null} selectedPageId={null} variant="tree" title="Files" /></ImagoSWRProvider>);
  try {
    const dana = await screen.findByRole('link', { name: 'Dana' });
    const names = () => [...screen.getByRole('group', { name: 'Favorites' }).querySelectorAll('a')].map((link) => link.getAttribute('aria-label') ?? link.textContent);
    expect(names()).toEqual(['Plan', 'Dana', 'Notes']);
    expect(dana.getAttribute('href')).toBe(href);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Dana' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Unfavorite' }));
    await waitFor(() => expect(names()).toEqual(['Plan', 'Notes']));
  } finally {
    cleanup();
  }
});
it('switched to All drives, lists every drive’s favorites and recents, then every drive’s pages, found by one search', async () => {
  const { createApiClient } = await import('@/imago/api/client');
  const { ImagoSWRProvider } = await import('@/imago/api/swr-provider');
  const { act } = await import('react');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-12T12:00:00'));
  const now = Date.now();
  const bodies: Record<string, unknown> = {
    '/api/user/favorites': { favorites: [
      { id: 'f1', itemType: 'page', page: { id: 'plan', title: 'Q4 Launch Plan', type: 'DOCUMENT', driveId: 'd1' } },
      { id: 'f2', itemType: 'page', page: { id: 'other', title: 'Elsewhere', type: 'DOCUMENT', driveId: 'd2' } },
    ] },
    '/api/user/recents': { recents: [
      { id: 'ops', title: 'launch-ops', type: 'CHANNEL', driveId: 'd2', viewedAt: new Date(now - 2 * 3600_000).toISOString() },
    ] },
    '/api/drives': [
      { id: 'd1', name: 'Studio', kind: 'STANDARD' },
      { id: 'd2', name: 'Ops', kind: 'STANDARD' },
    ],
    '/api/mentions/search': [{ id: 'notes', type: 'page', label: 'Stage notes', data: { pageType: 'DOCUMENT', driveId: 'd2' } }],
  };
  const asked: string[] = [];
  drive.permission = true;
  const client = createApiClient({
    fetch: async (input) => {
      asked.push(String(input));
      return Response.json(bodies[new URL(input, 'http://x').pathname] ?? {});
    },
    navigate: () => {},
    location: () => ({ pathname: '/imago/d1/files' }),
    refreshSession: async () => false,
  });
  const container = mount(<ImagoSWRProvider client={client}><FilesPane driveId={null} createDriveId="d1" scope={null} selectedPageId={null} variant="tree" title="Files" /></ImagoSWRProvider>);
  // Each try in an act of its own: an update made inside one long act lands only when it ends.
  const waitFor = async (ready: () => boolean) => {
    for (let tries = 0; tries < 100 && !ready(); tries += 1) await act(() => new Promise<void>((resolve) => { setTimeout(resolve, 10); }));
    expect(ready()).toBe(true);
  };
  const row = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((button) => button.textContent?.endsWith(name));
  await waitFor(() => container.textContent?.includes('#launch-ops') === true && row('Studio') !== undefined);
  const pages = () => [...container.querySelectorAll('a[href*="/files/"]')].map((link) => [link.textContent, link.getAttribute('href')]);
  const trees = () => [...container.querySelectorAll('[data-retained-tree]')].map((tree) => tree.getAttribute('data-retained-tree'));
  expect(pages()).toEqual([['Q4 Launch PlanStudio', '/d1/files/plan?scope=all'], ['ElsewhereOps', '/d2/files/other?scope=all'], ['#launch-opsOps · 2h', '/d2/files/ops?scope=all']]);
  // No drive's tree is asked for until its row is opened, and opening a second leaves the first.
  expect(trees()).toEqual([]);
  click(row('Studio')!);
  click(row('Ops')!);
  expect(trees()).toEqual(['d2', 'd1']);
  // New page on a drive's row makes it there.
  click(container.querySelector('[aria-label="New page in Studio"]')!);
  expect([useUIStore.getState().quickCreateOpen, useUIStore.getState().quickCreateDriveId]).toEqual([true, 'd1']);
  expect(container.querySelector('input')?.getAttribute('placeholder')).toBe('Search pages in all drives');
  typeInto(container.querySelector('input')!, 'notes');
  await waitFor(() => container.textContent?.includes('Stage notes') === true);
  expect(pages()).toEqual([['Stage notesOps', '/d2/files/notes?scope=all']]);
  expect(asked.at(-1)).toBe('/api/mentions/search?q=notes&types=page%2Cuser&crossDrive=true');
  expect(row('Ops')).toBeUndefined();
  typeInto(container.querySelector('input')!, 'stu');
  expect([row('Studio') !== undefined, row('Ops')]).toEqual([true, undefined]);
  vi.useRealTimers();
});
