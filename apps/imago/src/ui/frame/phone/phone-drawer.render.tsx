import Link from 'next/link';
import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { renderIcon } from '../../components/icon/icon.render';
import { renderDriveMark, type DriveMarkDrive } from '../../components/drive-mark/drive-mark.render';
import { accountItemClass } from '../avatar-menu/avatar-menu-class';
import type { DrawerLink, DrawerRow, DrawerSection } from './phone-drawer-model';
import {
  phoneDrawerClass,
  phoneDrawerCountClass,
  phoneDrawerDriveRowClass,
  phoneDrawerFooterClass,
  phoneDrawerFooterControlClass,
  phoneDrawerLayerClass,
  phoneDrawerListClass,
  phoneDrawerMenuClass,
  phoneDrawerRowClass,
  phoneDrawerRowLabelClass,
  phoneDrawerRowsClass,
  phoneDrawerScrimClass,
  phoneDrawerSpineClass,
  phoneDrawerSpineControlClass,
  phoneDrawerSwitchClass,
  phoneDrawerSwitchNameClass,
  phoneDrawerSwitchTileFillClass,
  phoneDrawerSwitchTileShapeClass,
  phoneOpenSidebarClass,
  phoneUnreadDotClass,
} from './phone-drawer-class';

/** The drawer's dialog name. */
const DRAWER_LABEL = 'Sidebar';
/** Not "Sections": the desktop rail is the navigation named that, and Playwright matches names by substring. */
const DRAWER_NAV_LABEL = 'Sidebar navigation';

export type PhoneDrawerRenderProps = {
  readonly rows: readonly DrawerRow[];
  /** Void action: a row that is not the selected one was tapped; its list swaps in. */
  readonly onSelect: (section: DrawerSection) => void;
  /** Void action: the selected row's link was followed, so the drawer closes. */
  readonly onLand: () => void;
  /** The open drive; null until the drive list has it. */
  readonly drive: (Omit<DriveMarkDrive, 'name'> & { readonly name: string }) | null;
  /** Void action: the drive tile was pressed. */
  readonly onSwitch: () => void;
  readonly switchOpen: boolean;
  /** The drive switcher dialog, mounted once the viewer has opened it. */
  readonly switcher?: ReactNode;
  /** Void action: opens the ⌘K palette. */
  readonly onSearch: () => void;
  /** The selected section's list: its pane in the drawer variant. */
  readonly list: ReactNode;
  /** The account menu, at the foot. */
  readonly account: ReactNode;
  readonly notifications: { readonly href: string; readonly unread: number; readonly current: boolean };
  /** Behind Drive settings: the settings and the housekeeping tools. */
  readonly housekeeping: readonly DrawerLink[];
  /** Void action: the scrim was pressed. */
  readonly onDismiss: () => void;
  /** Escape and the focus trap, bound by the container. */
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly panelRef?: Ref<HTMLDivElement>;
};

/** The marker-blue count on a section row: hidden at zero, "99+" past 99. */
const renderCount = (count: number): ReactNode =>
  count > 0 ? (
    <span className={phoneDrawerCountClass} aria-hidden="true">
      {count > 99 ? '99+' : count}
    </span>
  ) : null;

const renderRow = (row: DrawerRow, props: PhoneDrawerRenderProps): ReactNode => {
  const inner = (
    <>
      {renderIcon({ name: row.icon, size: 20 })}
      <span className={phoneDrawerRowLabelClass}>{row.label}</span>
      {renderCount(row.count)}
    </>
  );
  if (row.href === null) {
    return (
      <button type="button" className={phoneDrawerRowClass(false, false)} aria-label={row.name} disabled>
        {inner}
      </button>
    );
  }
  // The selected row lands on its section's route; any other swaps the list below in place.
  return row.selected ? (
    <Link href={row.href} prefetch={true} className={phoneDrawerRowClass(true)} aria-label={row.name} aria-current="true" onClick={props.onLand}>
      {inner}
    </Link>
  ) : (
    <button type="button" className={phoneDrawerRowClass(false)} aria-label={row.name} onClick={() => props.onSelect(row.id)}>
      {inner}
    </button>
  );
};

