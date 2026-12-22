import Link from '@/imago/routing/link';
import { ImagoOrb } from '../../metal/imago-orb/imago-orb';
import { Fragment, type DragEvent, type ReactNode } from 'react';
import { ObjectMenuRow } from '../../components/object-menu/object-menu-row';
import type { RowBehaviour } from './use-page-rows';
import { renderButton } from '../../components/button/button.render';
import { pageTypeIcons } from '../../components/page-type-icon/page-type-icon';
import { Icon } from '../../components/icon/icon';
import type { IconName } from '../../components/icon/icon-names';
import { ToolbarStrip } from '../../frame/toolbar-strip/toolbar-strip';
import type { PageTypeValue } from '@pagespace/lib/client-safe';
import { ariaSortOf, type SortKey, type SortState } from './files-browser-sort';
import type { FilesView } from './files-browser-model';
import {
  alertClass,
  browserBodyClass,
  browserClass,
  browserContentClass,
  crumbClass,
  crumbSepClass,
  crumbsClass,
  dateCellClass,
  dropNoteClass,
  dropZoneClass,
  emptyActionsClass,
  emptyClass,
  emptyDetailClass,
  emptyTitleClass,
  headCellClass,
  hintClass,
  metaCellClass,
  nameCellClass,
  nameLinkClass,
  rowClass,
  selectToggleClass,
  sortButtonClass,
  tableClass,
  tileCheckClass,
  tileClass,
  tileMoreClass,
  tileShellClass,
  tileTitleClass,
  tilesClass,
  viewButtonClass,
  viewGroupClass,
} from './files-browser-class';

export type Crumb = { readonly href: string; readonly label: string; readonly current: boolean };

/** A row or tile as the browser draws it. */
export type BrowserRow = {
  readonly id: string;
  readonly title: string;
  readonly pageType: PageTypeValue;
  readonly typeLabel: string;
  /** The day it last changed, as M/D/YYYY; null for a create still in flight. */
  readonly updated: string | null;
  readonly created: string | null;
  readonly href: string;
  /** Drawn but not yet a page the server lists: no link. */
  readonly pending: boolean;
  /** Imago's own page: its orb in place of the type icon. */
  readonly imago?: true;
  /** A folder the dragged pages would drop into. */
  readonly dropTarget: boolean;
  /** The row's keys and its drag and drop (usePageRows). */
  readonly behaviour: RowBehaviour;
  /** The page's ⋯ (PageObjectMenu); null while it is being created. */
  readonly menu: ReactNode;
  /** Its checkbox while Select multiple is on; null otherwise. */
  readonly checkbox: ReactNode;
};

export type FilesBrowserRenderProps = {
  readonly crumbs: readonly Crumb[];
  readonly view: FilesView;
  readonly onView: (view: FilesView) => void;
  readonly sort: SortState;
  readonly onSort: (key: SortKey) => void;
  readonly rows: readonly BrowserRow[];
  /** The folder's name, or the drive's when the browser shows the top. */
  readonly folderName: string;
  /** The folder holds nothing the browser can show. */
  readonly empty: boolean;
  /** Files being dragged over the browser; zero when none are. */
  readonly dropCount: number;
  readonly onNewPage: () => void;
  readonly onUpload: () => void;
  readonly onDragEnter: (event: DragEvent<HTMLElement>) => void;
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  /** The hidden file input the Upload files buttons open. */
  readonly picker: ReactNode;
  /** Why the last create failed, if it did. */
  readonly createError: string | null;
  /** What the last upload could not do, if anything. */
  readonly uploadNotice: string | null;
  /** Select multiple is on. */
  readonly selecting: boolean;
  /** Void action: turns Select multiple on or off. */
  readonly onToggleSelect: () => void;
  /** The multi-select toolbar (nothing while Select multiple is off). */
  readonly toolbar: ReactNode;
};

