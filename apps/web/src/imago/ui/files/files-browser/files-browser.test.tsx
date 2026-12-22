// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import type { RealtimeClient, RealtimeSocket } from '@/imago/realtime/realtime-client';
import { click, mount, press, unmountAll } from '../../test-support/dom';
import { useMultiSelectStore } from '@/imago/retained/stores/useMultiSelectStore';
import { fakeWeb, type FakeRoute } from '../../test-support/fake-web';
import { createInitialState } from '../../store/state';
import { setUiState } from '../../store/store';
import { treeRow } from '../file-model/fixtures';
import type { PageTreeResponse } from '../file-model/file-node';
import { VIEW_STORAGE_KEY } from './files-browser-model';

const router = vi.hoisted(() => ({ pushed: [] as string[] }));

vi.mock('@/imago/routing/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: (href: string) => router.pushed.push(href) }),
}));
// The retained layer is the seam: its surface is a passthrough, its favorites store is recorded.
vi.mock('@/imago/retained-adapters/retained-provider', async () => {
  const { createElement } = await import('react');
  return {
    RetainedSurface: ({ children }: { readonly children: ReactNode }) => createElement('div', null, children),
  };
});
// The page's one object menu is tested on its own (page-object-menu); here it stands in as its ⋯.
vi.mock('../page-object-menu/page-object-menu', async () => {
  const { createElement } = await import('react');
  return {
    PageObjectMenu: (props: { readonly title: string }) =>
      createElement('button', { type: 'button', 'aria-label': `Actions for ${props.title}`, 'data-page-menu': '' }, '…'),
  };
});
// Each dialog stands in as a button that confirms with a fixed answer, shown only while open.
vi.mock('@/imago/retained/components/dialogs/RenameDialog', async () => {
  const { createElement } = await import('react');
  return {
    RenameDialog: (props: { readonly isOpen: boolean; readonly onRename: (title: string) => void }) =>
      props.isOpen ? createElement('button', { type: 'button', 'data-dialog': 'rename', onClick: () => props.onRename('Renamed') }, 'Confirm rename') : null,
  };
});
vi.mock('@/imago/retained/components/dialogs/DeletePageDialog', async () => {
  const { createElement } = await import('react');
  return {
    DeletePageDialog: (props: { readonly isOpen: boolean; readonly onConfirm: (trashChildren: boolean) => void }) =>
      props.isOpen ? createElement('button', { type: 'button', 'data-dialog': 'trash', onClick: () => props.onConfirm(false) }, 'Confirm trash') : null,
  };
});
vi.mock('@/imago/retained/components/dialogs/MovePageDialog', async () => {
  const { createElement } = await import('react');
  return {
    MovePageDialog: (props: { readonly isOpen: boolean }) => (props.isOpen ? createElement('div', { 'data-dialog': 'move' }) : null),
  };
});
vi.mock('@/imago/retained/components/dialogs/CopyPageDialog', async () => {
  const { createElement } = await import('react');
  return {
    CopyPageDialog: (props: { readonly isOpen: boolean }) => (props.isOpen ? createElement('div', { 'data-dialog': 'copy' }) : null),
  };
});

const { FilesBrowser } = await import('./files-browser');

beforeEach(() => {
  setUiState(createInitialState());
  router.pushed = [];
  useMultiSelectStore.getState().exitMultiSelectMode();
  window.localStorage.clear();
});

afterEach(unmountAll);

const settle = (check: () => void): Promise<void> => act(() => vi.waitFor(check, { timeout: 2000, interval: 5 }));

type Listener = (...args: unknown[]) => void;

/** realtime standing in: one connected socket; nothing is delivered in these tests. */
const fakeRealtime = (): RealtimeClient => {
  const listeners = new Map<string, Set<Listener>>();
  const socket: RealtimeSocket = {
    connected: true,
    emit: () => socket,
    on: (event, listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(listener);
      return socket;
    },
    off: (event, listener) => {
      listeners.get(event)?.delete(listener);
      return socket;
    },
    connect: () => socket,
    disconnect: () => socket,
  };
  return { socket: () => socket, disconnect: () => {} };
};

const TREE = 'GET /api/drives/d1/pages';
const FAVS = 'GET /api/user/favorites';
const CREATE = 'POST /api/pages';

/**
 * Drive d1:
 *   Work (folder) › Launch (folder) › Brief (doc), Budget (sheet)
 *   Archive (folder, empty)
 */
