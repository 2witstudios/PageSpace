// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { createApiClient } from '@/imago/api/client';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { runPersonChange } from '@/lib/auth/session-end';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { mount, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';
import { TabBar } from './tab-bar';
import { tabsStorageKey } from './tabs-model';

const navigation = vi.hoisted(() => ({ pathname: '/d1/files/plan', pushed: [] as string[] }));
vi.mock('@/imago/routing/navigation', () => ({
  usePathname: () => navigation.pathname.split('?')[0],
  useSearchParams: () => new URLSearchParams(navigation.pathname.split('?')[1]),
  useRouter: () => ({ push: (path: string) => navigation.pushed.push(path) }),
}));

const PAGES: Readonly<Record<string, unknown>> = {
  '/api/pages/plan': { id: 'plan', title: 'Q4 Launch Plan', type: 'DOCUMENT' },
  '/api/pages/pricing': { id: 'pricing', title: 'Pricing Model', type: 'SHEET' },
  '/api/pages/ops': { id: 'ops', title: 'launch-ops', type: 'CHANNEL' },
};

const client = createApiClient({
  fetch: async (input) => Response.json(PAGES[new URL(input, 'http://x').pathname] ?? {}, { status: 200 }),
  navigate: () => {},
  location: () => ({ pathname: '/d/d1' }),
  refreshSession: async () => false,
});

const render = () =>
  mount(
    <ImagoSWRProvider client={client}>
      <TabBar stage={stageFor(navigation.pathname)} driveKey="d1" homeHref="/d1" />
    </ImagoSWRProvider>,
  );

const settle = (check: () => void): Promise<void> => act(() => vi.waitFor(check, { timeout: 1000, interval: 5 }));
const tabs = (root: HTMLElement) => [...root.querySelectorAll('[role="tab"]')];
const titles = (root: HTMLElement) => tabs(root).map((tab) => tab.textContent);
/** The pill a tab sits in, with its × and menu anchor. */
const pill = (tab: Element) => tab.closest('[data-tab-path]');

beforeEach(() => {
  setUiState(createInitialState());
  window.localStorage.clear();
  window.localStorage.setItem(tabsStorageKey('d1'), JSON.stringify([{ path: '/d1/files/plan' }, { path: '/d1/files/pricing' }, { path: '/d1/messages/ops' }]));
  navigation.pathname = '/d1/files/plan';
  navigation.pushed = [];
});
afterEach(unmountAll);

