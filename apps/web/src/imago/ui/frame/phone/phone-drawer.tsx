'use client';

import { usePathname, useSearchParams } from '@/imago/routing/navigation';
import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useMyOrganizations } from '@/imago/retained/hooks/useMyOrganizations';
import { useUnreadBadges } from '../../messages/use-messages/use-messages';
import { useUiState } from '../../store/store';
import type { UiState } from '../../store/state';
import { dispatch, transactions } from '../../store/transactions';
import { AvatarMenu } from '../avatar-menu/avatar-menu';
import { useDisclosure } from '../disclosure/use-disclosure';
import type { DriveSummary } from '../drives/drives';
import { useDriveSwitcher } from '../drives/use-drive-switcher';
import { useNotificationCount } from '../rail/notification-count';
import type { Stage } from '../stage/stage';
import {
  drawerCounts,
  drawerHousekeeping,
  drawerRows,
  drawerSectionFor,
  drawerUnread,
  type DrawerCounts,
  type DrawerSection,
} from './phone-drawer-model';
import { renderOpenSidebar, renderPhoneDrawer } from './phone-drawer.render';

const selectOpen = (state: UiState) => state.resources.phoneDrawerOpen;

const close = () => dispatch(transactions.closePhoneDrawer, undefined);

type PhoneCounts = { readonly sections: DrawerCounts; readonly notifications: number };

const PhoneCountsContext = createContext<PhoneCounts>({ sections: {}, notifications: 0 });

/**
 * apps/web's unread counts for the phone frame, read once: Open sidebar (in whichever head is on
 * screen) and the open drawer share these subscriptions rather than each refetching on every push.
 */
export function PhoneCountsProvider({ children }: { readonly children: ReactNode }) {
  const { badges } = useUnreadBadges();
  const notifications = useNotificationCount();
  return <PhoneCountsContext.Provider value={{ sections: drawerCounts(badges), notifications }}>{children}</PhoneCountsContext.Provider>;
}

/** What Tab could reach inside the drawer, in document order. */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, summary, [tabindex]:not([tabindex="-1"])';

/**
 * Whether Tab can land on it now: not inside a closed menu (its own summary still can), not
 * hidden and not inert. A closed footer menu's links are in the DOM but not reachable.
 */
const reachable = (element: HTMLElement): boolean => {
  const closed = element.closest('details:not([open])');
  if (closed !== null && element.closest('summary')?.parentElement !== closed) return false;
  return element.closest('[hidden], [inert], [aria-hidden="true"]') === null;
};

/**
 * Tab and Shift+Tab wrap inside the drawer, so focus never reaches the screen behind it. The
 * drive switcher's dialog is a portal: its keys bubble here through React but not through the
 * drawer's DOM, so they are left to its own trap.
 */
const trapFocus = (event: KeyboardEvent<HTMLDivElement>, panel: HTMLElement): void => {
  if (event.key !== 'Tab' || !(event.target instanceof Node) || !panel.contains(event.target)) return;
  const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(reachable);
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
function DrawerPanel({ stage, driveId, drive, list, open }: PhoneDrawerProps & { readonly open: boolean }) {
  const counts = useContext(PhoneCountsContext);
  const { orgById } = useMyOrganizations();
  const [picked, setPicked] = useState<DrawerSection | null>(null);
  const switcher = useDriveSwitcher();
  const settingsMenu = useDisclosure();
  const panel = useRef<HTMLDivElement>(null);
  const [lastOpen, setLastOpen] = useState(open);
  if (lastOpen !== open) {
    setLastOpen(open);
    if (open) setPicked(null);
  }
  const selected = picked ?? drawerSectionFor(stage);

  // Focus moves into the drawer on open and back to Open sidebar on close: the button that
  // opened it, or the one the screen behind now shows after a navigation closed it.
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    return () => {
      const openers = Array.from(document.querySelectorAll<HTMLElement>('[data-phone-drawer-opener]'));
      const target = opener !== null && openers.includes(opener) && !opener.closest('[inert]')
        ? opener
        : openers.find((button) => !button.closest('[inert]'));
      target?.focus({ preventScroll: true });
    };
  }, [open]);

  return renderPhoneDrawer({
    open,
    rows: drawerRows(driveId, selected, counts.sections, stage),
    onSelect: setPicked,
    onLand: close,
    drive: drive === undefined ? { name: 'All drives' } : {
      name: drive.name,
      avatarUrl: drive.avatarUrl,
      color: drive.color,
      orgAvatarUrl: orgById(drive.orgId)?.avatarUrl ?? null,
    },
    onSwitch: switcher.toggle,
    switchOpen: switcher.open,
    switcher: switcher.dialog,
    onSearch: () => {
      close();
      dispatch(transactions.openPalette, undefined);
    },
    list: list(selected),
    account: <AvatarMenu active={stage.section === 'account'} drawer />,
    notifications: { href: '/notifications', unread: counts.notifications, current: stage.section === 'notifications' },
    housekeeping: drawerHousekeeping(driveId, stage),
    settingsMenu: { open: settingsMenu.open, onToggle: settingsMenu.setOpen, ref: settingsMenu.ref },
    onDismiss: close,
    // Any link followed in the drawer closes it, the open page or screen included: tapping the
    // item already in view changes no URL, so the route effect alone would leave it up.
    onClickCapture: (event) => {
      if (event.target instanceof Element && panel.current?.contains(event.target) === true && event.target.closest('a[href]') !== null) close();
    },
    onKeyDown: (event) => {
      const element = panel.current;
      if (element === null) return;
      // An open footer menu (the account, Drive settings) takes Escape first and closes alone.
      if (event.key === 'Escape' && event.target instanceof Node && element.contains(event.target) && element.querySelector('details[open]') === null) {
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
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);
  useEffect(() => {
    if (!present || open) return;
    const duration = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 260;
    const timer = window.setTimeout(() => setPresent(false), duration);
    return () => window.clearTimeout(timer);
  }, [open, present]);
  return open || present ? <DrawerPanel {...props} open={open} /> : null;
}

/** Open sidebar, bound to the store and to everything the drawer counts (messages, tasks, invites, mentions, notifications). */
export function OpenSidebar(): ReactNode {
  const counts = useContext(PhoneCountsContext);
  const open = useUiState(selectOpen);
  return renderOpenSidebar({
    unread: drawerUnread(counts.sections, counts.notifications),
    open,
    onOpen: () => dispatch(transactions.openPhoneDrawer, undefined),
  });
}