const driveTree = (): readonly PageTreeResponse[] => [
  treeRow(
    'work',
    'FOLDER',
    [
      treeRow(
        'launch',
        'FOLDER',
        [
          treeRow('brief', 'DOCUMENT', [], { parentId: 'launch', title: 'Brief', updatedAt: '2026-10-05T09:12:00.000Z' }),
          treeRow('budget', 'SHEET', [], { parentId: 'launch', title: 'Budget', position: 1, updatedAt: '2025-12-31T10:00:00.000Z' }),
        ],
        { parentId: 'work', title: 'Launch' },
      ),
    ],
    { title: 'Work' },
  ),
  treeRow('archive', 'FOLDER', [], { title: 'Archive', position: 1 }),
];

const defaultRoutes = (extra: Record<string, FakeRoute> = {}): Record<string, FakeRoute> => ({
  [TREE]: () => Response.json(driveTree()),
  [FAVS]: () => Response.json({ favorites: [] }),
  'POST /api/storage/check': () => Response.json({}),
  ...extra,
});

const show = (folderIds: readonly string[], routes: Record<string, FakeRoute> = defaultRoutes()) => {
  const web = fakeWeb(routes);
  const container = mount(
    <ImagoSWRProvider client={web.client}>
      <RealtimeProvider client={fakeRealtime()}>
        <FilesBrowser driveId="d1" folderIds={folderIds} />
      </RealtimeProvider>
    </ImagoSWRProvider>,
  );
  return { web, container };
};

const rowNames = (container: HTMLElement) =>
  [...container.querySelectorAll('tbody tr [data-name]')].map((name) => name.textContent);

const header = (container: HTMLElement, label: string): HTMLButtonElement => {
  const button = [...container.querySelectorAll('th button')].find((candidate) => candidate.textContent === label);
  if (!(button instanceof HTMLButtonElement)) throw new Error(`no ${label} header`);
  return button;
};

const rowOf = (container: HTMLElement, id: string): HTMLElement => {
  const row = container.querySelector<HTMLElement>(`[data-page-row="${id}"]`);
  if (row === null) throw new Error(`no row ${id}`);
  return row;
};

/** A drag event carrying the given types, with a dataTransfer that records what is set on it. */
const dragEvent = (type: string, types: readonly string[], data: Record<string, string> = {}): Event => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types,
      items: [],
      files: [],
      effectAllowed: 'all',
      dropEffect: 'none',
      setData: (format: string, value: string) => {
        data[format] = value;
      },
      getData: (format: string) => data[format] ?? '',
    },
  });
  return event;
};

