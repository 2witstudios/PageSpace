// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { mount, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';
import type { DrawerSection } from './phone-drawer-model';

const navigation = vi.hoisted(() => ({ pathname: '/d1/files', search: '' }));
vi.mock('@/imago/routing/navigation', () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
  useRouter: () => ({ push: () => {} }),
}));
const counts = vi.hoisted(() => ({ badges: { dms: 2, channels: 3, files: 1, tasks: 0, calendar: 0 } as unknown, notifications: 2 }));
vi.mock('../../messages/use-messages/use-messages', () => ({ useUnreadBadges: () => ({ badges: counts.badges }) }));
vi.mock('../rail/notification-count', () => ({ useNotificationCount: () => counts.notifications }));
vi.mock('@/imago/retained/hooks/useMyOrganizations', () => ({ useMyOrganizations: () => ({ orgById: () => null }) }));
vi.mock('@/imago/retained/components/layout/navbar/DriveSwitcherDialog', () => ({
  default: ({ open }: { open: boolean }) => (open ? h('div', { role: 'dialog', 'aria-label': 'Switch drive' }) : null),
}));
// The account menu loads the profile and credits; its own suites prove it. Here it only has to be in the footer.
vi.mock('../avatar-menu/avatar-menu', () => ({
  AvatarMenu: ({ drawer }: { drawer?: boolean }) => h('details', { 'data-account': drawer ? 'drawer' : 'rail' }, h('summary', { 'aria-label': 'Account menu' })),
}));

const { OpenSidebar, PhoneCountsProvider, PhoneDrawer } = await import('./phone-drawer');

const listed: DrawerSection[] = [];
const list = (section: DrawerSection): ReactNode => {
  listed.push(section);
  return h('section', { 'data-list': section }, h('a', { href: `/${section}/item` }, `${section} item`));
};

const tree = (driveId: string | null) =>
  h(
    PhoneCountsProvider,
    null,
    h('header', null, h(OpenSidebar)),
    h(PhoneDrawer, { stage: stageFor(navigation.pathname), driveId, drive: driveId === null ? undefined : { name: 'Studio' }, list }),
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
  counts.badges = { dms: 2, channels: 3, files: 1, tasks: 0, calendar: 0 };
  counts.notifications = 2;
  listed.length = 0;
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
      should: 'carry the drive switcher and Search, the six rows with their counts (Pages current), Pages’ list, and the footer controls',
      actual: [
        byLabel(root, 'Switch drive: Studio') !== null,
        byLabel(root, 'Search') !== null,
        [...(panel?.querySelectorAll('nav[aria-label="Sidebar navigation"] li > *') ?? [])].map((row) => row.getAttribute('aria-label')),
        panel?.querySelector('[aria-current]')?.getAttribute('aria-label'),
        panel?.querySelector('[data-list]')?.getAttribute('data-list'),
        panel?.querySelector('[data-account]')?.getAttribute('data-account'),
        byLabel(root, 'Notifications, 2 unread')?.getAttribute('href'),
        [...(panel?.querySelectorAll('ul[aria-label="Drive settings"] li') ?? [])].map((row) => row.textContent),
      ],
      expected: [
        true,
        true,
        ['Chat', 'Pages, 1 unread', 'Messages, 5 unread', 'Tasks', 'Calendar', 'Console'],
        'Pages, 1 unread',
        'files',
        'drawer',
        '/notifications',
        ['Drive settings', 'Workflows', 'Activity', 'Members', 'Trash'],
      ],
    });
  });

  test('another section swaps the list in place; the drawer stays', () => {
    const root = render();
    open(root);
    press(byLabel(root, 'Messages, 5 unread'));
    const messages = [dialog(root)?.querySelector('[data-list]')?.getAttribute('data-list'), getUiState().resources.phoneDrawerOpen];
    press(byLabel(root, 'Console'));
    assert({
      given: 'Messages, then Console tapped',
      should: 'show each section’s list under the rows, mark it current and keep the drawer open',
      actual: [messages, dialog(root)?.querySelector('[data-list]')?.getAttribute('data-list'), dialog(root)?.querySelector('[aria-current]')?.getAttribute('aria-label')],
      expected: [['messages', true], 'agents', 'Console'],
    });
  });

  test('the selected section lands on its route and closes', () => {
    const root = render();
    open(root);
    press(byLabel(root, 'Tasks'));
    const tasks = byLabel(root, 'Tasks');
    const href = tasks?.getAttribute('href');
    press(tasks);
    assert({
      given: 'Tasks tapped, then tapped again',
      should: 'link the selected row to the drive’s Tasks and close the drawer',
      actual: [href, getUiState().resources.phoneDrawerOpen, dialog(root)],
      expected: ['/d1/tasks', false, null],
    });
  });

  test('a list per section', () => {
    const root = render();
    open(root);
    for (const label of ['Chat', 'Messages, 5 unread', 'Tasks', 'Calendar', 'Console']) press(byLabel(root, label));
    assert({
      given: 'each section tapped in turn',
      should: 'ask the shell for each section’s list',
      actual: [...new Set(listed)],
      expected: ['files', 'chat', 'messages', 'tasks', 'calendar', 'agents'],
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
