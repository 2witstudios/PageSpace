// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { usePublishStatusStore } from '@/imago/retained/stores/usePublishStatusStore';
import { useDocumentManagerStore } from '@/imago/retained/stores/useDocumentManagerStore';

type PublishBody = { published: boolean; url?: string; available: boolean; canEdit: boolean; isStale?: boolean };

const state = vi.hoisted(() => ({
  page: { id: 'plan', title: 'Q4 Launch Plan', type: 'DOCUMENT', isPrivate: false, parentId: null, driveId: 'd1', contentMode: 'html' } as Record<string, unknown>,
  publish: { published: false, available: true, canEdit: true } as PublishBody,
  calls: [] as { url: string; method: string; body?: unknown }[],
  toast: Object.assign(vi.fn(), { loading: vi.fn(() => 'id'), success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  mutate: vi.fn(async () => undefined),
  headRenders: 0,
  trail: undefined as { id: string; title: string }[] | undefined,
}));

vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('swr', () => ({ default: () => ({ data: undefined }), useSWRConfig: () => ({ mutate: state.mutate }) }));
vi.mock('@/imago/api/swr-provider', () => ({ useApiClient: () => ({ apiFetch: vi.fn(), apiStream: vi.fn() }) }));
vi.mock('../page-object/page-object', () => ({ usePage: () => ({ data: state.page }), pageKey: (id: string) => `/api/pages/${id}` }));
vi.mock('../../tasks/use-tasks/use-tasks', () => ({ usePageTrail: () => ({ trail: state.trail }) }));
vi.mock('@/imago/retained/hooks/usePagePresence', () => ({ usePagePresence: () => {} }));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => ({ id: 'socket-1' }) }));
// PageViewers renders on every PageHead render (it is not memoized): it counts the head's renders.
vi.mock('@/imago/retained/components/common/PageViewers', () => ({
  PageViewers: () => {
    state.headRenders += 1;
    return null;
  },
}));
vi.mock('@/imago/retained/components/layout/middle-content/content-header/page-settings/ShareDialog', () => ({ ShareDialog: () => <button type="button">Share</button> }));
vi.mock('./page-head-dialogs', () => ({ PageHeadDialogs: () => null, openAddChild: vi.fn() }));
vi.mock('@/imago/retained/components/layout/right-sidebar/ai-assistant/SidebarActivityTab', () => ({ default: () => <p>Activity for the page</p> }));
vi.mock('@/imago/retained/components/layout/middle-content/content-header/PublishSettingsFields', () => ({ PublishSettingsFields: () => <p>Fields</p> }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({
  fetchWithAuth: vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    state.calls.push({ url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    if (url.endsWith('/publish') && method === 'GET') return Response.json(state.publish);
    if (url.endsWith('/publish') && method === 'POST') return Response.json({ published: true, url: 'https://pub.example/plan', available: true });
    if (url.endsWith('/publish') && method === 'DELETE') return Response.json({});
    if (url.endsWith('/convert-content-mode')) return Response.json({ content: '# Plan', contentRevision: 2, contentMode: 'markdown' });
    return Response.json({});
  }),
}));

import { PageHead } from './page-head';

HTMLElement.prototype.scrollIntoView ??= () => {};

const head = () =>
  render(<PageHead pageId="plan" leading={null} trailing={<button type="button">Close page</button>} />);

const openMenu = () => {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Page actions' }), { key: 'Enter' });
  return screen.getByRole('menu', { name: 'Page actions for Q4 Launch Plan' });
};

/** No modal layer is left holding the page: the body takes clicks again. */
const bodyTakesClicks = () => expect(document.body.style.pointerEvents).not.toBe('none');

const callsTo = (suffix: string, method: string) => state.calls.filter((call) => call.url.endsWith(suffix) && call.method === method);

beforeEach(() => {
  usePublishStatusStore.setState({ statuses: new Map(), inFlight: new Map(), generations: new Map() });
  useDocumentManagerStore.setState({ documents: new Map(), activeDocumentId: null, savingDocuments: new Set(), conflicts: new Map(), resolvingConflicts: new Set() });
});

afterEach(() => {
  cleanup();
  state.page = { id: 'plan', title: 'Q4 Launch Plan', type: 'DOCUMENT', isPrivate: false, parentId: null, driveId: 'd1', contentMode: 'html' };
  state.publish = { published: false, available: true, canEdit: true };
  state.calls = [];
  state.headRenders = 0;
  state.trail = undefined;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('PageHead path (IMX-6.11)', () => {
  it('links each parent to its page and leaves the page itself as text', () => {
    state.trail = [{ id: 'launch', title: 'Launch' }, { id: 'plan', title: 'Q4 Launch Plan' }];
    head();
    const path = screen.getByRole('list', { name: 'Path' });
    expect(within(path).getByRole('link', { name: 'Launch' }).getAttribute('href')).toBe('/d1/files/launch');
    expect(within(path).queryByRole('link', { name: 'Q4 Launch Plan' })).toBeNull();
    expect(within(path).getByText('Q4 Launch Plan').getAttribute('aria-current')).toBe('page');
  });
});

describe('PageHead: one "…" for every page type', () => {
  it.each(['DOCUMENT', 'SHEET', 'TASK_LIST', 'CANVAS'])('a %s head has one Page actions button and no Page tools', (type) => {
    state.page = { ...state.page, type };
    const { container } = head();
    expect(container.querySelector('summary[aria-label="Page tools"]')).toBeNull();
    expect(container.querySelectorAll('[aria-label="Page tools"]')).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: 'Page actions' })).toHaveLength(1);
  });

  it('loads the publish status only when the menu opens', async () => {
    head();
    expect(callsTo('/publish', 'GET')).toHaveLength(0);
    openMenu();
    await waitFor(() => expect(callsTo('/publish', 'GET')).toHaveLength(1));
  });

  it('never asks a canvas for its publish status: its strip publishes it', async () => {
    state.page = { ...state.page, type: 'CANVAS' };
    head();
    const menu = openMenu();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(callsTo('/publish', 'GET')).toHaveLength(0);
    expect(within(menu).queryByRole('menuitem', { name: 'Publish to web' })).toBeNull();
  });
});

