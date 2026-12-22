// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { renderFilesBrowser, type BrowserRow, type FilesBrowserRenderProps } from './files-browser.render';
import { DEFAULT_SORT } from './files-browser-sort';

afterEach(unmountAll);

const row = (id: string, title: string, overrides: Partial<BrowserRow> = {}): BrowserRow => ({
  id,
  title,
  pageType: 'DOCUMENT',
  typeLabel: 'Document',
  updated: '10/5/2026',
  created: '9/1/2026',
  href: `/d1/files/${id}`,
  pending: false,
  dropTarget: false,
  behaviour: { 'data-page-row': id },
  menu: (
    <button type="button" aria-label={`Actions for ${title}`} data-menu-stub="">
      …
    </button>
  ),
  checkbox: null,
  ...overrides,
});

const base = (overrides: Partial<FilesBrowserRenderProps> = {}): FilesBrowserRenderProps => ({
  crumbs: [
    { href: '/d1/files/browse', label: 'Studio', current: false },
    { href: '/d1/files/browse/launch', label: 'Launch', current: true },
  ],
  view: 'list',
  onView: vi.fn(),
  sort: DEFAULT_SORT,
  onSort: vi.fn(),
  rows: [row('brief', 'Brief'), row('plan', 'Plan', { typeLabel: 'Ai Chat', updated: null })],
  folderName: 'Launch',
  empty: false,
  dropCount: 0,
  onNewPage: vi.fn(),
  onUpload: vi.fn(),
  onDragEnter: vi.fn(),
  onDragOver: vi.fn(),
  onDragLeave: vi.fn(),
  onDrop: vi.fn(),
  picker: null,
  createError: null,
  uploadNotice: null,
  selecting: false,
  onToggleSelect: vi.fn(),
  toolbar: null,
  ...overrides,
});

const show = (props: FilesBrowserRenderProps): HTMLElement => mount(renderFilesBrowser(props));

const button = (container: HTMLElement, label: string): HTMLButtonElement | null =>
  [...container.querySelectorAll('button')].find((candidate) => candidate.getAttribute('aria-label') === label) ?? null;

describe('the Files strip', () => {
  test('breadcrumb, List and Grid view, and New Page', () => {
    const container = show(base());
    assert({
      given: 'a folder two levels down, in list view',
      should: 'draw the breadcrumb with the current folder marked, List pressed, Grid not, and a New Page button',
      actual: [
        container.querySelector('[role="toolbar"]')?.getAttribute('aria-label'),
        container.querySelector('nav[aria-label="Breadcrumb"] [aria-current="page"]')?.textContent,
        button(container, 'List view')?.getAttribute('aria-pressed'),
        button(container, 'Grid view')?.getAttribute('aria-pressed'),
        [...container.querySelectorAll('button')].some((candidate) => candidate.textContent === 'New Page'),
      ],
      expected: ['Pages', 'Launch', 'true', 'false', true],
    });
  });

  test('Grid view pressed', () => {
    const container = show(base({ view: 'grid' }));
    assert({
      given: 'the grid view chosen',
      should: 'press Grid view and draw tiles instead of a table',
      actual: [button(container, 'Grid view')?.getAttribute('aria-pressed'), container.querySelector('table'), container.querySelectorAll('[data-page-type]').length],
      expected: ['true', null, 2],
    });
  });
});

describe('the grid', () => {
  test('a tile has its own ⋯ beside its link, not only a right-click (IMX-6.3)', () => {
    const container = show(base({ view: 'grid', rows: [row('brief', 'Brief')] }));
    const trigger = container.querySelector('[data-page-type] [data-menu-stub]');
    assert({
      given: 'a tile in the grid (iOS fires no contextmenu on a long press)',
      should: 'carry the page menu named for the page, outside its link, in a row that is a group and focusable by its link',
      actual: [
        trigger?.getAttribute('aria-label'),
        trigger?.closest('a') ?? null,
        container.querySelector('[data-page-type]')?.className.includes('group'),
        container.querySelector('[data-page-rows] [data-page-row="brief"] a[data-row-focus]')?.getAttribute('href'),
      ],
      expected: ['Actions for Brief', null, true, '/d1/files/brief'],
    });
  });

  test('a selected tile shows its checkbox; a folder under dragged pages is lit', () => {
    const container = show(
      base({
        view: 'grid',
        rows: [row('brief', 'Brief', { checkbox: <input type="checkbox" aria-label="Select Brief" />, dropTarget: true })],
      }),
    );
    assert({
      given: 'Select multiple on and pages dragged over the tile',
      should: 'draw the checkbox and the drop tint',
      actual: [
        container.querySelector('input[aria-label="Select Brief"]') !== null,
        container.querySelector('[data-page-type] a')?.className.includes('bg-accent-soft'),
      ],
      expected: [true, true],
    });
  });
});

