import Link from '@/imago/routing/link';
import type { KeyboardEvent, MouseEvent, ReactNode, Ref, SyntheticEvent } from 'react';
import { renderIcon } from '../../components/icon/icon.render';
import { renderDriveMark, type DriveMarkDrive } from '../../components/drive-mark/drive-mark.render';
import { drawerMenuClass } from '../avatar-menu/avatar-menu-class';
import { renderSpineCount } from '../rail-button/rail-button.render';
import { unreadName } from '../rail/rail-items';
import { renderToolMenuRow } from '../rail/rail.render';
import { drawerTap, openSidebarName, type DrawerLink, type DrawerRow, type DrawerSection } from './phone-drawer-model';
import { phoneSheetScrimClass } from './phone-doc-class';
import { phoneHitControlClass } from './phone-head-class';
import {
  phoneDrawerClass,
  phoneDrawerCountClass,
  phoneDrawerDriveRowClass,
  phoneDrawerFooterClass,
  phoneDrawerFooterControlClass,
  phoneDrawerLayerClass,
  phoneDrawerListClass,
  phoneDrawerRowClass,
  phoneDrawerRowIconClass,
  phoneDrawerRowLabelClass,
  phoneDrawerRowsClass,
  phoneDrawerSpineClass,
  phoneDrawerSpineControlClass,
  phoneDrawerSwitchClass,
  phoneDrawerSwitchNameClass,
  phoneDrawerSwitchTileFillClass,
  phoneDrawerSwitchTileShapeClass,
  phoneUnreadDotClass,
} from './phone-drawer-class';

/** The drawer's dialog name. */
const DRAWER_LABEL = 'Sidebar';
/** Not "Sections": the desktop rail is the navigation named that, and Playwright matches names by substring. */
const DRAWER_NAV_LABEL = 'Sidebar navigation';

export type PhoneDrawerRenderProps = {
  readonly open?: boolean;
  readonly rows: readonly DrawerRow[];
  /** Void action: a row that is not the selected one was tapped; its list swaps in. */
  readonly onSelect: (section: DrawerSection) => void;
  /** Void action: the selected row's link was followed, so the drawer closes. */
  readonly onLand: () => void;
  /** The open drive; null until the drive list has it. */
  readonly drive: DriveMarkDrive | null;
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
  /** Behind Drive settings: the settings and the housekeeping tools, in a menu that closes as menus do. */
  readonly housekeeping: readonly DrawerLink[];
  readonly settingsMenu: {
    readonly open: boolean;
    readonly onToggle: (open: boolean) => void;
    readonly ref?: Ref<HTMLDetailsElement>;
  };
  /** Void action: the scrim was pressed. */
  readonly onDismiss: () => void;
  /** Escape and the focus trap, bound by the container. */
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  /** Void action, before any press in the drawer: a followed link closes it. */
  readonly onClickCapture?: (event: MouseEvent<HTMLDivElement>) => void;
  readonly panelRef?: Ref<HTMLDivElement>;
};

const renderRow = (row: DrawerRow, props: PhoneDrawerRenderProps): ReactNode => {
  const inner = (
    <>
      {renderIcon({ name: row.icon, size: 20, className: phoneDrawerRowIconClass(row.selected) })}
      <span className={phoneDrawerRowLabelClass}>{row.label}</span>
      {renderSpineCount(row.count, phoneDrawerCountClass)}
    </>
  );
  // The selected row lands on its section's route; any other swaps the list below in place.
  const tap = drawerTap(row);
  switch (tap.kind) {
    case 'none':
      return (
        <button type="button" className={phoneDrawerRowClass(false, false)} aria-label={row.name} disabled>
          {inner}
        </button>
      );
    case 'navigate':
      return (
        <Link href={tap.href} prefetch={true} className={phoneDrawerRowClass(true)} aria-label={row.name} aria-current="true" onClick={props.onLand}>
          {inner}
        </Link>
      );
    case 'select':
      return (
        <button type="button" className={phoneDrawerRowClass(false)} aria-label={row.name} onClick={() => props.onSelect(tap.section)}>
          {inner}
        </button>
      );
  }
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
        aria-label={unreadName('Notifications', notifications.unread)}
        aria-current={notifications.current ? 'page' : undefined}
      >
        {renderIcon({ name: 'bell', size: 19 })}
        {notifications.unread > 0 ? <span className={phoneUnreadDotClass} aria-hidden="true" /> : null}
      </Link>
      <details
        ref={props.settingsMenu.ref}
        className="relative"
        open={props.settingsMenu.open}
        onToggle={(event: SyntheticEvent<HTMLDetailsElement>) => props.settingsMenu.onToggle(event.currentTarget.open)}
      >
        <summary className={phoneDrawerFooterControlClass} aria-label="Drive settings">
          {renderIcon({ name: 'settings', size: 19 })}
        </summary>
        <ul className={drawerMenuClass('right')} aria-label="Drive settings">
          {props.housekeeping.map((entry) => (
            <li key={entry.id}>{renderToolMenuRow(entry)}</li>
          ))}
        </ul>
      </details>
    </div>
  );
};

/**
 * The phone's left drawer (Imago's rail and list pane in one): over a scrim, a modal panel with
 * the drive row (switcher, Search), the section rows on the drawer's ground, the selected
 * section's list, and the account, Notifications and Drive settings at the foot.
 */
export function renderPhoneDrawer(props: PhoneDrawerRenderProps): ReactNode {
  const open = props.open ?? true;
  return (
    <div className={phoneDrawerLayerClass} data-slot="phone-drawer" data-drawer-open={open ? '' : undefined} inert={!open} aria-hidden={open ? undefined : true}>
      <button type="button" className={phoneSheetScrimClass} aria-label="Dismiss sidebar" tabIndex={-1} onClick={props.onDismiss} />
      <div
        ref={props.panelRef}
        role={open ? 'dialog' : undefined}
        aria-modal={open ? true : undefined}
        aria-label={DRAWER_LABEL}
        tabIndex={-1}
        className={phoneDrawerClass}
        onKeyDown={props.onKeyDown}
        onClickCapture={props.onClickCapture}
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
  /** Everything the drawer counts; the dot and "Open sidebar, 8 unread" show above zero. */
  readonly unread: number;
  readonly open: boolean;
  /** Void action: opens the drawer. */
  readonly onOpen: () => void;
};

/** Open sidebar, in the leading slot of every phone head: the panel-left icon, an accent dot while anything is unread. */
export function renderOpenSidebar({ unread, open, onOpen }: OpenSidebarRenderProps): ReactNode {
  return (
    <button
      type="button"
      className={phoneHitControlClass}
      aria-label={openSidebarName(unread)}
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
