'use client';

import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { DndContext, MouseSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { objectMenuLabel, type ObjectMenuGroups } from '../../components/object-menu/object-menu-model';
import { useObjectMenu } from '../../components/object-menu/use-object-menu';
import { MenuAnchor } from '../../components/object-menu/menu-anchor';
import { TAB_MENU_LABELS, roveTabIndex, tabMenuItems, type TabMenuItem } from './tabs-menu-model';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import { pageTypeIcons } from '../../components/page-type-icon/page-type-icon';
import { useImagoPageId } from '../../chat/use-chat-data/use-chat-data';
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

type TabLook = Pick<TabRenderProps, 'title' | 'icon' | 'hue' | 'imago'>;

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

/**
 * One pill: draggable to reorder (a mouse drag; a tap still opens it), and its menu from
 * right-click, long-press on touch, Shift+F10 and the menu key, anchored at the pill.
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
      ...menu.gestures,
      ...listeners,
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
  const { data } = useSWR<unknown>(pageKey(pageId));
  const page = pageTabOf(data);
  const imago = useImagoPageId() === pageId;
  const look = page === null ? { icon: 'page' as const, hue: null } : pageTypeIcons[page.type];
  return <TabPill {...props} look={{ title: page?.title ?? 'Loading…', icon: look.icon, hue: look.hue, imago }} />;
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
 * The tablist's keys (IMX-6.6): arrows, Home and End move focus between the tabs (Enter or Space
 * opens one), Delete closes the focused tab and focus moves to its neighbour.
 */
const tabsKeyDown = (open: OpenTabs) => (event: ReactKeyboardEvent<HTMLDivElement>) => {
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
 * Ctrl-Shift-Tab step through the tabs, ⌘1–⌘9 open one, ⌘W closes the active one.
 */
function useTabHotkeys(open: OpenTabs): void {
  const router = useRouter();
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const hotkey = tabHotkeyOf(event, isTypingTarget(event.target));
      if (hotkey === null) return;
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
  useTabHotkeys(open);

  const active = activeTabOf({ tabs: open.tabs, active: open.activeId });
  const onTab = active !== null && active.path === open.address;
  const back = onTab ? stepTab(active, 'back') : active;
  const forward = onTab ? stepTab(active, 'forward') : null;

  const sensors = useSensors(useSensor(MouseSensor, { activationConstraint: { distance: 6 } }));
  const noneSelected = !open.tabs.some((tab) => open.isCurrent(tab));
  const onDragEnd = ({ active: dragged, over }: DragEndEvent) => {
    if (over !== null && dragged.id !== over.id) open.move(String(dragged.id), String(over.id));
  };

  return renderTabBar({
    tabs: (
      <DndContext id="imago-tab-bar" sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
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
    onTabsKeyDown: tabsKeyDown(open),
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
    onNew: () => {
      if (homeHref === null) return requestNewTab();
      dispatch(transactions.openNewTab, { path: homeHref, id: createTabId() });
      router.push(homeHref);
    },
  });
}