describe('TabBar (IMC-1.5)', () => {
  test('a different person signing in while the page stays open', async () => {
    const root = render();
    await settle(() => expect(tabs(root)).toHaveLength(3));
    act(runPersonChange);
    assert({
      given: 'three open tabs and an address that did not change',
      should: 'leave one tab, for that address, and make it the active one',
      actual: getUiState().resources.openTabs.map((tab) => ({ path: tab.path, active: tab.id === getUiState().resources.activeTab })),
      expected: [{ path: '/d1/files/plan', active: true }],
    });
  });

  test('the first run of whoever was here before', () => {
    render();
    act(() => {
      dispatch(transactions.startTour, {});
      dispatch(transactions.endTour, true);
      dispatch(transactions.startTour, {});
      dispatch(transactions.passHello, true);
    });
    act(runPersonChange);
    const { helloPassed, chatNew, toured, tour, tourRuns } = getUiState().resources;
    assert({
      given: 'a different person signing in after somebody passed Hello and began a second tour',
      should: 'give them a first run of their own, and never count a tour of theirs as one already begun',
      actual: { helloPassed, chatNew, toured, tour, tourRuns },
      expected: { helloPassed: false, chatNew: false, toured: false, tour: null, tourRuns: 2 },
    });
  });

  test('a tab on a page the viewer can no longer open', async () => {
    window.localStorage.setItem(tabsStorageKey('d1'), JSON.stringify([{ path: '/d1/files/plan' }, { path: '/d1/files/gone' }]));
    const refusing = createApiClient({
      fetch: async (input) => (input.includes('gone') ? Response.json({ error: 'Forbidden' }, { status: 403 }) : Response.json(PAGES['/api/pages/plan'])),
      navigate: () => {},
      location: () => ({ pathname: '/d/d1' }),
      refreshSession: async () => false,
    });
    const root = mount(
      <ImagoSWRProvider client={refusing}>
        <TabBar stage={stageFor(navigation.pathname)} driveKey="d1" homeHref="/d1" />
      </ImagoSWRProvider>,
    );
    await settle(() => expect(titles(root)).toEqual(['Q4 Launch Plan', 'Page not found']));
  });

  test('cross-drive background tabs reopen with the browsing scope', async () => {
    navigation.pathname = '/d1/files/plan?scope=all';
    window.localStorage.removeItem(tabsStorageKey('d1'));
    const root = render();
    const anchor = document.createElement('a');
    anchor.href = '/d/d2/files/pricing?scope=all';
    document.body.append(anchor);
    act(() => {
      anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    });
    anchor.remove();
    await settle(() => expect(titles(root)).toEqual(['Q4 Launch Plan', 'Pricing Model']));
    expect(tabs(root)[1]?.getAttribute('href')).toBe('/d2/files/pricing?scope=all');

    navigation.pathname = '/d2/files/pricing?scope=all';
    unmountAll();
    const nextRoot = render();
    await settle(() => expect(tabs(nextRoot).some((tab) => tab.getAttribute('aria-selected') === 'true')).toBe(true));
    expect(tabs(nextRoot).find((tab) => tab.getAttribute('aria-selected') === 'true')?.getAttribute('href'))
      .toBe('/d2/files/pricing?scope=all');
  });

  test('tabs sit as pills in the recessed trough', async () => {
    const root = render();
    await settle(() => {
      if (tabs(root).length !== 3) throw new Error('tabs not loaded');
    });
    const [active, inactive] = tabs(root).map(pill);
    const bar = root.querySelector('[data-desktop-drag]');
    assert({
      given: 'the open pages and the active page’s tab',
      should: 'center detached pills in the borderless well and raise only the active one',
      actual: {
        trough: ['items-center', 'border-b-0', 'bg-shell-well'].every((cls) => bar?.classList.contains(cls)),
        pills: [active, inactive].map((tab) => tab?.classList.contains('rounded-lg')),
        active: ['bg-center-sheet', 'shadow-1', 'font-semibold', 'text-ink'].every((cls) => active?.classList.contains(cls)),
        attached: active?.classList.contains('-mb-px'),
        inactiveShadow: inactive?.classList.contains('shadow-1'),
      },
      expected: { trough: true, pills: [true, true], active: true, attached: false, inactiveShadow: false },
    });
  });

  test('the canon tabs', async () => {
    const root = render();
    await settle(() => {
      if (!titles(root).includes('#launch-ops')) throw new Error('labels not loaded');
    });
    assert({
      given: 'three stored tabs with Q4 Launch Plan open',
      should: 'list them in order with the open page selected and channels written #name',
      actual: [titles(root), tabs(root).map((tab) => tab.getAttribute('aria-selected'))],
      expected: [['Q4 Launch Plan', 'Pricing Model', '#launch-ops'], ['true', 'false', 'false']],
    });
  });

  test('New tab opens a tab on the drive home', async () => {
    const root = render();
    await settle(() => {
      if (!titles(root).includes('#launch-ops')) throw new Error('labels not loaded');
    });
    act(() => root.querySelector<HTMLButtonElement>('[aria-label="New tab"]')?.click());
    const { openTabs, activeTab } = getUiState().resources;
    assert({
      given: 'New tab with Q4 Launch Plan active',
      should: "open a New tab beside it on the drive's home, make it active and go there, with no create palette",
      actual: [titles(root), openTabs.find((tab) => tab.id === activeTab)?.path, navigation.pushed],
      expected: [['Q4 Launch Plan', 'New tab', 'Pricing Model', '#launch-ops'], '/d1', ['/d1']],
    });
  });

  test('closing the active tab moves to its neighbour', async () => {
    const root = render();
    await settle(() => {
      if (tabs(root).length !== 3) throw new Error('tabs not loaded');
    });
    act(() => root.querySelector<HTMLButtonElement>('[title="Close Q4 Launch Plan"]')?.click());
    assert({
      given: 'Close Q4 Launch Plan on the active tab',
      should: 'drop it and open Pricing Model',
      actual: [tabs(root).length, navigation.pushed],
      expected: [2, ['/d1/files/pricing']],
    });
  });

  test('closing the last tab closes the middle', async () => {
    window.localStorage.setItem(tabsStorageKey('d1'), JSON.stringify([{ path: '/d1/files/plan' }]));
    const root = render();
    await settle(() => {
      if (tabs(root).length !== 1) throw new Error('tab not loaded');
    });
    act(() => root.querySelector<HTMLButtonElement>('[title="Close Q4 Launch Plan"]')?.click());
    assert({
      given: 'the only tab closed',
      should: 'leave no tab and go to the Files section, where Imago is the ground',
      actual: [tabs(root).length, navigation.pushed],
      expected: [0, ['/d1/files']],
    });
  });

  test('Back and Forward start disabled', () => {
    const root = render();
    assert({
      given: 'the first place visited',
      should: 'disable Back and Forward',
      actual: ['Back', 'Forward'].map((name) => root.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)?.disabled),
      expected: [true, true],
    });
  });

  test('tabs persist under imago’s own key', async () => {
    navigation.pathname = '/d1/calendar/view';
    render();
    await settle(() => {
      if (!window.localStorage.getItem(tabsStorageKey('d1'))?.includes('calendar')) throw new Error('not saved');
    });
    assert({
      given: 'a drive tool’s screen opened',
      should: 'append it to the stored tabs, never touching classic’s tabs-storage',
      actual: [JSON.parse(window.localStorage.getItem(tabsStorageKey('d1')) ?? '{}').tabs.length, window.localStorage.getItem('tabs-storage')],
      expected: [4, null],
    });
  });

  test('⌘-click opens a background tab', async () => {
    const root = render();
    await settle(() => {
      if (tabs(root).length !== 3) throw new Error('tabs not loaded');
    });
    const link = document.createElement('a');
    link.href = '/d/d1/files/notes';
    document.body.append(link);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true });
    act(() => {
      link.dispatchEvent(event);
    });
    link.remove();
    assert({
      given: 'a ⌘-clicked link to another page in the drive',
      should: 'add its tab beside the active one, stay put and keep the browser from opening a tab',
      actual: [tabs(root).map((tab) => pill(tab)?.getAttribute('data-tab-path')), tabs(root).map((tab) => tab.getAttribute('aria-selected')), navigation.pushed, event.defaultPrevented],
      expected: [['/d1/files/plan', '/d1/files/notes', '/d1/files/pricing', '/d1/messages/ops'], ['true', 'false', 'false', 'false'], [], true],
    });
  });

  test('closing the active tab on screen goes to its neighbour', async () => {
    window.localStorage.setItem(
      tabsStorageKey('d1'),
      JSON.stringify({ tabs: [{ id: 'a', path: '/d1/files/plan' }, { id: 'b', path: '/d1/files/pricing' }], active: 'a' }),
    );
    navigation.pathname = '/d1/files/plan';
    const root = render();
    await settle(() => {
      if (!titles(root).includes('Pricing Model')) throw new Error('tabs not loaded');
    });
    act(() => root.querySelector<HTMLButtonElement>('[title="Close Q4 Launch Plan"]')?.click());
    assert({
      given: 'the active tab closed while the viewer is on its page',
      should: 'make its neighbour active and go to it',
      actual: [getUiState().resources.activeTab, navigation.pushed],
      expected: ['b', ['/d1/files/pricing']],
    });
  });
});

