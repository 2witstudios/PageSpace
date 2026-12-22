import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { newTab, parseTabs, serializeTabs, navigateTabs, type Tab } from './tabs-model';
import {
  closeOtherTabs,
  closeTabsToRight,
  moveTab,
  pinTab,
  roveTabIndex,
  tabMenuItems,
  unpinTab,
} from './tabs-menu-model';

const a = newTab('a', '/d1/files/a');
const b = newTab('b', '/d1/files/b');
const c = newTab('c', '/d1/files/c');
const d = newTab('d', '/d1/files/d');
const pinned = (tab: Tab): Tab => ({ ...tab, pinned: true });
const ids = (tabs: readonly Tab[]) => tabs.map((tab) => tab.id);

describe('closeOtherTabs() (IMX-6.6)', () => {
  test('keeps the tab and the pinned tabs', () => {
    const result = closeOtherTabs({ tabs: [pinned(a), b, c, d], active: 'd' }, 'c');
    assert({
      given: 'four tabs, the first pinned and the last active, Close others on the third',
      should: 'keep the pinned tab and the third, and move to the third (the active one closed)',
      actual: [ids(result.tabs), result.next?.id],
      expected: [['a', 'c'], 'c'],
    });
  });

  test('keeps the active tab active when it stays', () => {
    const result = closeOtherTabs({ tabs: [a, b, c], active: 'b' }, 'b');
    assert({
      given: 'Close others on the active tab',
      should: 'move nowhere',
      actual: [ids(result.tabs), result.next],
      expected: [['b'], null],
    });
  });
});

describe('closeTabsToRight() (IMX-6.6)', () => {
  test('drops the tabs after it but the pinned', () => {
    const result = closeTabsToRight({ tabs: [a, b, c, d], active: 'd' }, 'b');
    assert({
      given: 'Close to the right on the second of four, the last active',
      should: 'keep the first two and move to the second',
      actual: [ids(result.tabs), result.next?.id],
      expected: [['a', 'b'], 'b'],
    });
  });

  test('an active tab to the left stays', () => {
    const result = closeTabsToRight({ tabs: [a, b, c], active: 'a' }, 'b');
    assert({
      given: 'Close to the right of the second with the first active',
      should: 'move nowhere',
      actual: [ids(result.tabs), result.next],
      expected: [['a', 'b'], null],
    });
  });
});

describe('pinTab() and unpinTab() (IMX-6.6)', () => {
  test('a pinned tab moves to the end of the pinned run', () => {
    assert({
      given: 'four tabs, the first pinned, pinning the third',
      should: 'put the third second, pinned, the rest in their order',
      actual: (() => {
        const tabs = pinTab([pinned(a), b, c, d], 'c');
        return [ids(tabs), tabs.map((tab) => tab.pinned === true)];
      })(),
      expected: [['a', 'c', 'b', 'd'], [true, true, false, false]],
    });
  });

  test('unpinning keeps the place', () => {
    const tabs = unpinTab([pinned(a), pinned(b), c], 'a');
    assert({
      given: 'two pinned tabs, unpinning the first',
      should: 'move it after the pinned run',
      actual: [ids(tabs), tabs.map((tab) => tab.pinned === true)],
      expected: [['b', 'a', 'c'], [true, false, false]],
    });
  });

  test('pins survive storage', () => {
    assert({
      given: 'a pinned tab serialized and read back',
      should: 'stay pinned',
      actual: parseTabs(serializeTabs({ tabs: [pinned(a), b], active: 'a' })).tabs.map((tab) => tab.pinned === true),
      expected: [true, false],
    });
  });

  test('a new tab never lands inside the pinned run', () => {
    const strip = navigateTabs({ tabs: [pinned(a), pinned(b), c], active: 'a' }, '/d1/files/e', 'e', true);
    assert({
      given: 'New tab with the first of two pinned tabs active',
      should: 'open it after the pinned run, as classic does',
      actual: ids(strip.tabs),
      expected: ['a', 'b', 'e', 'c'],
    });
  });
});

describe('moveTab() (IMX-6.6)', () => {
  test('drags a tab onto another tab’s place', () => {
    assert({
      given: 'the first tab dropped on the third, then the last dropped on the first',
      should: 'reorder as a sortable list does',
      actual: [ids(moveTab([a, b, c, d], 'a', 'c')), ids(moveTab([a, b, c, d], 'd', 'a'))],
      expected: [['b', 'c', 'a', 'd'], ['d', 'a', 'b', 'c']],
    });
  });

  test('pinned tabs stay first', () => {
    assert({
      given: 'an unpinned tab dropped onto a pinned one, and an unknown id',
      should: 'keep the pinned run first, and change nothing for the unknown',
      actual: [ids(moveTab([pinned(a), b, c], 'c', 'a')), ids(moveTab([a, b], 'x', 'a'))],
      expected: [['a', 'c', 'b'], ['a', 'b']],
    });
  });
});

describe('roveTabIndex() (IMX-6.6)', () => {
  test('arrows, Home and End move between tabs, wrapping', () => {
    assert({
      given: 'four tabs focused on the second, then the last',
      should: 'step right and left, wrap at the ends, and jump to the ends',
      actual: [
        roveTabIndex(1, 4, 'ArrowRight'),
        roveTabIndex(1, 4, 'ArrowLeft'),
        roveTabIndex(3, 4, 'ArrowRight'),
        roveTabIndex(0, 4, 'ArrowLeft'),
        roveTabIndex(2, 4, 'Home'),
        roveTabIndex(1, 4, 'End'),
        roveTabIndex(1, 4, 'Enter'),
      ],
      expected: [2, 0, 0, 3, 0, 3, null],
    });
  });
});

describe('tabMenuItems() (IMX-6.6)', () => {
  test('the items a tab offers', () => {
    assert({
      given: 'the middle of three tabs, unpinned; the last; a pinned one',
      should: 'offer Close, Close others, Close to the right and Pin; leave Close to the right off the last; Unpin on a pinned tab',
      actual: [
        tabMenuItems({ index: 1, count: 3, pinned: false }),
        tabMenuItems({ index: 2, count: 3, pinned: false }),
        tabMenuItems({ index: 0, count: 3, pinned: true }),
      ],
      expected: [
        [['close', 'close-others', 'close-right'], ['pin']],
        [['close', 'close-others'], ['pin']],
        [['close', 'close-others', 'close-right'], ['unpin']],
      ],
    });
  });

  test('a lone tab has nothing else to close', () => {
    assert({
      given: 'the only tab',
      should: 'offer Close and Pin',
      actual: tabMenuItems({ index: 0, count: 1, pinned: false }),
      expected: [['close'], ['pin']],
    });
  });
});
