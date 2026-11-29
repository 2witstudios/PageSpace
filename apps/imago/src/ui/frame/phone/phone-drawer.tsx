'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import DriveSwitcherDialog from '@/retained/components/layout/navbar/DriveSwitcherDialog';
import { useMyOrganizations } from '@/retained/hooks/useMyOrganizations';
import { useUnreadBadges } from '../../messages/use-messages/use-messages';
import { useUiState } from '../../store/store';
import type { UiState } from '../../store/state';
import { dispatch, transactions } from '../../store/transactions';
import { AvatarMenu } from '../avatar-menu/avatar-menu';
import type { DriveSummary } from '../drives/drives';
import { useNotificationCount } from '../rail/notification-count';
import type { Stage } from '../stage/stage';
import {
  drawerCounts,
  drawerHousekeeping,
  drawerRows,
  drawerSectionFor,
  drawerUnread,
  openSidebarName,
  type DrawerSection,
} from './phone-drawer-model';
import { renderOpenSidebar, renderPhoneDrawer } from './phone-drawer.render';

const selectOpen = (state: UiState) => state.resources.phoneDrawerOpen;

const close = () => dispatch(transactions.closePhoneDrawer, undefined);

/** What Tab can reach inside the drawer, in document order. */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, summary, [tabindex]:not([tabindex="-1"])';

/**
 * Tab and Shift+Tab wrap inside the drawer, so focus never reaches the screen behind it. The
 * drive switcher's dialog is a portal: its keys bubble here through React but not through the
 * drawer's DOM, so they are left to its own trap.
 */
const trapFocus = (event: KeyboardEvent<HTMLDivElement>, panel: HTMLElement): void => {
  if (event.key !== 'Tab' || !(event.target instanceof Node) || !panel.contains(event.target)) return;
  const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
  const first = focusable[0];
  const last = focusable.at(-1);
  if (first === undefined || last === undefined) return;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === panel)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || active === panel)) {
    event.preventDefault();
    first.focus();
  }
};

export type PhoneDrawerProps = {
  /** The URL's stage: it picks the section the drawer opens on. */
  readonly stage: Stage;
  /** The drive the rows link into: the URL's, or Home on the driveless stages. */
  readonly driveId: string | null;
  /** That drive as the drive list has it, for the switcher's mark; undefined until listed. */
  readonly drive?: Pick<DriveSummary, 'name' | 'avatarUrl' | 'color' | 'orgId'>;
  /** The section's list in the drawer variant: the shell's left pane for it. */
  readonly list: (section: DrawerSection) => ReactNode;
};

/** The open drawer: mounted only while open, so each opening starts on the URL's section. */
function DrawerPanel({ stage, driveId, drive, list }: PhoneDrawerProps) {
  const { badges } = useUnreadBadges();
  const notifications = useNotificationCount();
  const { orgById } = useMyOrganizations();
  const [picked, setPicked] = useState<DrawerSection | null>(null);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switchMounted, setSwitchMounted] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const selected = picked ?? drawerSectionFor(stage);

  // Focus moves into the drawer on open and back to Open sidebar on close: the button that
  // opened it, or the one the screen behind now shows after a navigation closed it.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    return () => {
      const target = opener?.isConnected === true && opener.hasAttribute('data-phone-drawer-opener')
        ? opener
        : document.querySelector<HTMLElement>('[data-phone-drawer-opener]');
      target?.focus();
    };
  }, []);

  return renderPhoneDrawer({
    rows: drawerRows(driveId, selected, drawerCounts(badges)),
    onSelect: setPicked,
    onLand: close,
    drive: drive === undefined ? null : {
      name: drive.name,
      avatarUrl: drive.avatarUrl,
      color: drive.color,
      orgAvatarUrl: orgById(drive.orgId)?.avatarUrl ?? null,
    },
    onSwitch: () => {
      setSwitchMounted(true);
      setSwitchOpen((was) => !was);
    },
    switchOpen,
    switcher: switchMounted ? <DriveSwitcherDialog open={switchOpen} onOpenChange={setSwitchOpen} /> : null,
    onSearch: () => {
      close();
      dispatch(transactions.openPalette, undefined);
    },
    list: list(selected),
    account: <AvatarMenu active={stage.section === 'account'} drawer />,
    notifications: { href: '/notifications', unread: notifications, current: stage.section === 'notifications' },
    housekeeping: drawerHousekeeping(driveId),
    onDismiss: close,
    onKeyDown: (event) => {
      const element = panel.current;
      if (element === null) return;
      if (event.key === 'Escape' && event.target instanceof Node && element.contains(event.target)) {
        event.preventDefault();
        close();
        return;
      }
      trapFocus(event, element);
    },
    panelRef: panel,
  });
}

/**
 * The phone's left drawer, bound to the store's open state and the URL: any navigation (a new
 * path, or a Console pick that rewrites the query) closes it, as the narrow pane sheet does.
 */
export function PhoneDrawer(props: PhoneDrawerProps) {
  const open = useUiState(selectOpen);
  const pathname = usePathname();
  const search = useSearchParams()?.toString() ?? '';
  useEffect(() => {
    close();
  }, [pathname, search]);
  return open ? <DrawerPanel {...props} /> : null;
}

/** Open sidebar, bound to the store and to everything the drawer counts (messages, tasks, invites, mentions, notifications). */
export function OpenSidebar(): ReactNode {
  const { badges } = useUnreadBadges();
  const notifications = useNotificationCount();
  const open = useUiState(selectOpen);
  const unread = drawerUnread(drawerCounts(badges), notifications);
  return renderOpenSidebar({ unread, name: openSidebarName(unread), open, onOpen: () => dispatch(transactions.openPhoneDrawer, undefined) });
}