describe('the list', () => {
  test('sortable column headers with aria-sort, and the sorted column', () => {
    const container = show(base({ sort: { key: 'updatedAt', dir: 'desc' } }));
    const heads = [...container.querySelectorAll('th[aria-sort]')].map((head) => [head.textContent, head.getAttribute('aria-sort')]);
    assert({
      given: 'the list sorted by Last Modified descending',
      should: 'mark that column descending and the others none, with Name, Type, Last Modified and Created as sort buttons',
      actual: heads,
      expected: [
        ['Name', 'none'],
        ['Type', 'none'],
        ['Last Modified', 'descending'],
        ['Created', 'none'],
      ],
    });
  });

  test('a row: its type label, its date (or a dash), and its own ⋯', () => {
    const container = show(base());
    const rows = [...container.querySelectorAll('tbody tr')];
    assert({
      given: 'a page changed on a day and a page with no time yet',
      should: 'show the type label, the date or a dash, and an Actions button named for the page',
      actual: rows.map((tr) => [
        tr.querySelector('[data-type]')?.textContent,
        tr.querySelector('[data-modified]')?.textContent,
        tr.querySelector('[data-menu-stub]')?.getAttribute('aria-label'),
      ]),
      expected: [
        ['Document', '10/5/2026', 'Actions for Brief'],
        ['Ai Chat', '—', 'Actions for Plan'],
      ],
    });
  });

  test('the help line under the list', () => {
    const container = show(base());
    assert({
      given: 'a list of pages',
      should: 'say how to reach the row actions, the keys and drag to move',
      actual: container.querySelector('p')?.textContent?.replace(/\s+/g, ' ').trim(),
      expected:
        'Right-click a row, press Shift+F10 or use its “…” for its actions. F2 renames, Delete trashes, and dragging a page onto a folder moves it.',
    });
  });

  test('the rows are one keyboard list; a row with a checkbox while selecting', () => {
    const container = show(base({ rows: [row('brief', 'Brief', { checkbox: <input type="checkbox" aria-label="Select Brief" /> })] }));
    assert({
      given: 'a list with Select multiple on',
      should: 'mark the body as the rows, each row and its link focus target, and draw the checkbox in the first cell',
      actual: [
        container.querySelector('tbody')?.hasAttribute('data-page-rows'),
        container.querySelector('tbody tr')?.getAttribute('data-page-row'),
        container.querySelector('tbody tr td:first-child input[type="checkbox"]') !== null,
      ],
      expected: [true, 'brief', true],
    });
  });
});

describe('the Select toggle (IMX-6.9)', () => {
  test('turns Select multiple on and off, and draws the toolbar it is given', () => {
    const onToggleSelect = vi.fn();
    const container = show(base({ selecting: true, onToggleSelect, toolbar: <div role="toolbar" aria-label="Multi-select" /> }));
    const select = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Select');
    select?.click();
    assert({
      given: 'Select multiple on',
      should: 'press Select, call the toggle, and show the multi-select toolbar',
      actual: [select?.getAttribute('aria-pressed'), onToggleSelect.mock.calls.length, container.querySelector('[aria-label="Multi-select"]') !== null],
      expected: ['true', 1, true],
    });
  });
});

describe('the empty folder', () => {
  test('the empty state with its two actions', () => {
    const container = show(base({ rows: [], empty: true }));
    const state = container.querySelector('[data-testid="files-empty-state"]');
    assert({
      given: 'a folder with no pages in it',
      should: 'draw the "No child pages" state with Upload files and Create page',
      actual: [
        state?.querySelector('p')?.textContent,
        [...(state?.querySelectorAll('button') ?? [])].map((candidate) => candidate.textContent),
        container.querySelector('table'),
      ],
      expected: ['No child pages', ['Upload files', 'Create page'], null],
    });
  });

  test('files dragged over it name the count and the folder', () => {
    const container = show(base({ rows: [], empty: true, dropCount: 3 }));
    assert({
      given: 'three files dragged over an empty folder',
      should: 'say they will be uploaded into the folder',
      actual: container.querySelector('[data-testid="files-empty-state"] p:last-child')?.textContent,
      expected: 'Drop to upload 3 files into Launch',
    });
  });
});