describe('TabBar hardware-keyboard keys (classic’s, from /account/hotkeys)', () => {
  const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
    const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };
  const loaded = async (root: HTMLElement) =>
    settle(() => {
      if (tabs(root).length !== 3) throw new Error('tabs not loaded');
    });

  test('Ctrl-Tab, Ctrl-Shift-Tab and Ctrl-3 (⌘3 on a Mac or iPad) move between tabs', async () => {
    const root = render();
    await loaded(root);
    const handled = [
      press({ key: 'Tab', code: 'Tab', ctrlKey: true }),
      press({ key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true }),
      press({ key: '3', code: 'Digit3', ctrlKey: true }),
    ];
    assert({
      given: 'Q4 Launch Plan active, then Ctrl-Tab, Ctrl-Shift-Tab and the go-to-3 key',
      should: 'open the next tab, step back, and open the third tab',
      actual: [handled, navigation.pushed],
      expected: [[true, true, true], ['/d1/files/pricing', '/d1/files/plan', '/d1/messages/ops']],
    });
  });

  test('Alt-T opens a new tab as the New tab button does, but not while typing', async () => {
    const root = render();
    await loaded(root);
    const field = document.createElement('input');
    document.body.append(field);
    const typing = press({ key: '†', code: 'KeyT', altKey: true }, field);
    field.remove();
    const opened = press({ key: '†', code: 'KeyT', altKey: true });
    assert({
      given: 'Alt-T (a † on a Mac) in a text field, then outside one',
      should: 'leave the field’s key alone, then open a new tab on the drive’s home',
      actual: [typing, opened, tabs(root).length, navigation.pushed],
      expected: [false, true, 4, ['/d1']],
    });
  });

  test('the close key closes the active tab, but not while typing', async () => {
    const root = render();
    await loaded(root);
    const field = document.createElement('input');
    document.body.append(field);
    const typing = press({ key: 'w', code: 'KeyW', ctrlKey: true }, field);
    field.remove();
    const closed = press({ key: 'w', code: 'KeyW', ctrlKey: true });
    assert({
      given: 'the close key in a text field, then outside one, with Q4 Launch Plan active',
      should: 'leave the field’s key alone, then close Q4 Launch Plan and open its neighbour',
      actual: [typing, closed, tabs(root).length, navigation.pushed],
      expected: [false, true, 2, ['/d1/files/pricing']],
    });
  });
});

