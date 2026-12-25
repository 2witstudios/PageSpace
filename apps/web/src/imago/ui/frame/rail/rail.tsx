'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { isNativeApp } from '@/lib/capacitor-bridge';
import { ObjectMenu } from '../../components/object-menu/object-menu';
import { objectMenuLabel } from '../../components/object-menu/object-menu-model';
import { scopeDriveOf } from '../drives/section-scope';
import { useObjectMenuGestures } from '../../components/object-menu/use-object-menu';
import { MenuAnchor } from '../../components/object-menu/menu-anchor';
import { dispatch, transactions } from '../../store/transactions';
import { isHideableSection, type PaneLayout, type Stage } from '../stage/stage';
import { useUnreadBadges } from '../../messages/use-messages/use-messages';
import { useNotificationCount } from './notification-count';
import { NotificationBell } from './notification-bell';
import {
  activeRailItem,
  activeRailPlace,
  moreItems,
  railDrive,
  railHref,
  railItems,
  secondaryItems,
  sectionCounts,
  settingsItem,
} from './rail-items';
import { renderRail } from './rail.render';
import { attachRailTooltips } from './rail-tooltip';
import { useDisclosure } from '../disclosure/use-disclosure';
import { focusFirstMenuItem } from '../disclosure/menu-keys';

export type RailProps = {
  readonly stage: Stage;
  readonly layout: PaneLayout;
  /** Imago's sheet is open over the page. */
  readonly imagoOver?: boolean;
  /** Where the spine links on the stages that name no drive (DMs, the account). */
  readonly homeDriveId: string | null;
  /** The Hello screen is open, so the spine shows only the drive and the account. */
  readonly quiet?: boolean;
  /** The drive switcher's tile, above Search. */
  readonly brand: ReactNode;
  /** Void action, as a section's link is followed: the shell shows it before its route arrives. */
  readonly onGo?: (href: string) => void;
  /** The avatar menu, at the foot. */
  readonly footer: ReactNode;
};

/**
 * A spine tile's menu (IMX-6.8): Open in new tab, from right-click, long-press and the menu key,
 * anchored at the tile. A tile with nowhere to go has none, and neither does the native app,
 * where a new tab is Safari without the session.
 */
export function RailTileMenu({ label, href, children }: { readonly label: string; readonly href: string | null; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const gestures = useObjectMenuGestures(() => {
    if (!isNativeApp()) setOpen(true);
  });
  if (href === null) return children;
  const name = objectMenuLabel(label);
  return (
    <div className="relative" {...gestures}>
      {children}
      <ObjectMenu
        label={name}
        groups={[[{ kind: 'link', key: 'open-new-tab', label: 'Open in new tab', icon: 'arrowUpRight', href, newTab: true }]]}
        open={open}
        onOpenChange={setOpen}
        align="start"
        trigger={<MenuAnchor />}
      />
    </div>
  );
}

/**
 * Binds the spine to the URL's stage, the store and apps/web's counts (unread messages and
 * notifications), which realtime keeps live on every stage. The shell mounts it once, so the
 * counts' requests survive every navigation.
 */
export function Rail({ stage, layout, imagoOver = false, homeDriveId, quiet = false, onGo, brand, footer }: RailProps) {
  const { badges } = useUnreadBadges();
  const notifications = useNotificationCount();
  const driveId = railDrive(stage, homeDriveId);
  const { section } = stage;
  const foldImago = () => {
    if (imagoOver) dispatch(transactions.foldImago, undefined);
  };
  const showList = () => {
    if (isHideableSection(section)) dispatch(transactions.expandSection, section);
    foldImago();
  };
  // The active tile shows and hides its list, leaving an open page open; with Imago's sheet over
  // the page it folds that first.
  const toggleList = () => {
    if (imagoOver) foldImago();
    else if (isHideableSection(section)) dispatch(transactions.collapseSection, section);
  };
  // The calendar's tile opens its screen, so with that closed it stays a link.
  const opensScreen = section === 'calendar' && stage.object === null;
  const toggles = !opensScreen && (layout.listHidden || layout.list !== 'closed');
  const onReopen = opensScreen ? undefined : layout.listHidden ? showList : toggles ? toggleList : undefined;

  useEffect(() => attachRailTooltips(), []);

  // More closes on Escape, a press outside it and a choice; opened, focus enters its first item.
  const more = useDisclosure();
  useEffect(() => {
    if (more.open) focusFirstMenuItem(more.ref.current?.querySelector<HTMLElement>('[role="menu"]') ?? null);
  }, [more.open, more.ref]);

  const items = railItems(driveId).map((item) => ({ ...item, href: railHref(item.href, stage) }));
  const tools = secondaryItems(driveId).map((item) => ({ ...item, href: railHref(item.href, stage) }));
  const housekeeping = moreItems(driveId).map((item) => ({ ...item, href: railHref(item.href, stage) }));
  const settings = settingsItem(driveId);

  return renderRail({
    quiet,
    items,
    tools,
    more: housekeeping,
    moreMenu: { open: more.open, onToggle: more.setOpen, onPick: () => more.setOpen(false), ref: more.ref },
    settings,
    activeId: activeRailItem(stage),
    activeAt: activeRailPlace(stage),
    unread: sectionCounts(badges),
    bell: <NotificationBell count={notifications} current={stage.section === 'notifications'} />,
    onSearch: () => dispatch(transactions.openPalette, scopeDriveOf(stage) === null),
    onReopen,
    listShown: toggles ? !layout.listHidden : undefined,
    onNavigate: (id) => {
      // More's current tool may already be at this address, so its list is shown here.
      if (id === section && layout.listHidden) showList();
      // A section always arrives with its list, even one hidden there before.
      else dispatch(transactions.expandSection, id);
      const href = [...items, ...tools, ...housekeeping, settings].find((item) => item.id === id)?.href;
      if (href) onGo?.(href);
    },
    brand,
    footer,
    withTileMenu: (entry, tile) => (
      <RailTileMenu label={entry.label} href={entry.href}>
        {tile}
      </RailTileMenu>
    ),
  });
}
