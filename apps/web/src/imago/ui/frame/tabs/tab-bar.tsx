'use client';

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type SyntheticEvent } from 'react';
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, horizontalListSortingStrategy, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { objectMenuLabel, type ObjectMenuGroups } from '../../components/object-menu/object-menu-model';
import { useObjectMenu } from '../../components/object-menu/use-object-menu';
import { MenuAnchor } from '../../components/object-menu/menu-anchor';
import { TAB_MENU_LABELS, roveTabIndex, tabMenuItems, type TabMenuItem } from './tabs-menu-model';
import { useRouter } from '@/imago/routing/navigation';
import useSWR from 'swr';
import { agentIdOf } from '../../metal/page-icon';
import { pageTypeIcons } from '../../components/page-type-icon/page-type-icon';
import { dispatch, transactions } from '../../store/transactions';
import { pageKey } from '../../files/page-object/page-object';
import type { Stage } from '../stage/stage';
import { activeTabOf, createTabId, stepTab } from './tabs-model';
import { useOpenTabs } from './use-open-tabs';
import { requestNewTab, useNewTabClicks } from './use-new-tab-clicks';
import { pageTabOf, tabLabelFor } from './tab-label';
import { renderTab, renderTabBar, type TabRenderProps } from './tab-bar.render';
import { isTypingTarget, tabHotkeyOf } from '../hotkeys/hotkeys';
import type { OpenTabs, TabArrangement } from './use-open-tabs';

type TabItemProps = {
  readonly id: string;
  readonly path: string;
  readonly selected: boolean;
  readonly pinned: boolean;
  readonly focusable: boolean;
  /** Its place in the strip, for the menu's Close to the right. */
  readonly index: number;
  readonly count: number;
  readonly onOpen: () => void;
  readonly actions: TabActions;
};

/** What a tab's menu does, by tab id (IMX-6.6). */
type TabActions = Pick<OpenTabs & TabArrangement, 'close' | 'closeOthers' | 'closeToRight' | 'pin' | 'unpin'>;

type TabLook = Pick<TabRenderProps, 'title' | 'icon' | 'hue' | 'agentId'>;

const runOf = (item: TabMenuItem, id: string, actions: TabActions): (() => void) => {
  switch (item) {
    case 'close':
      return () => actions.close(id);
    case 'close-others':
      return () => actions.closeOthers(id);
    case 'close-right':
      return () => actions.closeToRight(id);
    case 'pin':
      return () => actions.pin(id);
    case 'unpin':
      return () => actions.unpin(id);
  }
};

/** Only events that start in the pill itself: React bubbles the menu's portalled keys here too. */
const fromPill = (event: SyntheticEvent): boolean =>
  event.target instanceof Node && event.currentTarget instanceof Node && event.currentTarget.contains(event.target);

/**
 * The pill's handlers: the menu's gestures, then dnd-kit's for the same event, so the keyboard
 * sensor's onKeyDown does not replace Shift+F10 and the touch sensor does not replace long-press.
 */
const withDrag = (gestures: Record<string, (event: never) => void>, listeners: ReturnType<typeof useSortable>['listeners']) => {
  const merged: Record<string, (event: SyntheticEvent) => void> = { ...(gestures as Record<string, (event: SyntheticEvent) => void>) };
  for (const [name, drag] of Object.entries(listeners ?? {})) {
    const own = merged[name];
    merged[name] = (event) => {
      own?.(event);
      if (!event.defaultPrevented && fromPill(event)) (drag as (event: SyntheticEvent) => void)(event);
    };
  }
  return merged;
};

/**
 * One pill: draggable to reorder (a mouse drag of 6px; on touch, a hold of 250ms then a move,
 * which cancels the 500ms long-press menu; on a keyboard, Space picks it up, arrows move it, Space
 * drops it and Escape cancels), and its menu from right-click, long-press, Shift+F10 and the menu
 * key, anchored at the pill.
 */
