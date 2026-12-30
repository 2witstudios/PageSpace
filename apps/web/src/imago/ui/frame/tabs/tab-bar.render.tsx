import Link from '@/imago/routing/link';
import type { HTMLAttributes, KeyboardEvent, ReactNode, Ref } from 'react';
import type { IconName } from '../../components/icon/icon-names';
import { renderIcon } from '../../components/icon/icon.render';
import { renderPageIcon } from '../../metal/page-icon';
import { tabBarClass, tabClass, tabCloseClass, tabControlClass, tabLinkClass, tabListClass, tabTitleClass } from './tab-bar-class';

/** What the pill carries from its container: drag (ref, style, listeners) and the menu's gestures. */
export type TabRowProps = HTMLAttributes<HTMLDivElement> & { readonly ref?: Ref<HTMLDivElement> };

export type TabRenderProps = {
  readonly path: string;
  readonly title: string;
  readonly icon: IconName;
  /** The type hue class (text-type-*), or none for screens. */
  readonly hue: string | null;
  /** An agent page: its orb in place of the type icon. */
  readonly agentId?: string | undefined;
  readonly selected: boolean;
  /** Pinned (IMX-6.6): its icon alone, no close button. */
  readonly pinned?: boolean;
  /** In the tab order: the selected tab, or the first when none is (roving tabindex). */
  readonly focusable?: boolean;
  /** The tab's link was followed: make it the active tab. */
  readonly onOpen: () => void;
  readonly onClose: () => void;
  /** The tab's menu (Close, Close others, Close to the right, Pin), anchored in the pill. */
  readonly menu?: ReactNode;
  readonly row?: TabRowProps;
};

/**
 * One tab: a pill holding the tab itself (a link with its type icon and title), its close control
 * and its menu's anchor. The tab holds nothing interactive; the × and the anchor sit beside it,
 * out of the tab order and hidden from the tablist, which may hold only tabs: the keyboard closes
 * with Delete or ⌘/Ctrl+W, and Shift+F10 or the menu key opens the menu.
 */
export function renderTab(props: TabRenderProps): ReactNode {
  const { path, title, icon, hue, agentId, selected, pinned = false, focusable = selected, onOpen, onClose, menu, row } = props;
  return (
    <div {...row} className={tabClass(selected, pinned)} data-tab-path={path} data-pinned={pinned ? '' : undefined}>
      <Link
        href={path}
        prefetch={true}
        role="tab"
        aria-selected={selected}
        tabIndex={focusable ? 0 : -1}
        aria-label={pinned ? title : undefined}
        title={pinned ? title : undefined}
        draggable={false}
        className={tabLinkClass}
        onClick={(event) => !event.defaultPrevented && onOpen()}
      >
        <span className={hue ?? 'text-ink-muted'} aria-hidden="true">
          {renderPageIcon({ icon, size: 14, agentId })}
        </span>
        {pinned ? null : <span className={tabTitleClass}>{title}</span>}
      </Link>
      {pinned ? null : (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          className={tabCloseClass(selected)}
          title={`Close ${title}`}
          onClick={onClose}
        >
          {renderIcon({ name: 'close', size: 10 })}
        </button>
      )}
      {menu}
    </div>
  );
}

export type TabBarRenderProps = {
  /** The trough, where the reorder's live region is placed (outside the tablist). */
  readonly ref?: Ref<HTMLDivElement>;
  readonly tabs: ReactNode;
  /** Arrow keys, Home and End move between the tabs; Delete closes one (IMX-6.6). */
  readonly onTabsKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly canBack: boolean;
  readonly canForward: boolean;
  readonly onBack: () => void;
  readonly onForward: () => void;
  readonly onNew: () => void;
};

/**
 * The tab bar (SPEC v3.3): Back and Forward, the open tabs (a tablist of their own, so the
 * controls are not in it), and New tab. It spans every column at the top of the stage sheet, the
 * whole trough a window drag region on desktop.
 */
export function renderTabBar(props: TabBarRenderProps): ReactNode {
  return (
    <div ref={props.ref} data-desktop-drag="" className={tabBarClass}>
      <div className="flex items-center gap-1 pr-2">
        <button type="button" className={tabControlClass} aria-label="Back" title="Back" disabled={!props.canBack} onClick={props.onBack}>
          {renderIcon({ name: 'chevronLeft', size: 15 })}
        </button>
        <button type="button" className={tabControlClass} aria-label="Forward" title="Forward" disabled={!props.canForward} onClick={props.onForward}>
          {renderIcon({ name: 'chevronRight', size: 15 })}
        </button>
      </div>
      <div
        role="tablist"
        aria-label="Open pages"
        aria-orientation="horizontal"
        data-desktop-drag=""
        className={tabListClass}
        onKeyDown={props.onTabsKeyDown}
      >
        {props.tabs}
      </div>
      <button type="button" className={`${tabControlClass} ml-1`} aria-label="New tab" title="New tab" onClick={props.onNew}>
        {renderIcon({ name: 'plus', size: 14 })}
      </button>
      {/* Always some empty strip, so a window full of tabs can still be dragged. Marked itself, and
          after the tabs: Chromium counts tabs scrolled out of the list as lying over it. */}
      <div data-desktop-drag="" className="min-w-tab-min flex-1" />
    </div>
  );
}