describe('PageHead menu: Version history', () => {
  it('opens the Page history sheet, and the page takes clicks once it closes', async () => {
    head();
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Version history' }));
    const sheet = await screen.findByRole('dialog', { name: 'Page history' });
    expect(within(sheet).getByText('Activity for the page')).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close page history' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Page history' })).toBeNull());
    bodyTakesClicks();
  });
});

describe('PageHead menu: Publish', () => {
  it('publishes an unpublished page with the same toast as before', async () => {
    head();
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Publish to web' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Page published'));
    expect(callsTo('/publish', 'POST')).toHaveLength(1);
  });

  it.each([
    ['publishing is unavailable', { published: false, available: false, canEdit: true }],
    ['the viewer cannot edit', { published: true, url: 'https://pub.example/plan', available: true, canEdit: false }],
  ])('offers no Publish where %s', async (_case, publish) => {
    state.publish = publish;
    head();
    openMenu();
    await waitFor(() => expect(usePublishStatusStore.getState().statuses.get('plan')).toBeDefined());
    expect(screen.queryByRole('menuitem', { name: 'Publish to web' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Published' })).toBeNull();
  });

  const openPublished = async () => {
    state.publish = { published: true, url: 'https://pub.example/plan', available: true, canEdit: true, isStale: true };
    head();
    openMenu();
    fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'Published' }), { key: 'Enter' });
    return screen.getByRole('menu', { name: 'Published' });
  };

  it('copies the published link', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const submenu = await openPublished();
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Copy link' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Link copied'));
    expect(writeText).toHaveBeenCalledWith('https://pub.example/plan');
  });

  it('publishes changes to a stale page', async () => {
    const submenu = await openPublished();
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Publish changes' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Page updated'));
    expect(callsTo('/publish', 'POST')).toHaveLength(1);
  });

  it('unpublishes the page', async () => {
    const submenu = await openPublished();
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Unpublish' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Page unpublished'));
    expect(callsTo('/publish', 'DELETE')).toHaveLength(1);
    expect(usePublishStatusStore.getState().statuses.get('plan')?.published).toBe(false);
  });

  it('opens Publish settings, and the page takes clicks once it closes', async () => {
    const submenu = await openPublished();
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Publish settings…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Publish settings' });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Publish settings' })).toBeNull());
    bodyTakesClicks();
  });

  it('saves Publish settings by republishing', async () => {
    const submenu = await openPublished();
    fireEvent.click(within(submenu).getByRole('menuitem', { name: 'Publish settings…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Publish settings' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save & republish' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Publish settings' })).toBeNull());
    expect(callsTo('/publish', 'POST')).toHaveLength(1);
    expect(state.toast.success).toHaveBeenCalledWith('Page updated');
    bodyTakesClicks();
  });
});

