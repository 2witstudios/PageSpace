'use client';

import { useEffect, useRef } from 'react';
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
import { renderTab, renderTabBar } from './tab-bar.render';
import { isTypingTarget, tabHotkeyOf } from '../hotkeys/hotkeys';
import type { OpenTabs } from './use-open-tabs';

type TabItemProps = {
  readonly path: string;
  readonly selected: boolean;
  readonly onOpen: () => void;
  readonly onClose: () => void;
};

/** A page tab's title and type come from the page API, sharing the page view's cache. */
function PageTab({ path, pageId, selected, onOpen, onClose }: TabItemProps & { readonly pageId: string }) {
  const { data } = useSWR<unknown>(pageKey(pageId));
  const page = pageTabOf(data);
  const imago = useImagoPageId() === pageId;
  const look = page === null ? { icon: 'page' as const, hue: null } : pageTypeIcons[page.type];
  return renderTab({ path, title: page?.title ?? 'Loading…', icon: look.icon, hue: look.hue, imago, selected, onOpen, onClose });
}

function TabItem(props: TabItemProps) {
  const label = tabLabelFor(props.path);
  if (label.kind === 'page') return <PageTab {...props} pageId={label.pageId} />;
  if (label.kind === 'conversation') return renderTab({ ...props, title: 'Direct message', icon: 'messages', hue: null });
  if (label.kind === 'home') return renderTab({ ...props, title: 'New tab', icon: 'home', hue: null });
  return renderTab({ ...props, title: label.title, icon: label.icon ?? 'settings', hue: null });
}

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

  return renderTabBar({
    tabs: open.tabs.map((tab) => (
      <TabItem
        key={tab.id}
        path={tab.path}
        selected={open.isCurrent(tab)}
        onOpen={() => open.select(tab.id)}
        onClose={() => open.close(tab.id)}
      />
    )),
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