const renderDriveSwitch = (props: PhoneDrawerRenderProps): ReactNode => (
  <button
    type="button"
    className={phoneDrawerSwitchClass}
    aria-label={props.drive === null ? 'Switch drive' : `Switch drive: ${props.drive.name}`}
    aria-haspopup="dialog"
    aria-expanded={props.switchOpen}
    onClick={props.onSwitch}
  >
    {props.drive === null ? (
      <span className={`${phoneDrawerSwitchTileShapeClass} ${phoneDrawerSwitchTileFillClass}`} aria-hidden="true">
        {renderIcon({ name: 'grid', size: 16 })}
      </span>
    ) : (
      renderDriveMark({ drive: props.drive, shape: phoneDrawerSwitchTileShapeClass, fill: phoneDrawerSwitchTileFillClass })
    )}
    <span className={phoneDrawerSwitchNameClass}>{props.drive?.name ?? 'Drives'}</span>
    {renderIcon({ name: 'chevronDown', size: 12 })}
  </button>
);

const renderFooter = (props: PhoneDrawerRenderProps): ReactNode => {
  const { notifications } = props;
  return (
    <div className={phoneDrawerFooterClass}>
      <div className="min-w-0 flex-1">{props.account}</div>
      <Link
        href={notifications.href}
        prefetch={true}
        className={phoneDrawerFooterControlClass}
        aria-label={notifications.unread > 0 ? `Notifications, ${notifications.unread} unread` : 'Notifications'}
        aria-current={notifications.current ? 'page' : undefined}
      >
        {renderIcon({ name: 'bell', size: 19 })}
        {notifications.unread > 0 ? <span className={phoneUnreadDotClass} aria-hidden="true" /> : null}
      </Link>
      <details className="relative">
        <summary className={phoneDrawerFooterControlClass} aria-label="Drive settings">
          {renderIcon({ name: 'settings', size: 19 })}
        </summary>
        <ul className={phoneDrawerMenuClass} aria-label="Drive settings">
          {props.housekeeping.map((entry) => (
            <li key={entry.id}>
              {entry.href === null ? (
                <span className={accountItemClass} aria-disabled="true">
                  {renderIcon({ name: entry.icon, size: 16 })}
                  {entry.label}
                </span>
              ) : (
                <Link href={entry.href} prefetch={true} className={accountItemClass}>
                  {renderIcon({ name: entry.icon, size: 16 })}
                  {entry.label}
                </Link>
              )}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
};

/**
 * The phone's left drawer (Imago's rail and list pane in one): over a scrim, a modal panel with
 * the drive row (switcher, Search), the section rows on the spine's blue, the selected
 * section's list, and the account, Notifications and Drive settings at the foot.
 */
export function renderPhoneDrawer(props: PhoneDrawerRenderProps): ReactNode {
  return (
    <div className={phoneDrawerLayerClass} data-slot="phone-drawer">
      <button type="button" className={phoneDrawerScrimClass} aria-label="Dismiss sidebar" tabIndex={-1} onClick={props.onDismiss} />
      <div
        ref={props.panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={DRAWER_LABEL}
        tabIndex={-1}
        className={phoneDrawerClass}
        onKeyDown={props.onKeyDown}
      >
        <div className={phoneDrawerSpineClass}>
          <div className={phoneDrawerDriveRowClass}>
            {renderDriveSwitch(props)}
            {props.switcher}
            <button type="button" className={phoneDrawerSpineControlClass} aria-label="Search" onClick={props.onSearch}>
              {renderIcon({ name: 'search', size: 19 })}
            </button>
          </div>
          <nav aria-label={DRAWER_NAV_LABEL}>
            <ul className={phoneDrawerRowsClass}>
              {props.rows.map((row) => (
                <li key={row.id}>{renderRow(row, props)}</li>
              ))}
            </ul>
          </nav>
        </div>
        <div className={phoneDrawerListClass} data-drawer-list={props.rows.find((row) => row.selected)?.id}>
          {props.list}
        </div>
        {renderFooter(props)}
      </div>
    </div>
  );
}

export type OpenSidebarRenderProps = {
  /** Everything the drawer counts; the dot shows above zero. */
  readonly unread: number;
  /** Its accessible name, from the model: "Open sidebar, 8 unread". */
  readonly name: string;
  readonly open: boolean;
  /** Void action: opens the drawer. */
  readonly onOpen: () => void;
};

/** Open sidebar, in the leading slot of every phone head: the panel-left icon, an accent dot while anything is unread. */
export function renderOpenSidebar({ unread, name, open, onOpen }: OpenSidebarRenderProps): ReactNode {
  return (
    <button
      type="button"
      className={phoneOpenSidebarClass}
      aria-label={name}
      aria-haspopup="dialog"
      aria-expanded={open}
      data-phone-drawer-opener=""
      onClick={onOpen}
    >
      {renderIcon({ name: 'panelLeft', size: 20 })}
      {unread > 0 ? <span className={phoneUnreadDotClass} aria-hidden="true" /> : null}
    </button>
  );
}