const COLUMNS: readonly { readonly key: SortKey; readonly label: string; readonly width: string }[] = [
  { key: 'title', label: 'Name', width: '' },
  { key: 'type', label: 'Type', width: 'w-32' },
  { key: 'updatedAt', label: 'Last Modified', width: 'w-40' },
  { key: 'createdAt', label: 'Created', width: 'w-40' },
];

const iconOf = (pageType: PageTypeValue): { readonly icon: IconName; readonly hue: string } => pageTypeIcons[pageType];

const pageIcon = (row: BrowserRow, size: number): ReactNode => {
  if (row.imago) return <ImagoOrb size={size > 30 ? 'row' : 'glyph'} />;
  const { icon, hue } = iconOf(row.pageType);
  return <Icon name={icon} size={size} className={`${hue} shrink-0`} />;
};

const nameOf = (row: BrowserRow): ReactNode => (
  <>
    {pageIcon(row, 20)}
    <span data-name="" className="min-w-0 truncate">
      {row.title}
    </span>
    {row.pending ? <span className="text-xs font-normal text-ink-faint">Creating…</span> : null}
  </>
);

const listRow = (row: BrowserRow): ReactNode => (
  <ObjectMenuRow
    key={row.id}
    as="tr"
    className={rowClass(row.pending, row.dropTarget)}
    data-page-type={row.pageType}
    aria-busy={row.pending ? 'true' : undefined}
    {...row.behaviour}
  >
    <td className="h-10 w-10 pl-2">{row.checkbox ?? pageIcon(row, 20)}</td>
    <td className={nameCellClass}>
      {row.pending ? (
        <span className={nameLinkClass}>{nameOf(row)}</span>
      ) : (
        <Link href={row.href} prefetch className={nameLinkClass} data-row-focus="">
          {nameOf(row)}
        </Link>
      )}
    </td>
    <td className={metaCellClass} data-type="">
      {row.typeLabel}
    </td>
    <td className={dateCellClass} data-modified="">
      {row.updated ?? '—'}
    </td>
    <td className={dateCellClass} data-created="">
      {row.created ?? '—'}
    </td>
    <td className="w-10 pr-2 text-right">{row.menu}</td>
  </ObjectMenuRow>
);

/* A tile is a link with its ⋯ beside it, not in it: iOS fires no contextmenu on a long press,
   so the ⋯ (always shown on touch) and the long-press both reach the page's actions. */
const tile = (row: BrowserRow): ReactNode => (
  <ObjectMenuRow key={row.id} data-page-type={row.pageType} className={tileShellClass} {...row.behaviour}>
    {row.pending ? (
      <span title={row.title} className={tileClass(row.dropTarget)}>
        {pageIcon(row, 48)}
        <span className={tileTitleClass}>{row.title}</span>
      </span>
    ) : (
      <Link href={row.href} prefetch title={row.title} className={tileClass(row.dropTarget)} data-row-focus="">
        {pageIcon(row, 48)}
        <span className={tileTitleClass}>{row.title}</span>
      </Link>
    )}
    {row.checkbox === null ? null : <span className={tileCheckClass}>{row.checkbox}</span>}
    {row.menu === null ? null : <span className={tileMoreClass}>{row.menu}</span>}
  </ObjectMenuRow>
);

const listing = (props: FilesBrowserRenderProps): ReactNode => {
  const { sort, onSort, rows, view } = props;
  if (view === 'grid') {
    return (
      <div className={tilesClass} data-page-rows="">
        {rows.map(tile)}
      </div>
    );
  }
  return (
    <>
      <table className={tableClass} aria-label="Folder contents">
        <thead>
          <tr>
            <th scope="col" className="w-10" />
            {COLUMNS.map((column) => (
              <th
                key={column.key}
                scope="col"
                aria-sort={ariaSortOf(sort, column.key)}
                className={`${headCellClass} ${column.width} text-xs font-medium text-ink-muted`}
              >
                <button type="button" onClick={() => onSort(column.key)} className={sortButtonClass}>
                  {column.label}
                  {sort.key === column.key ? (
                    <Icon
                      name="chevronDown"
                      size={11}
                      className={sort.dir === 'asc' ? 'rotate-180' : undefined}
                    />
                  ) : null}
                </button>
              </th>
            ))}
            <th scope="col" className="w-10">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody data-page-rows="">{rows.map(listRow)}</tbody>
      </table>
      <p className={hintClass}>
        Right-click a row, press Shift+F10 or use its “…” for its actions. F2 renames, Delete trashes, and dragging a
        page onto a folder moves it.
      </p>
    </>
  );
};