function TabPill({ look, ...props }: TabItemProps & { readonly look: TabLook }) {
  const { id, index, count, pinned, actions } = props;
  const { attributes: _drag, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const menu = useObjectMenu();
  const label = objectMenuLabel(look.title);
  const groups: ObjectMenuGroups = tabMenuItems({ index, count, pinned }).map((group) =>
    group.map((item) => ({ kind: 'action', key: item, label: TAB_MENU_LABELS[item], onSelect: runOf(item, id, actions) })),
  );
  return renderTab({
    ...look,
    path: props.path,
    selected: props.selected,
    pinned,
    focusable: props.focusable,
    onOpen: props.onOpen,
    onClose: () => actions.close(id),
    row: {
      ref: setNodeRef,
      style: { transform: CSS.Translate.toString(transform), transition, zIndex: isDragging ? 1 : undefined },
      ...withDrag(menu.gestures, listeners),
    },
    menu: (
      <ObjectMenu
        label={label}
        groups={groups}
        open={menu.open}
        onOpenChange={menu.setOpen}
        align="start"
        trigger={<MenuAnchor />}
      />
    ),
  });
}

/** A page tab's title and type come from the page API, sharing the page view's cache. */
function PageTab({ pageId, ...props }: TabItemProps & { readonly pageId: string }) {
  const { data, error } = useSWR<unknown>(pageKey(pageId));
  const page = pageTabOf(data);
  const agentId = page === null ? undefined : agentIdOf({ id: pageId, type: page.type });
  const look = page === null ? { icon: 'page' as const, hue: null } : pageTypeIcons[page.type];
  return <TabPill {...props} look={{ title: page?.title ?? (error === undefined ? 'Loading…' : 'Page not found'), icon: look.icon, hue: look.hue, agentId }} />;
}

function TabItem(props: TabItemProps) {
  const label = tabLabelFor(props.path);
  if (label.kind === 'page') return <PageTab {...props} pageId={label.pageId} />;
  if (label.kind === 'conversation') return <TabPill {...props} look={{ title: 'Direct message', icon: 'messages', hue: null }} />;
  if (label.kind === 'home') return <TabPill {...props} look={{ title: 'New tab', icon: 'home', hue: null }} />;
  return <TabPill {...props} look={{ title: label.title, icon: label.icon ?? 'settings', hue: null }} />;
}

/** The tabs of a tablist, in order. */
const tabsIn = (list: HTMLElement): HTMLElement[] => [...list.querySelectorAll<HTMLElement>('[role="tab"]')];

/**
 * The tablist's keys (IMX-6.6): arrows, Home and End move focus between the tabs (Enter opens
 * one), Delete closes the focused tab and focus moves to its neighbour. While a tab is picked up
 * for a keyboard reorder the arrows are the drag's, so they leave focus alone.
 */
const tabsKeyDown = (open: OpenTabs, dragging: boolean) => (event: ReactKeyboardEvent<HTMLDivElement>) => {
  if (dragging) return;
  const list = event.currentTarget;
  const tabs = tabsIn(list);
  const pill = event.target instanceof Element ? event.target.closest('[data-tab-path]') : null;
  const at = tabs.findIndex((tab) => pill?.contains(tab));
  if (at < 0) return;
  if (event.key === 'Delete') {
    const closing = open.tabs[at];
    if (closing === undefined) return;
    event.preventDefault();
    open.close(closing.id);
    setTimeout(() => {
      const left = tabsIn(list);
      left[Math.min(at, left.length - 1)]?.focus();
    }, 0);
    return;
  }
  const next = roveTabIndex(at, tabs.length, event.key);
  if (next === null) return;
  event.preventDefault();
  tabs[next]?.focus();
};

export type TabBarProps = {
  readonly stage: Stage;
  /** Whose tabs these are: a drive or All drives. */
  readonly driveKey: string;
  /** The scope's Chat address, where New tab opens; null with no drive, when New tab asks what to create. */
  readonly homeHref: string | null;
};

/**
 * The open-pages tab bar (IMC-1.5). Browser-style, as in classic: a navigation loads into the
 * active tab, and Back and Forward step through that tab's own history (off a tab, on a section
 * or the chat, Back returns to the active tab). New tab opens a tab on the scope's Chat address, as a
 * browser's does, and what opens next loads into it; ⌘/Ctrl-click and middle-click open pages
 * in background tabs. Tabs persist per scope under imago's own key.
 */
/**
 * Classic's tab keys on a hardware keyboard (an iPad's too), honouring /account/hotkeys: Ctrl-Tab and
 * Ctrl-Shift-Tab step through the tabs, ⌘1–⌘9 open one, ⌘W closes the active one, Alt-T
 * opens a new one.
 */
function useTabHotkeys(open: OpenTabs, onNew: () => void): void {
  const router = useRouter();
  const latest = useRef({ ...open, onNew });
  latest.current = { ...open, onNew };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const hotkey = tabHotkeyOf(event, isTypingTarget(event.target));
      if (hotkey === null) return;
      if (hotkey.kind === 'new') {
        event.preventDefault();
        latest.current.onNew();
        return;
      }
      const { tabs, activeId, select, close } = latest.current;
      const at = tabs.findIndex((tab) => tab.id === activeId);
      if (hotkey.kind === 'close') {
        if (activeId === null) return;
        event.preventDefault();
        close(activeId);
        return;
      }
      // With no active tab, the next is the first and the previous the last.
      const from = at >= 0 ? at : hotkey.kind === 'step' && hotkey.step === -1 ? 0 : -1;
      const target =
        hotkey.kind === 'go' ? tabs[hotkey.index] : tabs.length === 0 ? undefined : tabs[(from + hotkey.step + tabs.length) % tabs.length];
      event.preventDefault();
      if (target === undefined) return;
      select(target.id);
      router.push(target.path);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [router]);
}

