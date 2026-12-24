import Link from '@/imago/routing/link';
import type { ReactNode, Ref, SyntheticEvent } from 'react';
import { renderIcon } from '../../components/icon/icon.render';
import { accountItemClass, accountMenuClass } from '../avatar-menu/avatar-menu-class';
import {
  spineDividerClass,
  spineListClass,
  spineScrollClass,
  spineTileClass,
} from '../rail-button/rail-button-class';
import { renderRailButton, renderRailTooltip } from '../rail-button/rail-button.render';
import { moveMenuFocus } from '../disclosure/menu-keys';
import type { RailItem, RailItemId, RailPlace, SecondaryItem } from './rail-items';

export type RailRenderProps = {
  readonly items: readonly RailItem[];
  readonly tools: readonly SecondaryItem[];
  /** Behind the More entry at the foot: the housekeeping tools. */
  readonly more: readonly SecondaryItem[];
  /** The More menu's disclosure, bound by the container (useDisclosure). */
  readonly moreMenu: MoreMenu;
  readonly settings: RailItem;
  readonly activeId: RailItemId | null;
  /** The active item's own URL is open, or a place inside its section. */
  readonly activeAt: RailPlace;
  readonly unread: Partial<Readonly<Record<RailItemId, number>>>;
  /** The bell: the notifications popover, at the foot (IMC-9.13). */
  readonly bell: ReactNode;
  /** Opens the ⌘K palette. */
  readonly onSearch: () => void;
  /**
   * Void action, present while the active item shows its section's hidden pane, or hides
   * the one it is showing, rather than navigating.
   */
  readonly onReopen?: (() => void) | undefined;
  /** Where the active item toggles its section's list: whether the list is showing. */
  readonly listShown?: boolean | undefined;
  /** A destination is being followed in this tab. */
  readonly onNavigate?: ((id: RailItemId) => void) | undefined;
  /** The Hello screen is open: only the drive and the account show, and nothing else can be reached. */
  readonly quiet?: boolean;
  /** Above Search: the drive switcher's tile. */
  readonly brand: ReactNode;
  /** At the foot, below Drive settings: the avatar menu. */
  readonly footer: ReactNode;
  /**
   * Wraps a destination tile in its menu (IMX-6.8: Open in new tab on right-click, long-press and
   * the menu key); the tile as it is without one.
   */
  readonly withTileMenu?: (entry: { readonly label: string; readonly href: string | null }, tile: ReactNode) => ReactNode;
};

/** The More menu's state: open, its toggle, a choice (which closes it) and its <details>. */
export type MoreMenu = {
  readonly open: boolean;
  readonly onToggle: (open: boolean) => void;
  /** Void action: an item was chosen, so the menu closes. */
  readonly onPick: () => void;
  readonly ref?: Ref<HTMLDetailsElement> | undefined;
};

/** A menu row's role and its choice handler: given, the row is a menu item that closes its menu when followed. */
export type ToolMenuItem = { readonly onPick: () => void; readonly onNavigate?: () => void };

/** One row of a tools menu (the rail's More, the phone drawer's Drive settings): icon and label, disabled with no drive. */
export const renderToolMenuRow = (
  entry: Pick<SecondaryItem, 'icon' | 'label' | 'href'>,
  current = false,
  item?: ToolMenuItem,
): ReactNode =>
  entry.href === null ? (
    <span className={accountItemClass} aria-disabled="true" role={item === undefined ? undefined : 'menuitem'}>
      {renderIcon({ name: entry.icon, size: 16 })}
      {entry.label}
    </span>
  ) : (
    <Link
      href={entry.href}
      aria-current={current ? 'page' : undefined}
      className={accountItemClass}
      role={item === undefined ? undefined : 'menuitem'}
      onClick={item?.onPick}
      onNavigate={item?.onNavigate}
    >
      {renderIcon({ name: entry.icon, size: 16 })}
      {entry.label}
    </Link>
  );

/**
 * The spine (SPEC v3, C-Files-Doc): the drive tile, Search (⌘K), Chat · Files · Messages ·
 * Tasks, a divider, Calendar · Agents · Workflows · Activity · Members · Trash, then at the
 * foot the bell, Drive settings and the avatar.
 */
