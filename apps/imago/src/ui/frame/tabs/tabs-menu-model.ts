// A tab's menu and arrangement (IMX-6.6), as classic's tab bar (apps/web TabItem.tsx and
// useTabsStore) offers them: Close, Close others, Close to the right, Pin and Unpin; pinned tabs
// sit first, have no close button and survive Close others and Close to the right.

import type { Tab, TabStrip } from './tabs-model';

/** The closed tabs' result: what is left, and the tab to move to when the active one closed. */
export type Closed = { readonly tabs: readonly Tab[]; readonly next: Tab | null };

const closeWhere = (strip: TabStrip, id: string, keep: (tab: Tab, index: number) => boolean): Closed => {
  const kept = strip.tabs.find((tab) => tab.id === id);
  if (kept === undefined) return { tabs: strip.tabs, next: null };
  const tabs = strip.tabs.filter(keep);
  const activeStays = strip.active === null || tabs.some((tab) => tab.id === strip.active);
  return { tabs, next: activeStays ? null : kept };
};

/** Closes every tab but this one and the pinned. */
export const closeOtherTabs = (strip: TabStrip, id: string): Closed =>
  closeWhere(strip, id, (tab) => tab.id === id || tab.pinned === true);

/** Closes the tabs after this one, but the pinned. */
export const closeTabsToRight = (strip: TabStrip, id: string): Closed => {
  const at = strip.tabs.findIndex((tab) => tab.id === id);
  return closeWhere(strip, id, (tab, index) => index <= at || tab.pinned === true);
};

/** Pinned tabs first, each run in its own order. */
const pinnedFirst = (tabs: readonly Tab[]): readonly Tab[] => [
  ...tabs.filter((tab) => tab.pinned === true),
  ...tabs.filter((tab) => tab.pinned !== true),
];

const withPin = (tabs: readonly Tab[], id: string, pinned: boolean): readonly Tab[] =>
  pinnedFirst(
    tabs.map((tab) => {
      if (tab.id !== id) return tab;
      if (pinned) return { ...tab, pinned: true };
      const { pinned: _drop, ...rest } = tab;
      return rest;
    }),
  );

/** Pins a tab: it joins the end of the pinned run. */
export const pinTab = (tabs: readonly Tab[], id: string): readonly Tab[] => withPin(tabs, id, true);

/** Unpins a tab: it leads the unpinned tabs. */
export const unpinTab = (tabs: readonly Tab[], id: string): readonly Tab[] => {
  const unpinned = withPin(tabs, id, false);
  const tab = unpinned.find((entry) => entry.id === id);
  if (tab === undefined) return tabs;
  const rest = unpinned.filter((entry) => entry.id !== id);
  const at = rest.filter((entry) => entry.pinned === true).length;
  return [...rest.slice(0, at), tab, ...rest.slice(at)];
};

/** A dragged tab dropped on another's place, as a sortable list moves it; the pinned run stays first. */
export const moveTab = (tabs: readonly Tab[], fromId: string, toId: string): readonly Tab[] => {
  const from = tabs.findIndex((tab) => tab.id === fromId);
  const to = tabs.findIndex((tab) => tab.id === toId);
  if (from < 0 || to < 0 || from === to) return tabs;
  const next = [...tabs];
  const [moved] = next.splice(from, 1);
  if (moved === undefined) return tabs;
  next.splice(to, 0, moved);
  return pinnedFirst(next);
};

/** Where an arrow, Home or End moves focus in a row of `count` tabs; null for any other key. */
export const roveTabIndex = (index: number, count: number, key: string): number | null => {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowRight':
      return (index + 1) % count;
    case 'ArrowLeft':
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
};

export type TabMenuItem = 'close' | 'close-others' | 'close-right' | 'pin' | 'unpin';

export const TAB_MENU_LABELS: Readonly<Record<TabMenuItem, string>> = {
  close: 'Close',
  'close-others': 'Close others',
  'close-right': 'Close to the right',
  pin: 'Pin tab',
  unpin: 'Unpin tab',
};

/**
 * The items a tab's menu offers, in groups, as classic's: Close (a pinned tab too, which has no
 * close button), Close others and Close to the right where there are such tabs, then Pin or Unpin.
 */
export const tabMenuItems = (tab: { readonly index: number; readonly count: number; readonly pinned: boolean }): readonly (readonly TabMenuItem[])[] => {
  const closes: TabMenuItem[] = [
    'close',
    ...(tab.count > 1 ? (['close-others'] as const) : []),
    ...(tab.index < tab.count - 1 ? (['close-right'] as const) : []),
  ];
  return [closes, [tab.pinned ? 'unpin' : 'pin']];
};