export function TabBar({ stage, driveKey, homeHref }: TabBarProps) {
  const router = useRouter();
  const open = useOpenTabs(stage, driveKey);
  useNewTabClicks(stage);
  const onNew = () => {
    if (homeHref === null) return requestNewTab();
    dispatch(transactions.openNewTab, { path: homeHref, id: createTabId() });
    router.push(homeHref);
  };
  useTabHotkeys(open, onNew);

  const active = activeTabOf({ tabs: open.tabs, active: open.activeId });
  const onTab = active !== null && active.path === open.address;
  const back = onTab ? stepTab(active, 'back') : active;
  const forward = onTab ? stepTab(active, 'forward') : null;

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // Shorter than the 500ms long-press: a held finger that then moves drags (and the move cancels
    // the menu); one held still gets the menu.
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    // Space only: Enter keeps opening the tab.
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: ['Space'], cancel: ['Escape'], end: ['Space', 'Enter'] },
    }),
  );
  const [dragging, setDragging] = useState(false);
  const [trough, setTrough] = useState<HTMLDivElement | null>(null);
  // The tablist scrolls once its tabs are at their smallest: keep the one on screen in view.
  const currentId = open.tabs.find((tab) => open.isCurrent(tab))?.id ?? null;
  useEffect(() => {
    if (currentId === null) return;
    trough?.querySelector('[role="tab"][aria-selected="true"]')?.closest('[data-tab-path]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [trough, currentId, open.tabs.length]);
  const noneSelected = !open.tabs.some((tab) => open.isCurrent(tab));
  const positionOf = (id: string | number): string => `${open.tabs.findIndex((tab) => tab.id === id) + 1} of ${open.tabs.length}`;
  const announcements: Announcements = {
    onDragStart: ({ active: picked }) => `Picked up tab ${positionOf(picked.id)}.`,
    onDragOver: ({ over }) => (over === null ? undefined : `Tab is over position ${positionOf(over.id)}.`),
    onDragEnd: ({ over }) => (over === null ? 'Tab dropped.' : `Tab dropped at position ${positionOf(over.id)}.`),
    onDragCancel: () => 'Reorder cancelled.',
  };
  const onDragEnd = ({ active: dragged, over }: DragEndEvent) => {
    setDragging(false);
    if (over !== null && dragged.id !== over.id) open.move(String(dragged.id), String(over.id));
  };

  return renderTabBar({
    tabs: (
      <DndContext
        id="imago-tab-bar"
        sensors={sensors}
        collisionDetection={closestCenter}
        // The live region sits in the trough, beside the tablist, never in it.
        accessibility={{ container: trough ?? undefined, announcements }}
        onDragStart={() => setDragging(true)}
        onDragCancel={() => setDragging(false)}
        onDragEnd={onDragEnd}
      >
        <SortableContext items={open.tabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
          {open.tabs.map((tab, index) => (
            <TabItem
              key={tab.id}
              id={tab.id}
              path={tab.path}
              index={index}
              count={open.tabs.length}
              pinned={tab.pinned === true}
              selected={open.isCurrent(tab)}
              focusable={open.isCurrent(tab) || (noneSelected && index === 0)}
              onOpen={() => open.select(tab.id)}
              actions={open}
            />
          ))}
        </SortableContext>
      </DndContext>
    ),
    ref: setTrough,
    onTabsKeyDown: tabsKeyDown(open, dragging),
    canBack: back !== null,
    canForward: forward !== null,
    onBack: () => {
      if (back === null) return;
      if (onTab) dispatch(transactions.stepBack, undefined);
      router.push(back.path);
    },
    onForward: () => {
      if (forward === null) return;
      dispatch(transactions.stepForward, undefined);
      router.push(forward.path);
    },
    onNew,
  });
}