const emptyBox = (props: FilesBrowserRenderProps): ReactNode => (
  <div data-testid="files-empty-state" data-empty="" className={emptyClass(props.dropCount > 0)}>
    <Icon name="folder" size={48} className="mb-2 text-ink-faint" />
    <p className={emptyTitleClass}>No child pages</p>
    <p className={emptyDetailClass}>Upload files or create a page to get started</p>
    <div className={emptyActionsClass}>
      {renderButton({ variant: 'primary', onClick: props.onUpload, children: 'Upload files' })}
      {renderButton({ variant: 'secondary', onClick: props.onNewPage, children: 'Create page' })}
    </div>
    {props.dropCount > 0 ? (
      <p className={dropNoteClass}>{`Drop to upload ${props.dropCount} files into ${props.folderName}`}</p>
    ) : null}
  </div>
);

/**
 * The folder browser (C-Files-Browser): the Files strip (breadcrumb, List and
 * Grid, Select, New Page), then the folder's contents as a sortable table or
 * tiles, each row with the page's one object menu, or the empty state.
 */
export function renderFilesBrowser(props: FilesBrowserRenderProps): ReactNode {
  const { crumbs, view, onView, onNewPage, dropCount, empty, createError, uploadNotice } = props;
  return (
    <section
      className={browserClass}
      aria-label="Pages browser"
      onDragEnter={props.onDragEnter}
      onDragOver={props.onDragOver}
      onDragLeave={props.onDragLeave}
      onDrop={props.onDrop}
    >
      <ToolbarStrip label="Pages">
        <nav aria-label="Breadcrumb" className={crumbsClass}>
          {crumbs.map((crumb, index) => (
            <Fragment key={crumb.href}>
              {index > 0 ? (
                <span aria-hidden="true" className={crumbSepClass}>
                  ›
                </span>
              ) : null}
              <Link
                href={crumb.href}
                prefetch
                aria-current={crumb.current ? 'page' : undefined}
                className={crumbClass(crumb.current)}
              >
                {crumb.label}
              </Link>
            </Fragment>
          ))}
        </nav>
        <button
          type="button"
          aria-pressed={props.selecting}
          onClick={props.onToggleSelect}
          className={selectToggleClass(props.selecting)}
        >
          Select
        </button>
        <div role="group" aria-label="View" className={viewGroupClass}>
          <button
            type="button"
            aria-label="List view"
            aria-pressed={view === 'list'}
            onClick={() => onView('list')}
            className={viewButtonClass(view === 'list')}
          >
            <Icon name="menu" size={15} />
          </button>
          <button
            type="button"
            aria-label="Grid view"
            aria-pressed={view === 'grid'}
            onClick={() => onView('grid')}
            className={viewButtonClass(view === 'grid')}
          >
            <Icon name="grid" size={15} />
          </button>
        </div>
        {renderButton({
          variant: 'primary',
          onClick: onNewPage,
          children: (
            <>
              <Icon name="plus" size={13} />
              New Page
            </>
          ),
        })}
      </ToolbarStrip>
      <div className={browserBodyClass}>
        <div className={browserContentClass}>
          {props.picker}
          {props.toolbar}
          {createError === null ? null : (
            <p role="alert" className={alertClass}>
              {createError}
            </p>
          )}
          {uploadNotice === null ? null : (
            <p role="alert" className={alertClass}>
              {uploadNotice}
            </p>
          )}
          <div className={dropZoneClass(dropCount > 0 && !empty)}>
            {empty ? emptyBox(props) : listing(props)}
          </div>
        </div>
      </div>
    </section>
  );
}
