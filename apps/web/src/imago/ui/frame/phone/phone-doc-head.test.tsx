// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { createApiClient } from '@/imago/api/client';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { createInitialState } from '../../store/state';
import { setUiState } from '../../store/store';
import { mount, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';
import { tabsStorageKey } from '../tabs/tabs-model';

const navigation = vi.hoisted(() => ({ pathname: '/d1/files/plan', pushed: [] as string[] }));
vi.mock('@/imago/routing/navigation', () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: (path: string) => navigation.pushed.push(path) }),
}));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/imago/retained/components/common/PageViewers', () => ({ PageViewers: () => h('span', { title: 'Dana is here' }, 'DA') }));
vi.mock('@/imago/retained/hooks/usePagePresence', () => ({ usePagePresence: () => {} }));
const trail = vi.hoisted(() => ({ value: [{ id: 'launch', title: 'Launch' }, { id: 'plan', title: 'Q4 Launch Plan' }] as { id: string; title: string }[] | undefined }));
vi.mock('@/imago/ui/tasks/use-tasks/use-tasks', () => ({ usePageTrail: () => ({ trail: trail.value }) }));
const dialogs = vi.hoisted(() => ({ shown: [] as (string | null)[], addChild: 0 }));
vi.mock('@/imago/ui/files/page-head/page-head-dialogs', () => ({
  PageHeadDialogs: ({ dialog }: { dialog: string | null }) => {
    dialogs.shown.push(dialog);
    return null;
  },
  openAddChild: () => {
    dialogs.addChild += 1;
  },
}));
const PAGE_TOOLS = vi.hoisted(() => ({ menu: { tools: 'of the page' } }));
vi.mock('@/imago/ui/files/page-tools/page-tools', () => ({
  usePageTools: () => ({ menu: PAGE_TOOLS.menu, element: h('p', { 'data-page-tools': '' }, 'Page history and Publish settings') }),
}));
vi.mock('@/imago/ui/files/page-actions/page-actions', () => ({
  PageActionsMenu: ({ trigger, onDialog, tools }: { trigger: ReactNode; onDialog: (dialog: string) => void; tools?: unknown }) =>
    h(
      'span',
      { 'data-menu-tools': tools === PAGE_TOOLS.menu ? 'page' : 'none' },
      trigger,
      h('button', { type: 'button', 'aria-label': 'Rename item', onClick: () => onDialog('rename') }),
      h('button', { type: 'button', 'aria-label': 'Add child item', onClick: () => onDialog('add-child') }),
    ),
}));

const { PhoneDocHead } = await import('./phone-doc-head');

const PAGES: Readonly<Record<string, unknown>> = {
  '/api/pages/plan': { id: 'plan', title: 'Q4 Launch Plan', type: 'DOCUMENT', driveId: 'd1' },
  '/api/pages/pricing': { id: 'pricing', title: 'Pricing Model', type: 'SHEET', driveId: 'd1' },
  '/api/pages/ops': { id: 'ops', title: 'launch-ops', type: 'CHANNEL', driveId: 'd1' },
  '/api/pages/tasks': { id: 'tasks', title: 'Launch tasks', type: 'TASK_LIST', driveId: 'd1' },
  '/api/pages/board': { id: 'board', title: 'Launch board', type: 'CANVAS', driveId: 'd1' },
};

const client = createApiClient({
  fetch: async (input) => Response.json(PAGES[new URL(input, 'http://x').pathname] ?? {}, { status: 200 }),
  navigate: () => {},
  location: () => ({ pathname: '/imago/d1' }),
  refreshSession: async () => false,
});

const render = () =>
  mount(
    <ImagoSWRProvider client={client}>
      <PhoneDocHead stage={stageFor(navigation.pathname)} pageId="plan" driveKey="d1" />
    </ImagoSWRProvider>,
  );

