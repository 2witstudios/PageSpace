// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { mount, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';
import type { RecentItem } from './recent/recent';
import type { Recent } from './recent/use-recent';

const navigation = vi.hoisted(() => ({ pathname: '/d1/files', search: '' }));
// apps/web/instrumentation-client.ts sets it up beside the listener; under vitest it is the server's build.
vi.mock('@sentry/nextjs', () => ({
  init: vi.fn(), breadcrumbsIntegration: vi.fn(), makeFetchTransport: vi.fn(), captureRouterTransitionStart: vi.fn(),
}));

vi.mock('@/imago/routing/navigation', () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
  useRouter: () => ({ push: () => {} }),
}));
const counts = vi.hoisted(() => ({ badges: { dms: 2, channels: 3, files: 1, tasks: 0, calendar: 0 } as unknown, notifications: 2 }));
vi.mock('../../messages/use-messages/use-messages', () => ({ useUnreadBadges: () => ({ badges: counts.badges }) }));
/** What the phone frame has loaded for Recent; its own suite proves the loading. */
const recent = vi.hoisted(() => ({ value: { items: [], ready: true, chatId: null, refresh: () => {} } as import('./recent/use-recent').Recent }));
vi.mock('./recent/use-recent', () => ({ useRecent: () => recent.value }));
vi.mock('../rail/notification-count', () => ({ useNotificationCount: () => counts.notifications }));
vi.mock('@/hooks/useMyOrganizations', () => ({ useMyOrganizations: () => ({ orgById: () => null }) }));
vi.mock('@/imago/retained/components/layout/navbar/DriveSwitcherDialog', () => ({
  default: ({ open }: { open: boolean }) => (open ? h('div', { role: 'dialog', 'aria-label': 'Switch drive' }) : null),
}));
// The account menu loads the profile and credits; its own suites prove it. Here it only has to be in the footer.
vi.mock('../avatar-menu/avatar-menu', () => ({
  AvatarMenu: ({ drawer }: { drawer?: boolean }) => h('details', { 'data-account': drawer ? 'drawer' : 'rail' }, h('summary', { 'aria-label': 'Account menu' })),
}));

// First, as Next runs it: before the router listens.
await import('../../../../../instrumentation-client');
const { OpenSidebar, PhoneCountsProvider, PhoneDrawer } = await import('./phone-drawer');

const list: ReactNode = h('section', { 'data-list': '' }, h('a', { href: '/d1/files/item' }, 'item'));

const tree = (driveId: string | null) =>
  h(
    PhoneCountsProvider,
    null,
    h('header', null, h(OpenSidebar)),
    h(PhoneDrawer, { address: `${navigation.pathname}?${navigation.search}`, stage: stageFor(navigation.pathname), driveId, drive: driveId === null ? undefined : { name: 'Studio' }, list }),
  );

const render = (driveId: string | null = 'd1') => mount(tree(driveId));

/** A mounted shell that can draw again after the URL moves, as Next re-renders the layout. */
const live = () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const draw = () => act(() => root.render(tree('d1')));
  draw();
  return { container, draw, unmount: () => { act(() => root.unmount()); container.remove(); } };
};

const dialog = (root: HTMLElement) => root.querySelector<HTMLElement>('[role="dialog"][aria-label="Sidebar"]');
const byLabel = (root: HTMLElement, label: string) => root.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const press = (element: HTMLElement | null | undefined) => {
  if (element === null || element === undefined) throw new Error('nothing to press');
  act(() => element.click());
};
const open = (root: HTMLElement) => {
  const opener = root.querySelector<HTMLElement>('[data-phone-drawer-opener]');
  act(() => opener?.focus());
  press(opener);
};
const key = (target: HTMLElement | null, init: KeyboardEventInit) => {
  act(() => {
    target?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });
};
/** Links would navigate through Next's router; the specs watch what the drawer does with the press. */
const noNavigation = (event: Event) => event.preventDefault();

beforeEach(() => {
  setUiState(createInitialState());
  navigation.pathname = '/d1/files';
  navigation.search = '';
  recent.value = { items: [], ready: true, chatId: null, refresh: () => {} };
  counts.badges = { dms: 2, channels: 3, files: 1, tasks: 0, calendar: 0 };
  counts.notifications = 2;
  document.addEventListener('click', noNavigation, { capture: true });
});

afterEach(() => {
  unmountAll();
  document.removeEventListener('click', noNavigation, { capture: true });
});

