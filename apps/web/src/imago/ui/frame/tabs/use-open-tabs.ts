'use client';

import { useRouter } from '@/imago/routing/navigation';
import { useEffect, useRef } from 'react';
import { useUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { onPagePersonChange, onPersonChange } from '@/lib/auth/session-end';
import type { UiState } from '../../store/state';
import type { Stage } from '../stage/stage';
import { useRouteAddress } from '../drives/use-section-scope';
import { useHomeDriveId } from '../drives/home-drive-context';
import { closeOtherTabs, closeTabsToRight, moveTab, pinTab, unpinTab, type Closed } from './tabs-menu-model';
import { closeTab, createTabId, imagoPathOf, popDirection, sectionPath, serializeTabs, tabsStorageKey, type Tab } from './tabs-model';

// The frame's store outlives a sign-in on the same page: the tabs, the chat, the first run and unsaved edits are not the next person's.
// The tabs are kept in this browser, for whoever uses it; the others only here.
onPersonChange(() => {
  dispatch(transactions.setTabs, []);
});
onPagePersonChange(() => {
  dispatch(transactions.resetChat, undefined);
  dispatch(transactions.resetTour, undefined);
  dispatch(transactions.dropDocumentDrafts, undefined);
});

const selectTabs = (state: UiState) => state.resources.openTabs;
const selectActive = (state: UiState) => state.resources.activeTab;
const selectKey = (state: UiState) => state.resources.tabsKey;

/**
 * The browser's position in this window's history (the Navigation API), so a popstate can say
 * which way it went; null where the browser does not offer it.
 */
const historyIndex = (): number | null => {
  const navigation = (window as { navigation?: { currentEntry?: { index?: number } | null } }).navigation;
  const index = navigation?.currentEntry?.index;
  return typeof index === 'number' && index >= 0 ? index : null;
};

type Popped = { readonly path: string | null; readonly index: number | null };

/** localStorage, which can throw (private windows, blocked site data): tabs then live for the session. */
const storage = {
  read: (key: string): string | null => {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  write: (key: string, value: string): void => {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // The tabs still work for this window.
    }
  },
};

export type OpenTabs = {
  readonly tabs: readonly Tab[];
  /** The tab the viewer is in (its id), if any. */
  readonly activeId: string | null;
  readonly address: string;
  /** Whether a tab is the one on screen: the active tab, showing where the viewer is. */
  readonly isCurrent: (tab: Tab) => boolean;
  /** Makes a tab active; its link then navigates to it. */
  readonly select: (id: string) => void;
  /**
   * Closes one tab. Closing the one on screen moves to its neighbour; with none left it goes to
   * the section ('section', the tab bar) or stays put ('stay', the phone's open-pages sheet).
   */
  readonly close: (id: string, whenLast?: 'section' | 'stay') => void;
  /** Closes every tab and stays where the viewer is. */
  readonly closeAll: () => void;
};

/** What the tab bar's tab menu and drag do besides (IMX-6.6). */
export type TabArrangement = {
  /** Closes every tab but this one and the pinned. */
  readonly closeOthers: (id: string) => void;
  /** Closes the tabs after this one, but the pinned. */
  readonly closeToRight: (id: string) => void;
  readonly pin: (id: string) => void;
  readonly unpin: (id: string) => void;
  /** A dragged tab dropped on another's place. */
  readonly move: (fromId: string, toId: string) => void;
};

/**
 * The open tabs of a browsing scope, browser-style as in classic: a navigation loads the place into the
 * active tab as a step in that tab's own history (a new tab only when there is none, or one was
 * asked for), and tabs persist per browsing scope under imago's own key. The tab bar and the phone's
 * open-pages sheet both read them.
 */
export function useOpenTabs(stage: Stage, driveKey: string): OpenTabs & TabArrangement {
  const address = useRouteAddress();
  const homeDriveId = useHomeDriveId();
  const router = useRouter();
  const tabs = useUiState(selectTabs);
  const activeId = useUiState(selectActive);
  const loadedKey = useUiState(selectKey);
  const key = tabsStorageKey(driveKey);
  // Set by the browser's own Back or Forward: where it landed, so only the sync for that very
  // place moves within the active tab's history instead of adding a step.
  const popped = useRef<Popped | null>(null);
  // Where the browser was in its history at the last sync.
  const lastIndex = useRef<number | null>(null);

  useEffect(() => {
    const onPopState = () => {
      popped.current = { path: imagoPathOf(window.location.href, window.location.origin), index: historyIndex() };
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const landed = popped.current;
    popped.current = null;
    const pop = landed !== null && landed.path === address;
    const direction = pop ? popDirection(lastIndex.current, landed.index) : null;
    lastIndex.current = historyIndex();
    dispatch(transactions.syncTabs, {
      key,
      stored: storage.read(key),
      path: address,
      id: createTabId(),
      pop,
      direction,
    });
  }, [key, address]);

  // The tabs were just emptied (above), and the address has not changed: open its tab again.
  useEffect(
    () =>
      onPersonChange(() => {
        dispatch(transactions.syncTabs, { key, stored: null, path: address, id: createTabId(), pop: false });
      }),
    [key, address],
  );

  useEffect(() => {
    if (loadedKey === key) storage.write(key, serializeTabs({ tabs, active: activeId }));
  }, [tabs, activeId, loadedKey, key]);

  const isCurrent = (tab: Tab) => tab.id === activeId && tab.path === address;

  /**
   * Keeps what is left; when the tab on screen closed, the neighbour (`next`) becomes active and
   * opens, and with none it goes to the section ('section') or stays ('stay').
   */
  const settle = (result: Closed, onScreen: boolean, whenLast: 'section' | 'stay') => {
    dispatch(transactions.setTabs, result.tabs);
    // The neighbour becomes active even off screen (on a section or the chat), so the next
    // page loads into it rather than opening a tab.
    if (result.next !== null) dispatch(transactions.activateTab, result.next.id);
    if (!onScreen) return;
    if (result.next !== null) router.push(result.next.path);
    else if (whenLast === 'section') router.push(sectionPath(stage, homeDriveId));
  };
  const activeOnScreen = () => tabs.some((tab) => isCurrent(tab));

  return {
    tabs,
    activeId,
    address,
    isCurrent,
    select: (id) => dispatch(transactions.activateTab, id),
    close: (id, whenLast = 'section') => {
      const closing = tabs.find((tab) => tab.id === id);
      settle(closeTab({ tabs, active: activeId }, id), closing !== undefined && isCurrent(closing), whenLast);
    },
    closeAll: () => dispatch(transactions.setTabs, []),
    // The tab these keep is always left, so they only ever move to it ('stay' otherwise).
    closeOthers: (id) => settle(closeOtherTabs({ tabs, active: activeId }, id), activeOnScreen(), 'stay'),
    closeToRight: (id) => settle(closeTabsToRight({ tabs, active: activeId }, id), activeOnScreen(), 'stay'),
    pin: (id) => dispatch(transactions.setTabs, pinTab(tabs, id)),
    unpin: (id) => dispatch(transactions.setTabs, unpinTab(tabs, id)),
    move: (fromId, toId) => dispatch(transactions.setTabs, moveTab(tabs, fromId, toId)),
  };
}