const settle = (check: () => void): Promise<void> => act(() => vi.waitFor(check, { timeout: 1000, interval: 5 }));
const label = (root: HTMLElement, name: string): HTMLElement | null => root.querySelector(`[aria-label="${name}"]`);
const press = (root: HTMLElement, name: string) => {
  const element = label(root, name);
  if (element === null) throw new Error(`no ${name}`);
  act(() => element.click());
};
const rows = (root: HTMLElement) => [...root.querySelectorAll('[role="dialog"] [data-tab-path]')].map((row) => row.textContent);

beforeEach(() => {
  setUiState(createInitialState());
  window.localStorage.clear();
  window.localStorage.setItem(tabsStorageKey('d1'), JSON.stringify([{ path: '/d1/files/plan' }, { path: '/d1/files/pricing' }, { path: '/d1/messages/ops' }]));
  navigation.pathname = '/d1/files/plan';
  navigation.pushed = [];
  trail.value = [{ id: 'launch', title: 'Launch' }, { id: 'plan', title: 'Q4 Launch Plan' }];
  dialogs.shown = [];
  dialogs.addChild = 0;
});
afterEach(unmountAll);

describe('PhoneDocHead (IMC-11.3)', () => {
  test('the parent over the title, presence, the count and Page actions', async () => {
    const root = render();
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    assert({
      given: 'Q4 Launch Plan inside Launch with three open pages',
      should: 'draw the board head, with no Back: the drawer holds the way back',
      actual: [
        root.querySelector('[aria-label^="Back"]'),
        root.querySelector('header')?.textContent?.startsWith('LaunchQ4 Launch Plan'),
        root.querySelector('[title="Dana is here"]')?.textContent,
        label(root, '3 open pages')?.textContent,
        root.querySelector('[role="dialog"]'),
      ],
      expected: [null, true, 'DA', '3', null],
    });
  });

  test('Open sidebar leads and Ask ends the head', async () => {
    const root = mount(
      <ImagoSWRProvider client={client}>
        <PhoneDocHead
          stage={stageFor(navigation.pathname)}
          pageId="plan"
          driveKey="d1"
          leading={<button type="button" aria-label="Open sidebar" />}
          ask={<button type="button">Ask</button>}
        />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    const controls = [...(root.querySelector('header')?.children ?? [])];
    assert({
      given: 'the head with the shell\u2019s Open sidebar and Ask',
      should: 'draw Open sidebar first and Ask last, top-right',
      actual: [controls[0]?.getAttribute('aria-label'), controls.at(-1)?.textContent],
      expected: ['Open sidebar', 'Ask'],
    });
  });

  test('the count opens the sheet, one tab closes and the page stays', async () => {
    const root = render();
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    press(root, '3 open pages');
    await settle(() => {
      if (rows(root).includes('Loading…') || rows(root).length !== 3) throw new Error('rows not loaded');
    });
    assert({
      given: 'the count pressed',
      should: 'open "Open pages" with a row per tab, Close all and a Close control each',
      actual: [rows(root), label(root, 'Open pages')?.getAttribute('role'), label(root, 'Close Pricing Model') !== null, label(root, 'Close open pages') !== null],
      expected: [['Q4 Launch Plan', 'Pricing Model', '#launch-ops'], 'dialog', true, true],
    });
    press(root, 'Close Pricing Model');
    assert({
      given: 'a background tab closed',
      should: 'drop its row and not navigate',
      actual: [rows(root), navigation.pushed],
      expected: [['Q4 Launch Plan', '#launch-ops'], []],
    });
    press(root, 'Close Q4 Launch Plan');
    assert({
      given: 'the open page closed',
      should: 'move to the neighbour',
      actual: navigation.pushed,
      expected: ['/d1/messages/ops'],
    });
  });

  test('an open page the viewer can no longer open', async () => {
    window.localStorage.setItem(tabsStorageKey('d1'), JSON.stringify([{ path: '/d1/files/plan' }, { path: '/d1/files/gone' }]));
    const refusing = createApiClient({
      fetch: async (input) => (input.includes('gone') ? Response.json({ error: 'Forbidden' }, { status: 403 }) : Response.json(PAGES['/api/pages/plan'])),
      navigate: () => {},
      location: () => ({ pathname: '/imago/d1' }),
      refreshSession: async () => false,
    });
    const root = mount(
      <ImagoSWRProvider client={refusing}>
        <PhoneDocHead stage={stageFor(navigation.pathname)} pageId="plan" driveKey="d1" />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    press(root, '2 open pages');
    await settle(() => {
      if (rows(root).includes('Loading…')) throw new Error('rows not loaded');
    });
    assert({ given: 'a refused page among the open ones', should: 'say it was not found', actual: rows(root), expected: ['Q4 Launch Plan', 'Page not found'] });
  });

  test('Close all leaves the empty line and the scrim dismisses the sheet', async () => {
    const root = render();
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    press(root, '3 open pages');
    act(() => [...root.querySelectorAll('button')].find((button) => button.textContent === 'Close all')?.click());
    assert({
      given: 'Close all',
      should: 'show the empty line, count 0 and stay on the page',
      actual: [root.querySelector('[role="dialog"] p')?.textContent, label(root, '0 open pages') !== null, navigation.pushed],
      expected: ['No open pages — pick one in Pages or ask Imago.', true, []],
    });
    press(root, 'Close open pages');
    assert({ given: 'the scrim pressed', should: 'close the sheet', actual: root.querySelector('[role="dialog"]'), expected: null });
  });

  test('closing the last tab keeps the page in view with the empty line', async () => {
    window.localStorage.setItem(tabsStorageKey('d1'), JSON.stringify([{ path: '/d1/files/plan' }]));
    const root = render();
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    press(root, '1 open pages');
    await settle(() => {
      if (label(root, 'Close Q4 Launch Plan') === null) throw new Error('rows not loaded');
    });
    press(root, 'Close Q4 Launch Plan');
    assert({
      given: 'the only tab closed from the sheet',
      should: 'stay put and say no pages are open',
      actual: [navigation.pushed, root.querySelector('[role="dialog"] p')?.textContent],
      expected: [[], 'No open pages — pick one in Pages or ask Imago.'],
    });
  });

  test('Page actions items open their dialogs', async () => {
    const root = render();
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    press(root, 'Rename item');
    press(root, 'Add child item');
    assert({
      given: 'Rename and Add child chosen',
      should: 'open the rename dialog and the add-child flow',
      actual: [dialogs.shown.at(-1) ?? dialogs.shown, dialogs.addChild],
      expected: ['rename', 1],
    });
  });

  test('a page with no folder and a stale trail', () => {
    trail.value = undefined;
    const root = render();
    assert({
      given: 'no trail and the page not loaded',
      should: 'draw an untitled head with no parent and no Page actions',
      actual: [root.querySelector('header')?.textContent, label(root, 'Page actions')],
      expected: ['3', null],
    });
  });

  test('a top-level page names no parent', async () => {
    trail.value = [{ id: 'plan', title: 'Q4 Launch Plan' }];
    const root = render();
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    assert({
      given: 'a trail of one',
      should: 'show the title alone',
      actual: root.querySelector('header')?.textContent?.startsWith('Q4 Launch PlanDA3'),
      expected: true,
    });
  });

  test.each(['plan', 'pricing', 'tasks', 'board'])('the %s head has one "…": Page actions, holding the page tools', async (pageId) => {
    const root = mount(
      <ImagoSWRProvider client={client}>
        <PhoneDocHead stage={stageFor(navigation.pathname)} pageId={pageId} driveKey="d1" />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (label(root, 'Page actions') === null) throw new Error('page not loaded');
    });
    assert({
      given: 'a document, a sheet, a task list and a canvas on a phone',
      should: 'show one Page actions trigger, no Page tools, and hand the menu the page tools with their sheet and dialog beside it',
      actual: [
        root.querySelectorAll('[aria-label="Page actions"]').length,
        root.querySelectorAll('[aria-label="Page tools"]').length,
        root.querySelector('[data-menu-tools]')?.getAttribute('data-menu-tools'),
        root.querySelector('[data-page-tools]') !== null,
      ],
      expected: [1, 0, 'page', true],
    });
  });
});