describe('OpenSidebar', () => {
  test('its dot and name count everything the drawer counts', () => {
    const root = render();
    const unread = root.querySelector('[data-phone-drawer-opener]');
    counts.badges = {};
    counts.notifications = 0;
    const quiet = render().querySelector('[data-phone-drawer-opener]');
    assert({
      given: '5 unread messages, 1 mention and 2 notifications, then nothing',
      should: 'name it "Open sidebar, 8 unread" with the dot, then plainly with none',
      actual: [unread?.getAttribute('aria-label'), unread?.querySelector('span') !== null, quiet?.getAttribute('aria-label'), quiet?.querySelector('span')],
      expected: ['Open sidebar, 8 unread', true, 'Open sidebar', null],
    });
  });
});

describe('PhoneDrawer', () => {
  test('shut until Open sidebar, then a modal dialog that takes focus', () => {
    const root = render();
    const before = dialog(root);
    open(root);
    const panel = dialog(root);
    assert({
      given: 'the drawer shut, then Open sidebar pressed',
      should: 'mount nothing, then a modal "Sidebar" dialog holding the focus, its opener expanded',
      actual: [
        before,
        panel?.getAttribute('aria-modal'),
        panel?.contains(document.activeElement),
        root.querySelector('[data-phone-drawer-opener]')?.getAttribute('aria-expanded'),
      ],
      expected: [null, 'true', true, 'true'],
    });
  });

  test('the drive row, the section rows and the footer', () => {
    const root = render();
    open(root);
    const panel = dialog(root);
    assert({
      given: 'the drawer open on a Files screen in Studio',
      should: 'carry the drive switcher and Search, the six rows with their counts (Pages current), the list it was given, and the footer controls',
      actual: [
        byLabel(root, 'Switch drive: Studio') !== null,
        byLabel(root, 'Search') !== null,
        [...(panel?.querySelectorAll('nav[aria-label="Sidebar navigation"] li > *') ?? [])].map((row) => row.getAttribute('aria-label')),
        panel?.querySelector('[aria-current]')?.getAttribute('aria-label'),
        panel?.querySelector('[data-list]') !== null,
        panel?.querySelector('[data-account]')?.getAttribute('data-account'),
        byLabel(root, 'Notifications, 2 unread')?.getAttribute('href'),
        [...(panel?.querySelectorAll('ul[aria-label="Drive settings"] li') ?? [])].map((row) => row.textContent),
      ],
      expected: [
        true,
        true,
        ['Chat', 'Chat history', 'Pages, 1 unread', 'Messages, 5 unread', 'Tasks', 'Calendar', 'Console'],
        'Pages, 1 unread',
        true,
        'drawer',
        '/notifications',
        ['Drive settings', 'Workflows', 'Activity', 'Members', 'Trash'],
      ],
    });
  });

  test('every section row is a link that closes the drawer', () => {
    const root = render();
    const taps = ['Chat', 'Chat history', 'Pages, 1 unread', 'Messages, 5 unread', 'Tasks', 'Calendar', 'Console'].map((label) => {
      open(root);
      const row = byLabel(root, label);
      const href = row?.getAttribute('href');
      press(row);
      return [href, getUiState().resources.phoneDrawerOpen];
    });
    assert({
      given: 'each section tapped once, the one the URL is in included',
      should: 'go to the section’s landing route and close the drawer, every time',
      actual: taps,
      expected: ['/d1', '/d1?list=chats', '/d1/files', '/d1/messages', '/d1/tasks', '/d1/calendar/view', '/d1/agents'].map((href) => [href, false]),
    });
  });

  describe('Recent', () => {
    const at = new Date().toISOString();
    const page = (id: string): RecentItem => ({ key: `page:${id}`, kind: 'page', id, title: `Page ${id}`, at, href: `/d1/files/${id}`, type: 'DOCUMENT' });
    const chat: RecentItem = { key: 'chat:c1', kind: 'chat', id: 'c1', title: 'Q3 launch', at, href: null };
    const section = (root: HTMLElement) => dialog(root)?.querySelector<HTMLElement>('section[aria-label="Recent"]') ?? null;
    const names = (root: HTMLElement) => [...(section(root)?.querySelectorAll('li') ?? [])].map((row) => row.querySelector('.truncate')?.textContent);
    const use = (value: Partial<Recent>) => { recent.value = { ...recent.value, ...value }; };

    test('sits over the section list, without the open item', () => {
      navigation.pathname = '/d1/files/a';
      use({ items: [page('a'), chat, page('b')] });
      const root = render();
      open(root);
      const order = section(root)?.compareDocumentPosition(dialog(root)?.querySelector('[data-list]') ?? document.body);
      assert({
        given: 'page a open, a chat and page b used lately',
        should: 'list the chat and page b ahead of the section\u2019s list',
        actual: [names(root), order === Node.DOCUMENT_POSITION_FOLLOWING],
        expected: [['Q3 launch', 'Page b'], true],
      });
    });

    test('holds its place while it loads, then its order until the sidebar closes', () => {
      use({ items: [], ready: false });
      const shell = live();
      open(shell.container);
      const held = dialog(shell.container)?.querySelector('[data-recent="loading"]');
      const loading = [held?.querySelectorAll('div').length, held?.getAttribute('aria-hidden')];
      use({ items: [page('a'), page('b'), page('c')], ready: true });
      shell.draw();
      const first = names(shell.container);
      const room = section(shell.container)?.querySelectorAll('.h-phone-row').length;
      use({ items: [page('new'), page('c'), page('a')] });
      shell.draw();
      const second = names(shell.container);
      shell.unmount();
      assert({
        given: 'the sidebar opened before Recent answered, then an answer, then a newer one without page b',
        should: 'keep room for five rows, then keep the first order, adding nothing and dropping only page b',
        actual: [loading, first, room, second],
        expected: [[5, 'true'], ['Page a', 'Page b', 'Page c'], 5, ['Page a', 'Page c']],
      });
    });

    test('is not there with nothing to show', () => {
      const root = render();
      open(root);
      assert({ given: 'nothing used yet', should: 'draw no Recent', actual: dialog(root)?.querySelector('[data-recent]'), expected: null });
    });

    test('a chat tapped shows that chat, and every item closes the sidebar', () => {
      use({ items: [chat, page('b')] });
      let picked = 0;
      const root = mount(h(PhoneCountsProvider, null, h(OpenSidebar), h(PhoneDrawer, { address: `${navigation.pathname}?${navigation.search}`, stage: stageFor('/d1/files'), driveId: 'd1', list, onChatPick: () => { picked += 1; } })));
      open(root);
      press(section(root)?.querySelector('button'));
      const afterChat = [getUiState().resources.chatConversationId, picked, getUiState().resources.phoneDrawerOpen];
      open(root);
      const link = section(root)?.querySelector('a');
      press(link);
      assert({
        given: 'a recent chat tapped, then a recent page',
        should: 'show the chat and hand over to the shell, then follow the page, closing the sidebar both times',
        actual: [afterChat, link?.getAttribute('href'), getUiState().resources.phoneDrawerOpen],
        expected: [['c1', 1, false], '/d1/files/b', false],
      });
    });

    test('asks the server again at each opening', () => {
      const refresh = vi.fn();
      use({ refresh });
      const root = render();
      const before = refresh.mock.calls.length;
      open(root);
      assert({ given: 'the sidebar opened', should: 'refresh what the viewer can open, once', actual: [before, refresh.mock.calls.length], expected: [0, 1] });
    });
  });

  test('no row is marked where no section is', () => {
    navigation.pathname = '/account';
    const root = render();
    open(root);
    assert({
      given: 'the account open',
      should: 'mark no section row',
      actual: dialog(root)?.querySelector('nav [aria-current]') ?? null,
      expected: null,
    });
  });

  test('opens on the URL’s section, and DMs on Messages', () => {
    navigation.pathname = '/dm/c1';
    const root = render();
    open(root);
    assert({
      given: 'a DM open',
      should: 'open on Messages',
      actual: dialog(root)?.querySelector('[aria-current]')?.getAttribute('aria-label'),
      expected: 'Messages, 5 unread',
    });
  });

  test('Escape and the scrim close it, and focus returns to Open sidebar', () => {
    const root = render();
    open(root);
    key(dialog(root), { key: 'Escape' });
    const escaped = [dialog(root), document.activeElement?.hasAttribute('data-phone-drawer-opener')];
    open(root);
    press(byLabel(root, 'Dismiss sidebar'));
    assert({
      given: 'Escape in the drawer, then the scrim pressed',
      should: 'close it each time and put focus back on Open sidebar',
      actual: [escaped, dialog(root), document.activeElement?.hasAttribute('data-phone-drawer-opener')],
      expected: [[null, true], null, true],
    });
  });

  test('Back only closes it', () => {
    const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
    const router = vi.fn();
    window.addEventListener('popstate', router);
    const root = render();
    open(root);
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
    const steps = go.mock.calls.flat();
    // The browser's answer to that step.
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
    assert({
      given: 'Back with the drawer open',
      should: 'close it, step back to where the viewer was and tell the router nothing',
      actual: [getUiState().resources.phoneDrawerOpen, steps, router.mock.calls.length],
      expected: [false, [1], 0],
    });
    window.removeEventListener('popstate', router);
    go.mockRestore();
  });

  test('a press its row swallowed leaves it open', () => {
    const root = render();
    open(root);
    const row = dialog(root)?.querySelector<HTMLElement>('[data-list] a');
    row?.addEventListener('click', (event) => event.stopPropagation());
    press(row);
    assert({
      given: 'the click that ends a long press, stopped by the row whose menu it opened',
      should: 'keep the drawer open under that menu',
      actual: getUiState().resources.phoneDrawerOpen,
      expected: true,
    });
  });

  test('focus is trapped while it is open, from the visible last stop', () => {
    const root = render();
    open(root);
    const panel = dialog(root);
    const summary = panel?.querySelector<HTMLElement>('summary[aria-label="Drive settings"]') ?? null;
    const first = byLabel(root, 'Switch drive: Studio');
    act(() => summary?.focus());
    key(summary, { key: 'Tab' });
    const wrapped = document.activeElement === first;
    key(first, { key: 'Tab', shiftKey: true });
    assert({
      given: 'Tab on Drive settings (its menu closed, so its links are out of reach), then Shift+Tab on the drive switcher',
      should: 'wrap to the drive switcher, then back to Drive settings, never leaving the drawer',
      actual: [wrapped, document.activeElement === summary],
      expected: [true, true],
    });
  });

  test('tapping the item already open closes the drawer', () => {
    const root = render();
    open(root);
    act(() => root.querySelector<HTMLElement>('[data-list] a')?.click());
    const listed = getUiState().resources.phoneDrawerOpen;
    open(root);
    act(() => byLabel(root, 'Notifications, 2 unread')?.click());
    assert({
      given: 'a link in the list and Notifications followed with no change to the URL',
      should: 'close the drawer each time',
      actual: [listed, getUiState().resources.phoneDrawerOpen],
      expected: [false, false],
    });
  });

  test('a footer menu closes on a press elsewhere in the drawer', async () => {
    const root = render();
    open(root);
    const menu = dialog(root)?.querySelector<HTMLDetailsElement>('summary[aria-label="Drive settings"]')?.parentElement;
    act(() => {
      if (menu instanceof HTMLDetailsElement) menu.open = true;
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const opened = menu instanceof HTMLDetailsElement && menu.open;
    act(() => {
      byLabel(root, 'Search')?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    assert({
      given: 'Drive settings open, then a press on Search',
      should: 'close Drive settings',
      actual: [opened, menu instanceof HTMLDetailsElement && menu.open],
      expected: [true, false],
    });
  });

  test('any navigation closes it', () => {
    const view = live();
    open(view.container);
    navigation.pathname = '/d1/files/p1';
    view.draw();
    const afterPath = [getUiState().resources.phoneDrawerOpen, dialog(view.container)];
    open(view.container);
    navigation.search = 'workspace=s1';
    view.draw();
    const afterQuery = getUiState().resources.phoneDrawerOpen;
    view.unmount();
    assert({
      given: 'the drawer open over a mounted shell, then a new path, then a Console pick that rewrites only the query',
      should: 'close the drawer each time',
      actual: [afterPath, afterQuery],
      expected: [[false, null], false],
    });
  });

  test('Escape in an open footer menu closes the menu, not the drawer', async () => {
    const root = render();
    open(root);
    const summary = dialog(root)?.querySelector<HTMLElement>('summary[aria-label="Drive settings"]') ?? null;
    // The suite cancels clicks (links would navigate), which also stops a summary opening its <details>.
    act(() => {
      if (summary?.parentElement instanceof HTMLDetailsElement) summary.parentElement.open = true;
    });
    // <details> announces its toggle on the next task.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const opened = dialog(root)?.querySelector('details[open]') !== null;
    key(summary, { key: 'Escape' });
    assert({
      given: 'Drive settings opened, then Escape',
      should: 'close Drive settings and keep the drawer open',
      actual: [opened, dialog(root)?.querySelector('details[open]') ?? null, dialog(root) !== null],
      expected: [true, null, true],
    });
  });

  test('Search opens the palette and the drive tile the switcher', () => {
    const root = render();
    open(root);
    press(byLabel(root, 'Switch drive: Studio'));
    const switcher = root.querySelector('[role="dialog"][aria-label="Switch drive"]') !== null;
    press(byLabel(root, 'Search'));
    assert({
      given: 'the drive tile, then Search',
      should: 'open the drive switcher, then close the drawer for the palette',
      actual: [switcher, getUiState().resources.paletteOpen, getUiState().resources.phoneDrawerOpen],
      expected: [true, true, false],
    });
  });

  test('with no drive the rows are disabled', () => {
    const root = render(null);
    open(root);
    const rows = [...(dialog(root)?.querySelectorAll('nav li > *') ?? [])];
    assert({
      given: 'no drive to link into',
      should: 'render every section row as a disabled button, and name the switcher plainly',
      actual: [rows.length, rows.every((row) => row instanceof HTMLButtonElement && row.disabled), byLabel(root, 'Switch drive: All drives') !== null],
      expected: [6, true, true],
    });
  });
});