const fire = (target: Element, event: Event): boolean => {
  act(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
};

/** The browser has drawn: a list, tiles, the empty state or not-found. */
const drawn = (container: HTMLElement) =>
  settle(() => {
    if (container.querySelector('table, [data-page-type], [data-testid="files-empty-state"], [data-not-found]') === null) {
      throw new Error('not drawn yet');
    }
  });

describe('the folder browser', () => {
  test('lists a folder’s pages by name, and sorts by a column when its heading is pressed', async () => {
    const { container } = show(['work', 'launch']);
    await drawn(container);
    const before = rowNames(container);
    click(header(container, 'Name'));
    await settle(() => {
      if (rowNames(container)[0] !== 'Budget') throw new Error('not re-sorted');
    });
    assert({
      given: 'a folder two levels down, opened by name ascending',
      should: 'list its pages A to Z, then descending with aria-sort once Name is pressed again',
      actual: [before, rowNames(container), header(container, 'Name').closest('th')?.getAttribute('aria-sort')],
      expected: [['Brief', 'Budget'], ['Budget', 'Brief'], 'descending'],
    });
  });

  test('the Grid view is remembered for the next visit', async () => {
    const { container } = show(['work', 'launch']);
    await drawn(container);
    click([...container.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === 'Grid view') as HTMLButtonElement);
    const stored = window.localStorage.getItem(VIEW_STORAGE_KEY);
    unmountAll();
    const again = show(['work', 'launch']).container;
    await drawn(again);
    assert({
      given: 'Grid chosen and the browser opened again',
      should: 'store grid under imago:files-view and open in the grid view',
      actual: [stored, again.querySelector('table'), again.querySelector('[aria-label="Grid view"]')?.getAttribute('aria-pressed')],
      expected: ['grid', null, 'true'],
    });
  });

  test('every row carries the page’s one object menu (IMX-6.3)', async () => {
    const { container } = show(['work', 'launch']);
    await drawn(container);
    assert({
      given: 'a folder of two pages',
      should: 'give each row the page menu’s ⋯, named for the page',
      actual: [...container.querySelectorAll('tbody tr [data-page-menu]')].map((button) => button.getAttribute('aria-label')),
      expected: ['Actions for Brief', 'Actions for Budget'],
    });
  });

  test('the arrow keys move between rows; F2 renames and Delete trashes the focused page (IMX-6.9)', async () => {
    const { web, container } = show(
      ['work', 'launch'],
      defaultRoutes({ 'PATCH /api/pages/brief': () => Response.json({}), 'DELETE /api/pages/budget': () => Response.json({}) }),
    );
    await drawn(container);
    const brief = rowOf(container, 'brief').querySelector('a') as HTMLElement;
    act(() => brief.focus());
    press(brief, 'ArrowDown');
    const focused = document.activeElement?.textContent;
    press(brief, 'F2');
    click(container.querySelector('[data-dialog="rename"]') as HTMLElement);
    const budget = rowOf(container, 'budget').querySelector('a') as HTMLElement;
    press(budget, 'Delete');
    click(container.querySelector('[data-dialog="trash"]') as HTMLElement);
    await settle(() => {
      if (web.writes().length < 2) throw new Error('not written');
    });
    assert({
      given: 'ArrowDown from Brief, F2 on Brief, then Delete on Budget',
      should: 'focus Budget, rename Brief and trash Budget through the pages API',
      actual: [focused, web.writes().map((request) => [request.method, request.url, request.body])],
      expected: [
        'Budget',
        [
          ['PATCH', '/api/pages/brief', { title: 'Renamed' }],
          ['DELETE', '/api/pages/budget', { trash_children: false }],
        ],
      ],
    });
  });

  test('a page dragged onto a folder moves into it (IMX-6.9)', async () => {
    const { web, container } = show([], defaultRoutes({ 'POST /api/pages/bulk-move': () => Response.json({}) }));
    await drawn(container);
    const data: Record<string, string> = {};
    fire(rowOf(container, 'archive'), dragEvent('dragstart', [], data));
    fire(rowOf(container, 'work'), dragEvent('dragstart', [], data));
    const types = Object.keys(data);
    const ontoItself = fire(rowOf(container, 'work'), dragEvent('dragover', types, data));
    const ontoArchive = fire(rowOf(container, 'archive'), dragEvent('dragover', types, data));
    const lit = rowOf(container, 'archive').hasAttribute('data-drop-target');
    fire(rowOf(container, 'archive'), dragEvent('drop', types, data));
    await settle(() => {
      if (web.writes().length === 0) throw new Error('not moved');
    });
    assert({
      given: 'Work dragged over itself, then onto Archive and dropped',
      should: 'refuse itself, light Archive, and move Work into Archive through bulk-move',
      actual: [ontoItself, ontoArchive, lit, web.writes().map((request) => [request.url, request.body])],
      expected: [
        false,
        true,
        true,
        [['/api/pages/bulk-move', { pageIds: ['work'], targetDriveId: 'd1', targetParentId: 'archive' }]],
      ],
    });
  });

  test('Select turns on checkboxes and the multi-select toolbar (IMX-6.9, 6.14)', async () => {
    const { container } = show(['work', 'launch']);
    await drawn(container);
    click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Select') as HTMLButtonElement);
    await settle(() => {
      if (container.querySelector('input[aria-label="Select Brief"]') === null) throw new Error('no checkboxes');
    });
    click(container.querySelector('input[aria-label="Select Brief"]') as HTMLElement);
    assert({
      given: 'Select pressed and Brief checked',
      should: 'show the multi-select toolbar counting one page',
      actual: container.querySelector('[aria-label="Multi-select"]')?.textContent?.includes('1 selected'),
      expected: true,
    });
  });

  test('an empty folder creates a page in it and opens it', async () => {
    const { web, container } = show(
      ['archive'],
      defaultRoutes({
        [CREATE]: () => Response.json({ id: 'p9', title: 'Untitled Document', type: 'DOCUMENT', parentId: 'archive' }, { status: 201 }),
      }),
    );
    await drawn(container);
    click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Create page') as HTMLButtonElement);
    await settle(() => {
      if (router.pushed.length === 0) throw new Error('not opened');
    });
    assert({
      given: 'Create page pressed in an empty folder',
      should: 'create one document under that folder through the pages API, then open it',
      actual: [
        web.writes().map((request) => [request.url, request.body]),
        router.pushed,
      ],
      expected: [[['/api/pages', { title: 'Untitled Document', type: 'DOCUMENT', driveId: 'd1', parentId: 'archive' }]], ['/d1/files/p9']],
    });
  });

  test('files dragged over an empty folder say how many go into it', async () => {
    const { container } = show(['archive']);
    await drawn(container);
    const section = container.querySelector('section[aria-label="Pages browser"]') as HTMLElement;
    const enter = new Event('dragenter', { bubbles: true, cancelable: true });
    Object.defineProperty(enter, 'dataTransfer', {
      value: { types: ['Files'], items: [{ kind: 'file' }, { kind: 'file' }] },
    });
    act(() => {
      section.dispatchEvent(enter);
    });
    assert({
      given: 'two files dragged over an empty folder',
      should: 'name the count and the folder they would go into',
      actual: container.querySelector('[data-testid="files-empty-state"] p:last-child')?.textContent,
      expected: 'Drop to upload 2 files into Archive',
    });
  });

  test('a folder the drive tree does not hold draws not-found, not a list', async () => {
    const { container } = show(['work', 'launch', 'brief']);
    await settle(() => {
      if (container.querySelector('[data-not-found]') === null) throw new Error('not settled');
    });
    assert({
      given: 'a path ending in a page rather than a folder',
      should: 'draw not-found with the way back to Files, and no table',
      actual: [container.querySelector('[data-not-found] a')?.getAttribute('href'), container.querySelector('table')],
      expected: ['/d1/files/browse', null],
    });
  });

  test('a failed rename, trash or move leaves the page where it was and closes its dialog (IMX-6.9)', async () => {
    const fail = () => Response.json({ error: 'nope' }, { status: 500 });
    const { web, container } = show(
      [],
      defaultRoutes({ 'PATCH /api/pages/work': fail, 'DELETE /api/pages/archive': fail, 'POST /api/pages/bulk-move': fail }),
    );
    await drawn(container);
    const work = rowOf(container, 'work').querySelector('a') as HTMLElement;
    press(work, 'F2');
    click(container.querySelector('[data-dialog="rename"]') as HTMLElement);
    const archive = rowOf(container, 'archive').querySelector('a') as HTMLElement;
    press(archive, 'Delete');
    click(container.querySelector('[data-dialog="trash"]') as HTMLElement);
    const data: Record<string, string> = {};
    fire(rowOf(container, 'work'), dragEvent('dragstart', [], data));
    fire(rowOf(container, 'archive'), dragEvent('drop', Object.keys(data), data));
    await settle(() => {
      if (web.writes().length < 3) throw new Error('not tried');
    });
    await settle(() => {
      if (container.querySelector('[data-dialog]') !== null) throw new Error('dialog still open');
    });
    assert({
      given: 'a rename, a trash and a move that the server refuses',
      should: 'try each once, close the dialogs, and keep both pages listed under their names',
      actual: [web.writes().map((request) => request.method), [...rowNames(container)].sort()],
      expected: [['PATCH', 'DELETE', 'POST'], ['Archive', 'Work']],
    });
  });

  test('a drag that carries neither pages nor files is not taken by a folder or the browser', async () => {
    const { container } = show([]);
    await drawn(container);
    const section = container.querySelector('section[aria-label="Pages browser"]') as HTMLElement;
    const text = ['text/plain'];
    assert({
      given: 'text dragged over a folder row, dropped on it, and dragged into and out of the browser',
      should: 'refuse every step and light nothing',
      actual: [
        fire(rowOf(container, 'archive'), dragEvent('dragover', text)),
        fire(rowOf(container, 'archive'), dragEvent('drop', text)),
        fire(section, dragEvent('dragenter', text)),
        fire(section, dragEvent('dragover', text)),
        fire(section, dragEvent('dragleave', text)),
        fire(section, dragEvent('drop', text)),
        rowOf(container, 'archive').hasAttribute('data-drop-target'),
      ],
      expected: [false, false, false, false, false, false, false],
    });
  });

  test('files the server will not take say so instead of uploading', async () => {
    const { web, container } = show(
      ['archive'],
      defaultRoutes({ 'POST /api/storage/check': () => Response.json({ error: 'Storage limit reached' }, { status: 413 }) }),
    );
    await drawn(container);
    const section = container.querySelector('section[aria-label="Pages browser"]') as HTMLElement;
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: { types: ['Files'], items: [{ kind: 'file' }], files: [new File(['x'], 'notes.txt')] },
    });
    fire(section, drop);
    await settle(() => {
      if (web.writes().length === 0) throw new Error('not checked');
    });
    // The refusal lands after the request; a separate act lets its notice render.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    assert({
      given: 'a file dropped while the storage check refuses',
      should: 'ask the storage check once and show a notice rather than upload',
      actual: [web.writes().map((request) => request.url), container.querySelector('[role="alert"]')?.textContent],
      expected: [['/api/storage/check'], 'Storage limit reached'],
    });
  });
});