describe('PageHead menu: Format', () => {
  const pickMarkdown = () => {
    head();
    openMenu();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Format' }), { key: 'Enter' });
    fireEvent.click(within(screen.getByRole('menu', { name: 'Format' })).getByRole('menuitemradio', { name: 'Markdown' }));
  };

  it('converts the document after the menu closes and the viewer confirms', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    pickMarkdown();
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Converted to Markdown'));
    expect(confirm).toHaveBeenCalledWith('Convert this page from Rich Text to Markdown?');
    expect(callsTo('/convert-content-mode', 'POST').map((call) => call.body)).toEqual([{ targetMode: 'markdown' }]);
    expect(state.mutate).toHaveBeenCalledWith('/api/pages/plan');
    bodyTakesClicks();
  });

  it('does nothing when the viewer cancels the confirm', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    pickMarkdown();
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(callsTo('/convert-content-mode', 'POST')).toHaveLength(0);
    expect(state.toast.success).not.toHaveBeenCalled();
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it('tells the viewer to resolve a parked conflict before converting', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    useDocumentManagerStore.getState().upsertDocument('plan', 'my text', 'html', 3);
    useDocumentManagerStore.getState().updateDocument('plan', { isDirty: true });
    useDocumentManagerStore.getState().setConflict('plan', { remoteContent: 'their text', remoteContentRevision: 4, detectedAt: 1 });
    pickMarkdown();
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith('Resolve the editing conflict on this page before converting'));
    expect(callsTo('/convert-content-mode', 'POST')).toHaveLength(0);
  });

  it('is offered on documents only', () => {
    state.page = { ...state.page, type: 'SHEET' };
    head();
    openMenu();
    expect(screen.queryByRole('menuitem', { name: 'Format' })).toBeNull();
  });
});

describe('PageHead: typing in the document does not re-render the head', () => {
  it('keeps the head still while the document store changes on every keystroke', async () => {
    useDocumentManagerStore.getState().upsertDocument('plan', '', 'html', 1);
    head();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const settled = state.headRenders;
    expect(settled).toBeGreaterThan(0);
    for (const content of ['x', 'xy', 'xyz', 'xyz!']) {
      act(() => useDocumentManagerStore.getState().updateDocument('plan', { content, isDirty: true, lastUpdateTime: Date.now() }));
    }
    expect(state.headRenders).toBe(settled);
  });

  it('still converts after edits, saving them first', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    useDocumentManagerStore.getState().upsertDocument('plan', '', 'html', 1);
    head();
    act(() => useDocumentManagerStore.getState().updateDocument('plan', { content: 'typed', isDirty: true, lastUpdateTime: Date.now() - 1000 }));
    openMenu();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Format' }), { key: 'Enter' });
    fireEvent.click(within(screen.getByRole('menu', { name: 'Format' })).getByRole('menuitemradio', { name: 'Markdown' }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith('Converted to Markdown'));
    expect(callsTo('/api/pages/plan', 'PATCH')).toHaveLength(1);
  });
});
