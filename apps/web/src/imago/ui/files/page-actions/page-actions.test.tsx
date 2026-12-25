// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PageToolsMenu } from '../page-tools/page-tools';
import { useDriveStore } from '@/hooks/useDrive';

const state = vi.hoisted(() => ({
  client: { apiFetch: vi.fn(), apiStream: vi.fn() },
  page: { title: 'Q4 Launch Plan', type: 'DOCUMENT', isPrivate: false, parentId: 'launch', driveId: 'd1' } as Record<string, unknown> | undefined,
  favorites: undefined as unknown,
  toast: { loading: vi.fn(() => 'id'), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/imago/api/swr-provider', () => ({ useApiClient: () => state.client }));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: unknown }) => children }));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('swr', () => ({
  default: (key: string) => ({ data: key === '/api/user/favorites' ? state.favorites : undefined }),
  useSWRConfig: () => ({ mutate: vi.fn() }),
}));
vi.mock('../page-object/page-object', () => ({ usePage: () => ({ data: state.page }), pageKey: (id: string) => `/api/pages/${id}` }));

import { PageActionsMenu, exportStem, menuPageOf } from './page-actions';

const openMenu = (onDialog = vi.fn(), tools?: PageToolsMenu) => {
  render(
    <PageActionsMenu
      driveId="d1"
      pageId="plan"
      onDialog={onDialog}
      tools={tools}
      trigger={<button type="button" aria-label="Page actions">…</button>}
    />,
  );
  const trigger = screen.getByRole('button', { name: 'Page actions' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return { onDialog };
};

/** The head's tools, as usePageTools hands them to the menu. */
const toolsOf = (overrides: Partial<PageToolsMenu> = {}): PageToolsMenu => ({
  publish: null,
  publishing: false,
  contentMode: 'html',
  converting: false,
  onOpen: vi.fn(),
  run: vi.fn(),
  ...overrides,
});

/** Labels of the menu items in a menu, submenu triggers included. */
const labelsIn = (name: string) => within(screen.getByRole('menu', { name })).getAllByRole('menuitem').map((item) => item.textContent);

/** No modal layer is left holding the page: the body takes clicks again. */
const bodyTakesClicks = () => expect(document.body.style.pointerEvents).not.toBe('none');

afterEach(() => {
  cleanup();
  state.page = { title: 'Q4 Launch Plan', type: 'DOCUMENT', isPrivate: false, parentId: 'launch', driveId: 'd1' };
  state.favorites = undefined;
  useDriveStore.setState({ drives: [] });
  vi.clearAllMocks();
});

describe('PageActionsMenu (IMC-9.3)', () => {
  it('leaves Open in new tab out in the native app, where a new tab is Safari without the session', () => {
    (window as Window & { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    try {
      openMenu();
      const menu = screen.getByRole('menu', { name: 'Page actions for Q4 Launch Plan' });
      const items = within(menu).getAllByRole('menuitem').map((item) => item.textContent);
      expect(items.slice(0, 2)).toEqual(['Copy page link', 'Add child page']);
    } finally {
      delete (window as Window & { Capacitor?: unknown }).Capacitor;
    }
  });

  it('is closed until its trigger opens it', () => {
    render(<PageActionsMenu driveId="d1" pageId="plan" trigger={<button type="button">…</button>} onDialog={vi.fn()} />);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens a menu named for the page with the row actions and Export, and no page tools without them', () => {
    openMenu();
    const menu = screen.getByRole('menu', { name: 'Page actions for Q4 Launch Plan' });
    const items = within(menu).getAllByRole('menuitem').map((item) => item.textContent);
    expect(items).toEqual([
      'Open in new tab',
      'Copy page link',
      'Add child page',
      'Rename',
      'Share',
      'Favorite',
      'Protect page',
      'Permissions',
      'Export',
      'Select multiple',
      'Move to...',
      'Copy to...',
      'Trash',
    ]);
  });

  it('shows Unfavorite and Unprotect page for a favorited, protected page', () => {
    state.page = { ...state.page, isPrivate: true };
    state.favorites = { favorites: [{ id: 'row', itemType: 'page', page: { id: 'plan', title: 'Q4 Launch Plan', type: 'DOCUMENT', driveId: 'd1' } }] };
    openMenu();
    const menu = screen.getByRole('menu');
    expect(within(menu).getByText('Unfavorite')).toBeTruthy();
    expect(within(menu).getByText('Unprotect page')).toBeTruthy();
  });

  it('offers Set as site front page only to a viewer who can manage the drive', () => {
    useDriveStore.setState({ drives: [{ id: 'd1', isOwned: true, homePageId: null } as never] });
    openMenu();
    expect(screen.getByRole('menuitem', { name: 'Set as site front page' })).toBeTruthy();
  });

  it.each([['a Home drive', { kind: 'HOME' }], ['a drive that cannot publish', { canPublish: false }]])('hides it in %s, which has no site', (_name, drive) => {
    useDriveStore.setState({ drives: [{ id: 'd1', isOwned: true, homePageId: null, ...drive } as never] });
    openMenu();
    expect(screen.queryByRole('menuitem', { name: 'Set as site front page' })).toBeNull();
  });

  it('hides home page from a member', () => {
    useDriveStore.setState({ drives: [{ id: 'd1', isOwned: false, role: 'MEMBER' } as never] });
    openMenu();
    expect(screen.queryByRole('menuitem', { name: 'Set as site front page' })).toBeNull();
  });

  it('hands a dialog item to the page container once the menu has closed', async () => {
    const { onDialog } = openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    await waitFor(() => expect(onDialog).toHaveBeenCalledWith('rename'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('offers no dialog items without a dialog host', () => {
    render(<PageActionsMenu driveId="d1" pageId="plan" trigger={<button type="button" aria-label="Page actions">…</button>} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Page actions' }), { key: 'Enter' });
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Select multiple' })).toBeTruthy();
  });
});

describe('PageActionsMenu Export and Print (IMC-9.3)', () => {
  it('opens an Export submenu of the document formats, and Print after it on the head', () => {
    openMenu(vi.fn(), toolsOf());
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Export' }), { key: 'Enter' });
    const submenu = screen.getByRole('menu', { name: 'Export' });
    expect(within(submenu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Export as DOCX',
      'Export as Markdown',
    ]);
    expect(screen.getByRole('menuitem', { name: 'Print' })).toBeTruthy();
  });

  it('downloads the export the chosen format names', async () => {
    state.client.apiStream.mockResolvedValue({ blob: async () => new Blob(['x']) });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    openMenu();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Export' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export as Markdown' }));
    await vi.waitFor(() => expect(state.client.apiStream).toHaveBeenCalledWith('/api/pages/plan/export/markdown'));
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Exported as Markdown', { id: 'id' }));
  });
});

describe('PageActionsMenu failures and gaps (IMC-9.3)', () => {
  it('Protect page says when the page is still published', async () => {
    state.client.apiFetch.mockResolvedValue({ id: 'plan', stillPublished: [{ pageId: 'plan', title: 'Q4 Launch Plan', canUnpublish: true }] });
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Protect page' }));
    await vi.waitFor(() => expect(state.toast.warning).toHaveBeenCalledWith('“Q4 Launch Plan” is private, but still published.', expect.anything()));
  });

  it('toasts a failed export instead of throwing', async () => {
    state.client.apiStream.mockRejectedValue(new Error('boom'));
    openMenu();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Export' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export as DOCX' }));
    await vi.waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Failed to export as DOCX', { id: 'id' }));
  });

  it('prints the page from the Print item', () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    openMenu(vi.fn(), toolsOf());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Print' }));
    expect(print).toHaveBeenCalled();
  });

  it('renders nothing while the page has not loaded', () => {
    state.page = undefined;
    openMenu();
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('menuPageOf / exportStem', () => {
  it('rejects a body that is not a page the menu knows', () => {
    expect(menuPageOf(null)).toBeNull();
    expect(menuPageOf('page')).toBeNull();
    expect(menuPageOf({ title: 'T' })).toBeNull();
    expect(menuPageOf({ title: 'T', type: 'NOT_A_TYPE' })).toBeNull();
  });

  it('reads privacy and parent defensively', () => {
    expect(menuPageOf({ title: 'T', type: 'DOCUMENT' })).toEqual({ title: 'T', type: 'DOCUMENT', isPrivate: false, parentId: null });
  });

  it('falls back to "download" when a title has nothing a file name can keep', () => {
    expect(exportStem('***')).toBe('download');
    expect(exportStem('Q4 Launch: Plan!')).toBe('q4-launch-plan');
  });
});

describe('PageActionsMenu on the page head: one menu with the page tools', () => {
  it('loads the publish status when it opens, not before', () => {
    const tools = toolsOf();
    render(<PageActionsMenu driveId="d1" pageId="plan" onDialog={vi.fn()} tools={tools} trigger={<button type="button" aria-label="Page actions">…</button>} />);
    expect(tools.onOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Page actions' }), { key: 'Enter' });
    expect(tools.onOpen).toHaveBeenCalledTimes(1);
  });

  it('puts the page group between navigation and the tree group for a document', () => {
    openMenu(vi.fn(), toolsOf({ publish: { kind: 'unpublished' } }));
    expect(labelsIn('Page actions for Q4 Launch Plan')).toEqual([
      'Open in new tab',
      'Copy page link',
      'Add child page',
      'Rename',
      'Favorite',
      'Protect page',
      'Permissions',
      'Version history',
      'Publish to web',
      'Format',
      'Export',
      'Print',
      'Select multiple',
      'Move to...',
      'Copy to...',
      'Trash',
    ]);
  });

  it.each([
    ['SHEET', ['Version history', 'Export', 'Print']],
    ['TASK_LIST', ['Version history']],
    ['CANVAS', ['Version history']],
  ])('gives a %s head its page tools', (type, expected) => {
    state.page = { ...state.page, type };
    openMenu(vi.fn(), toolsOf());
    const labels = labelsIn('Page actions for Q4 Launch Plan');
    expect(labels.slice(labels.indexOf('Permissions') + 1, labels.indexOf('Select multiple'))).toEqual(expected);
  });

  it('shows no Publish while the status loads', () => {
    openMenu(vi.fn(), toolsOf({ publish: null }));
    expect(screen.queryByRole('menuitem', { name: 'Publish to web' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Published' })).toBeNull();
    expect(screen.queryByText(/Loading/)).toBeNull();
  });

  it('opens Version history only once the menu has left the document', async () => {
    const seen: boolean[] = [];
    const tools = toolsOf({ run: vi.fn(() => { seen.push(screen.queryByRole('menu') !== null); }) });
    openMenu(vi.fn(), tools);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Version history' }));
    await waitFor(() => expect(tools.run).toHaveBeenCalledWith({ kind: 'history' }));
    expect(seen).toEqual([false]);
    bodyTakesClicks();
  });

  it('publishes an unpublished page at once', () => {
    const tools = toolsOf({ publish: { kind: 'unpublished' } });
    openMenu(vi.fn(), tools);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Publish to web' }));
    expect(tools.run).toHaveBeenCalledWith({ kind: 'publish' });
  });

  it('says beside Publish that a private page becomes public', () => {
    openMenu(vi.fn(), toolsOf({ publish: { kind: 'unpublished', isPrivate: true } }));
    expect(screen.getByRole('menuitem', { name: /Publish to web/ }).textContent).toContain('Private in this drive. Publishing makes it public on the web.');
  });

  it('disables Publish to web while a publish is out', () => {
    openMenu(vi.fn(), toolsOf({ publish: { kind: 'unpublished' }, publishing: true }));
    expect(screen.getByRole('menuitem', { name: 'Publish to web' }).getAttribute('aria-disabled')).toBe('true');
  });

  const openPublished = (tools: PageToolsMenu) => {
    openMenu(vi.fn(), tools);
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Published' }), { key: 'Enter' });
    return screen.getByRole('menu', { name: 'Published' });
  };

  it('opens a Published submenu with the published page, its link and Unpublish', () => {
    const submenu = openPublished(toolsOf({ publish: { kind: 'published', url: 'https://pub.example/plan', stale: false } }));
    expect(within(submenu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Open published page',
      'Copy link',
      'Publish settings…',
      'Unpublish',
    ]);
    const open = within(submenu).getByRole('menuitem', { name: 'Open published page' });
    expect(open.getAttribute('href')).toBe('https://pub.example/plan');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(within(submenu).getByRole('menuitem', { name: 'Unpublish' }).getAttribute('data-variant')).toBe('destructive');
  });

  it.each([
    ['Copy link', 'copy-link'],
    ['Publish changes', 'publish-changes'],
    ['Unpublish', 'unpublish'],
  ])('runs %s from the Published submenu', (name, kind) => {
    const tools = toolsOf({ publish: { kind: 'published', url: 'https://pub.example/plan', stale: true } });
    const submenu = openPublished(tools);
    fireEvent.click(within(submenu).getByRole('menuitem', { name }));
    expect(tools.run).toHaveBeenCalledWith({ kind });
  });

  it('opens Publish settings only once the menu has left the document', async () => {
    const seen: boolean[] = [];
    const tools = toolsOf({
      publish: { kind: 'published', url: 'https://pub.example/plan', stale: false },
      run: vi.fn(() => { seen.push(screen.queryByRole('menu') !== null); }),
    });
    const submenu = openPublished(tools);
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Publish settings…' }));
    await waitFor(() => expect(tools.run).toHaveBeenCalledWith({ kind: 'publish-settings' }));
    expect(seen).toEqual([false]);
    bodyTakesClicks();
  });

  it('checks the current format and converts once the menu has closed', async () => {
    const seen: boolean[] = [];
    const tools = toolsOf({ run: vi.fn(() => { seen.push(screen.queryByRole('menu') !== null); }) });
    openMenu(vi.fn(), tools);
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Format' }), { key: 'Enter' });
    const submenu = screen.getByRole('menu', { name: 'Format' });
    expect(within(submenu).getByRole('menuitemradio', { name: 'Rich text' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(submenu).getByRole('menuitemradio', { name: 'Markdown' }));
    await waitFor(() => expect(tools.run).toHaveBeenCalledWith({ kind: 'format', mode: 'markdown' }));
    expect(seen).toEqual([false]);
    bodyTakesClicks();
  });

  it('disables the formats while a conversion is out', () => {
    openMenu(vi.fn(), toolsOf({ converting: true }));
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Format' }), { key: 'Enter' });
    expect(screen.getByRole('menuitemradio', { name: 'Markdown' }).getAttribute('aria-disabled')).toBe('true');
  });
});

describe('PageActionsMenu on a row (IMX-6.3)', () => {
  it('gives a row with tools Version history and Publish, but not Format or Print', () => {
    render(
      <PageActionsMenu
        driveId="d1"
        pageId="plan"
        onDialog={vi.fn()}
        surface="row"
        tools={toolsOf({ publish: { kind: 'unpublished' } })}
        trigger={<button type="button" aria-label="Page actions">…</button>}
      />,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Page actions' }), { key: 'Enter' });
    const labels = labelsIn('Page actions for Q4 Launch Plan');
    expect(labels).toContain('Version history');
    expect(labels).toContain('Publish to web');
    expect(labels).toContain('Share');
    expect(labels).not.toContain('Format');
    expect(labels).not.toContain('Print');
  });

  it('copies the page\'s own address', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy page link' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/d/d1/files/plan`));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Link copied.'));
  });

  it('draws its own ⋯ when given no trigger', () => {
    render(<PageActionsMenu driveId="d1" pageId="plan" triggerLabel="Actions for Plan" onDialog={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Plan' }), { key: 'Enter' });
    expect(screen.getByRole('menu', { name: 'Page actions for Q4 Launch Plan' })).toBeTruthy();
  });
});