describe('TabBar tab menu, keys and pins (IMX-6.6)', () => {
  const loaded = async (root: HTMLElement) =>
    settle(() => {
      if (tabs(root).length !== 3 || titles(root).includes('Loading…')) throw new Error('tabs not loaded');
    });
  const menuItems = () => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((item) => item.textContent);
  const choose = async (label: string) => {
    const item = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find((entry) => entry.textContent === label);
    act(() => item?.click());
    // The action runs once the menu has closed.
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  const rightClick = (element: Element | undefined) =>
    act(() => {
      element?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });

  test('the tablist holds only tabs: the controls sit outside it and the × and menu anchor are hidden from it', async () => {
    const root = render();
    await loaded(root);
    const list = root.querySelector('[role="tablist"]');
    assert({
      given: 'the tab bar',
      should: 'keep Back, Forward and New tab out of the tablist, and hide every other button in it',
      actual: [
        list?.querySelector('[aria-label="New tab"]') ?? null,
        [...(list?.querySelectorAll('button') ?? [])].every((button) => button.getAttribute('aria-hidden') === 'true' && button.tabIndex === -1),
        tabs(root).map((tab) => tab.querySelector('button, a') === null),
      ],
      expected: [null, true, [true, true, true]],
    });
  });

  test('a right-click on a tab offers Close, Close others, Close to the right and Pin tab', async () => {
    const root = render();
    await loaded(root);
    rightClick(tabs(root)[1]);
    await settle(() => expect(menuItems().length).toBeGreaterThan(0));
    assert({
      given: 'a right-click on the middle tab',
      should: 'open its menu',
      actual: menuItems(),
      expected: ['Close', 'Close others', 'Close to the right', 'Pin tab'],
    });
  });

  test('Shift+F10 on a focused tab opens its menu, and Close others keeps it', async () => {
    const root = render();
    await loaded(root);
    act(() => {
      tabs(root)[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    });
    await settle(() => expect(menuItems()).toContain('Close others'));
    await choose('Close others');
    assert({
      given: 'Close others on Pricing Model, with Q4 Launch Plan on screen',
      should: 'leave Pricing Model alone and open it',
      actual: [titles(root), navigation.pushed],
      expected: [['Pricing Model'], ['/d1/files/pricing']],
    });
  });

  test('Close to the right drops the tabs after it', async () => {
    const root = render();
    await loaded(root);
    rightClick(tabs(root)[0]);
    await settle(() => expect(menuItems()).toContain('Close to the right'));
    await choose('Close to the right');
    assert({
      given: 'Close to the right on the active first tab',
      should: 'keep it and stay put',
      actual: [titles(root), navigation.pushed],
      expected: [['Q4 Launch Plan'], []],
    });
  });

  test('Pin tab moves the tab first, icon only, with no ×; Unpin brings its title back', async () => {
    const root = render();
    await loaded(root);
    rightClick(tabs(root)[2]);
    await settle(() => expect(menuItems()).toContain('Pin tab'));
    await choose('Pin tab');
    const pinned = tabs(root)[0];
    assert({
      given: 'Pin tab on #launch-ops',
      should: 'put it first, named by its label only, without a close button',
      actual: [
        pill(pinned as Element)?.getAttribute('data-tab-path'),
        pinned?.getAttribute('aria-label'),
        pinned?.textContent,
        root.querySelector('[title="Close #launch-ops"]'),
        getUiState().resources.openTabs.map((tab) => tab.pinned === true),
      ],
      expected: ['/d1/messages/ops', '#launch-ops', '', null, [true, false, false]],
    });
    rightClick(tabs(root)[0]);
    await settle(() => expect(menuItems()).toContain('Unpin tab'));
    await choose('Unpin tab');
    expect(titles(root)[0]).toBe('#launch-ops');
    expect(getUiState().resources.openTabs.some((tab) => tab.pinned === true)).toBe(false);
  });

  test('arrow keys, Home and End move focus between the tabs, one of which is in the tab order', async () => {
    const root = render();
    await loaded(root);
    const [first, second, third] = tabs(root) as HTMLElement[];
    const key = (target: HTMLElement | undefined, name: string) =>
      act(() => {
        target?.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
      });
    const focus: (Element | null)[] = [];
    first?.focus();
    key(first, 'ArrowRight');
    focus.push(document.activeElement);
    key(second, 'End');
    focus.push(document.activeElement);
    key(third, 'ArrowRight');
    focus.push(document.activeElement);
    key(first, 'ArrowLeft');
    focus.push(document.activeElement);
    key(third, 'Home');
    focus.push(document.activeElement);
    assert({
      given: 'the three tabs with the first selected',
      should: 'rove focus with wrap-around, the selected tab alone in the tab order',
      actual: [focus, tabs(root).map((tab) => (tab as HTMLElement).tabIndex)],
      expected: [[second, third, first, third, first], [0, -1, -1]],
    });
  });

  test('Delete closes the focused tab', async () => {
    const root = render();
    await loaded(root);
    const second = tabs(root)[1] as HTMLElement;
    second.focus();
    act(() => {
      second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    });
    assert({
      given: 'Delete on Pricing Model, not the tab on screen',
      should: 'close it and stay put',
      actual: [titles(root), navigation.pushed],
      expected: [['Q4 Launch Plan', '#launch-ops'], []],
    });
  });
});

describe('TabBar reorder by keyboard and touch, and the desktop drag region (IMX-6.6 review)', () => {
  const keydown = (target: Element | undefined, init: KeyboardEventInit) =>
    act(() => {
      target?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    });

  test('the tablist itself is a desktop drag region, as the whole trough is', async () => {
    const root = render();
    await settle(() => expect(tabs(root).length).toBe(3));
    assert({
      given: 'the tab bar in the desktop app',
      should: 'mark the tablist as a drag region (Electron drags only the marked element)',
      actual: root.querySelector('[role="tablist"]')?.hasAttribute('data-desktop-drag'),
      expected: true,
    });
  });

  test('the × is named by its title only, as it is hidden from assistive technology', async () => {
    const root = render();
    await settle(() => expect(tabs(root).length).toBe(3));
    const close = root.querySelector('[title="Close Q4 Launch Plan"]');
    assert({
      given: "a tab's ×",
      should: 'carry no aria-label next to aria-hidden',
      actual: [close?.getAttribute('aria-hidden'), close?.hasAttribute('aria-label')],
      expected: ['true', false],
    });
  });

  test('Space picks a tab up for a keyboard reorder, announced inside the tab bar, and arrows then move it, not focus', async () => {
    const root = render();
    await settle(() => expect(titles(root)).toEqual(['Q4 Launch Plan', 'Pricing Model', '#launch-ops']));
    const first = tabs(root)[0] as HTMLElement;
    act(() => first.focus());
    keydown(first, { key: ' ', code: 'Space' });
    // The live region holds only the latest line: the pickup, at once replaced by where it is over.
    await settle(() => expect(root.querySelector('[id^="DndLiveRegion"]')?.textContent).toMatch(/^(Picked up tab 1 of 3|Tab is over position 1 of 3)\.$/));
    keydown(first, { key: 'ArrowRight', code: 'ArrowRight' });
    assert({
      given: 'a picked-up tab and ArrowRight',
      should: 'keep focus on the tab being moved, with no navigation',
      actual: [document.activeElement === first, navigation.pushed],
      expected: [true, []],
    });
    keydown(first, { key: 'Escape', code: 'Escape' });
  });

  test('Shift+F10 still opens the menu with the keyboard sensor on the pill', async () => {
    const root = render();
    await settle(() => expect(tabs(root).length).toBe(3));
    keydown(tabs(root)[0], { key: 'F10', shiftKey: true });
    await settle(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
  });
});