export function renderRail(props: RailRenderProps): ReactNode {
  const { activeId, activeAt, unread, onReopen, moreMenu } = props;
  const current = (id: RailItemId) => (id === activeId ? activeAt : null);
  const withMenu = (entry: { readonly label: string; readonly href: string | null }, tile: ReactNode): ReactNode =>
    props.withTileMenu === undefined ? tile : props.withTileMenu(entry, tile);
  return (
    <>
      <div className={props.quiet ? `${spineScrollClass} invisible` : spineScrollClass}>
      {props.brand === null ? null : <div className="visible mb-2">{props.brand}</div>}
      <button type="button" className={`${spineTileClass('small', false)} mb-2`} aria-label="Search" onClick={props.onSearch}>
        {renderIcon({ name: 'search', size: 18 })}
        {renderRailTooltip('Search  ⌘K')}
      </button>
      <ul className={spineListClass}>
        {props.items.map((entry) => (
          <li key={entry.id}>
            {withMenu(
              entry,
              renderRailButton({
                icon: entry.icon,
                imago: entry.imago,
                label: entry.label,
                href: entry.href,
                current: current(entry.id),
                unread: unread[entry.id] ?? 0,
                size: 'primary',
                onReopen: entry.id === activeId ? onReopen : undefined,
                expanded: entry.id === activeId ? props.listShown : undefined,
                onNavigate: () => props.onNavigate?.(entry.id),
              }),
            )}
          </li>
        ))}
      </ul>
      <span className={spineDividerClass} aria-hidden="true" />
      <ul className={spineListClass}>
        {props.tools.map((entry) => (
          <li key={entry.id}>
            {withMenu(
              entry,
              renderRailButton({
                icon: entry.icon,
                label: entry.label,
                href: entry.href,
                current: current(entry.id),
                unread: unread[entry.id] ?? 0,
                onReopen: entry.id === activeId ? onReopen : undefined,
                expanded: entry.id === activeId ? props.listShown : undefined,
                onNavigate: () => props.onNavigate?.(entry.id),
              }),
            )}
          </li>
        ))}
      </ul>
      </div>
      <ul className={props.quiet ? `${spineListClass} invisible` : spineListClass}>
        <li className="relative">
          <details
            ref={moreMenu.ref}
            open={moreMenu.open}
            onToggle={(event: SyntheticEvent<HTMLDetailsElement>) => moreMenu.onToggle(event.currentTarget.open)}
          >
            <summary
              className={`${spineTileClass('small', props.more.some((entry) => entry.id === activeId))} summary-plain`}
              aria-label="More"
              aria-haspopup="menu"
              onKeyDown={(event) => {
                // Down opens a menu button, as a native one does.
                if (event.key !== 'ArrowDown' || moreMenu.open) return;
                event.preventDefault();
                moreMenu.onToggle(true);
              }}
            >
              {renderIcon({ name: 'more', size: 18 })}
              {renderRailTooltip('More')}
            </summary>
            <ul
              role="menu"
              className={accountMenuClass}
              aria-label="More tools"
              onKeyDown={(event) => {
                if (moveMenuFocus(event.currentTarget, event.key)) event.preventDefault();
              }}
            >
              {props.more.map((entry) => (
                <li key={entry.id} role="none">
                  {renderToolMenuRow(entry, entry.id === activeId, { onPick: moreMenu.onPick, onNavigate: () => props.onNavigate?.(entry.id) })}
                </li>
              ))}
            </ul>
          </details>
        </li>
        <li>{props.bell}</li>
        <li>
          {withMenu(
            props.settings,
            renderRailButton({
              icon: props.settings.icon,
              label: props.settings.label,
              href: props.settings.href,
              current: current(props.settings.id),
              unread: 0,
              onReopen: props.settings.id === activeId ? onReopen : undefined,
              expanded: props.settings.id === activeId ? props.listShown : undefined,
              onNavigate: () => props.onNavigate?.(props.settings.id),
            }),
          )}
        </li>
        {props.footer === null ? null : <li className="visible mt-2">{props.footer}</li>}
      </ul>
    </>
  );
}
