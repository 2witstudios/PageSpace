// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { click, mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { createInitialState } from '@/imago/ui/store/state';
import { setUiState, getUiState } from '@/imago/ui/store/store';
import { useUIStore } from '@/imago/retained/stores/useUIStore';
const drive = vi.hoisted(() => ({ permission: undefined as boolean | undefined, fetch: async () => {} }));
vi.mock('@/imago/retained/hooks/useDrive', () => ({ useDriveStore: <T,>(selector: (state: { drives: { id: string; canCreatePages?: boolean }[]; fetchDrives: () => Promise<void> }) => T) => selector({ drives: [{ id: 'd1', canCreatePages: drive.permission }], fetchDrives: drive.fetch }) }));
vi.mock('@/imago/retained/components/layout/left-sidebar/page-tree/PageTree', () => ({ default: ({ driveId, searchQuery, roomyRows }: { driveId: string; searchQuery: string; roomyRows?: boolean }) => <div data-retained-tree={driveId} data-filter={searchQuery} data-roomy={String(roomyRows)} /> }));
const pointer = vi.hoisted(() => ({ touch: false }));
vi.mock('@/imago/retained/hooks/useTouchDevice', () => ({ useTouchDevice: () => pointer.touch }));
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
  await act(() => vi.waitFor(() => { if (!container.textContent?.includes('#launch-ops')) throw new Error('not loaded'); }, { timeout: 1000 }));
  // The group labels fold their groups; the head's scope switch opens a menu instead.
  const groups = [...container.querySelectorAll('button[aria-expanded]:not([aria-haspopup])')].map((button) => button.textContent);
  const rows = [...container.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('aria-current')]);
  expect(groups).toEqual(['Favorites', 'Recents', 'Pages']);
  expect(rows).toEqual([['Q4 Launch Plan', 'page'], ['#launch-ops2h', null]]);
  expect(container.querySelector('input')?.getAttribute('placeholder')).toBe('Search pages');
  vi.useRealTimers();
});
it('switched to All drives, lists every drive’s favorites and recents, then the drives to pick from', async () => {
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
  };
  const client = createApiClient({
    fetch: async (input) => Response.json(bodies[new URL(input, 'http://x').pathname] ?? {}),
    navigate: () => {},
    location: () => ({ pathname: '/imago/d1/files' }),
    refreshSession: async () => false,
  });
  const container = mount(<ImagoSWRProvider client={client}><FilesPane driveId={null} createDriveId="d1" scope={null} selectedPageId={null} variant="tree" title="Files" /></ImagoSWRProvider>);
  await act(() => vi.waitFor(() => { if (!container.textContent?.includes('#launch-ops') || !container.querySelector('a[href="/d2/files"]')) throw new Error('not loaded'); }, { timeout: 1000 }));
  const groups = [...container.querySelectorAll('button[aria-expanded]:not([aria-haspopup])')].map((button) => button.textContent);
  const pages = [...container.querySelectorAll('a[href*="/files/"]')].map((link) => [link.textContent, link.getAttribute('href')]);
  const drives = () => [...container.querySelectorAll('a[href$="/files"]')].map((link) => link.getAttribute('href'));
  const listed = drives();
  typeInto(container.querySelector('input')!, 'stu');
  expect(groups).toEqual(['Favorites', 'Recents', 'Drives']);
  expect(pages).toEqual([['Q4 Launch PlanStudio', '/d1/files/plan?scope=all'], ['ElsewhereOps', '/d2/files/other?scope=all'], ['#launch-opsOps · 2h', '/d2/files/ops?scope=all']]);
  expect(listed).toEqual(['/d2/files', '/d1/files']);
  expect(drives()).toEqual(['/d1/files']);
  expect(container.querySelector('[data-retained-tree]')).toBeNull();
  expect(container.querySelector('input')?.getAttribute('placeholder')).toBe('Search drives');
  vi.useRealTimers();
});
