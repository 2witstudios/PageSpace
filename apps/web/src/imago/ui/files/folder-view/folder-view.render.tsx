import Link from '@/imago/routing/link';
import type { DragEvent, ReactNode } from 'react';
import { ObjectMenuRow } from '../../components/object-menu/object-menu-row';
import { selectToggleClass } from '../files-browser/files-browser-class';
import type { RowBehaviour } from '../files-browser/use-page-rows';
import { renderButton } from '../../components/button/button.render';
import { pageTypeIcons } from '../../components/page-type-icon/page-type-icon';
import { renderEmptyState } from '../../frame/edge-state/edge-state.render';
import { ToolbarStrip } from '../../frame/toolbar-strip/toolbar-strip';
import { modifiedLabel } from '../../time/time';
import type { FileNode } from '../file-model/file-node';
import { filesNoteClass } from '../files-pane/files-pane-class';
import { fileKind } from '../tree-view/tree-view';
import type { PageTypeValue } from '@pagespace/lib/client-safe';
import {
  folderBodyClass,
  folderBrowseClass,
  folderCellClass,
  folderContentClass,
  folderCountClass,
  folderCreatingClass,
  folderDotClass,
  folderDropClass,
  folderDropNoteClass,
  folderEmptyActionsClass,
  folderHeadClass,
  folderHeadEndClass,
  folderKindClass,
  folderLinkClass,
  folderMenuCellClass,
  folderNameCellClass,
  folderNameClass,
  folderRowClass,
  folderTableClass,
  folderViewClass,
  folderWhenClass,
} from './folder-view-class';

export type FolderViewRenderProps = {
  /** The pages from the top of the drive down to the open folder, which comes last. */
  readonly path: readonly FileNode[];
  /** The files section's address: the Browse files link. */
  readonly filesHref: string;
  /** A page's address: /[driveId]/files/[pageId] under imago's basePath. */
  readonly hrefFor: (pageId: string) => string;
  /** Rows the server has not listed yet: drawn, not yet linked. */
  readonly pendingIds: readonly string[];
  /** The viewer's day (YYYY-MM-DD) that Modified reads against. */
  readonly today: string;
  /** Void action: creates a document in this folder and opens it. */
  readonly create: () => void;
  /** A create in this drive is waiting for the server. */
  readonly creating: boolean;
  /** Why the last create failed, if it did. */
  readonly createError: string | null;
  /** A row's menu, keys, drag and drop and checkbox (usePageRows). */
  readonly rowOf: (node: FileNode, pending: boolean) => FolderRowParts;
  /** Select multiple is on. */
  readonly selecting: boolean;
  /** Void action: turns Select multiple on or off. */
  readonly onToggleSelect: () => void;
  /** The multi-select toolbar (nothing while Select multiple is off). */
  readonly toolbar: ReactNode;
  /** Files into this folder, picked or dropped. */
  readonly upload: FolderUploadParts;
};

/** What a row carries beyond its page: its ⋯, its keys and drag and drop, its checkbox. */
export type FolderRowParts = {
  readonly behaviour: RowBehaviour;
  readonly dropTarget: boolean;
  /** The page's ⋯; null while it is being created. */
  readonly menu: ReactNode;
  /** Its checkbox while Select multiple is on; null otherwise. */
  readonly checkbox: ReactNode;
};

export type FolderUploadParts = {
  /** Files being dragged over the folder; zero when none are. */
  readonly dropCount: number;
  readonly onDragEnter: (event: DragEvent<HTMLElement>) => void;
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  /** The hidden file input Upload files opens. */
  readonly picker: ReactNode;
  /** Void action: opens the file picker. */
  readonly onUpload: () => void;
  /** What the last upload could not do, if anything. */
  readonly notice: string | null;
};

/** "<name> · <n> pages" for the strip; one page reads singular. */
/** The board's Kind column names two types its own way; the rest are classic's displayName. */
const boardKinds: Partial<Record<PageTypeValue, string>> = { AI_CHAT: 'AI agent', TASK_LIST: 'Task list' };

const folderKind = (pageType: PageTypeValue): string => boardKinds[pageType] ?? fileKind(pageType);

const countLabel = (folder: FileNode, count: number): string =>
  `${folder.name} · ${count} ${count === 1 ? 'page' : 'pages'}`;

/** The name cell: the page's type dot, then its title, with Creating… while it is being made. */
const name = (node: FileNode, pending: boolean): ReactNode => (
  <>
    <span aria-hidden="true" data-dot="" className={`${folderDotClass} ${pageTypeIcons[node.pageType].hue}`} />
    <span className={folderNameClass} data-name="">
      {node.name}
    </span>
    {pending ? <span className={folderCreatingClass}>Creating…</span> : null}
  </>
);

/** A create still in flight has no time yet: only pages the server listed carry one. */
const modified = (node: FileNode, today: string): ReactNode => {
  if (node.updatedAt === undefined) return '—';
  return <time dateTime={node.updatedAt}>{modifiedLabel(node.updatedAt, today)}</time>;
};

const row = (node: FileNode, props: FolderViewRenderProps): ReactNode => {
  const pending = props.pendingIds.includes(node.id);
  const parts = props.rowOf(node, pending);
  return (
    <ObjectMenuRow
      key={node.id}
      as="tr"
      className={folderRowClass(pending, parts.dropTarget)}
      data-page-type={node.pageType}
      aria-busy={pending ? 'true' : undefined}
      {...parts.behaviour}
    >
      <td className={folderCellClass}>
        <span className={folderNameCellClass}>
          {parts.checkbox}
          {pending ? (
            <span className={folderLinkClass}>{name(node, pending)}</span>
          ) : (
            <Link href={props.hrefFor(node.id)} prefetch className={folderLinkClass} data-row-focus="">
              {name(node, pending)}
            </Link>
          )}
        </span>
      </td>
      <td className={folderKindClass} data-kind="">
        {folderKind(node.pageType)}
      </td>
      <td className={folderWhenClass} data-modified="">
        {modified(node, props.today)}
      </td>
      <td className={folderMenuCellClass}>{parts.menu}</td>
    </ObjectMenuRow>
  );
};

const emptyActions = (props: FolderViewRenderProps): ReactNode => (
  <div className={folderEmptyActionsClass}>
    {renderButton({ variant: 'primary', onClick: props.upload.onUpload, children: 'Upload files' })}
    {renderButton({ variant: 'secondary', onClick: props.create, disabled: props.creating, children: 'Create page' })}
  </div>
);

/**
 * A folder opened as the object (C-Files-Folder): a Folder tools strip with
 * its name and page count, a Browse files link, Select and New document, then
 * the table of its pages. Each row is a link, so a page opens as its object and
 * a folder opens in place, with the page's one object menu at its end. Files
 * dropped on it upload into it. The path to the folder lives in the page head.
 */
export function renderFolderView(props: FolderViewRenderProps): ReactNode {
  const { path, filesHref, create, creating, createError, upload } = props;
  const folder = path.at(-1);
  if (folder === undefined) return null;
  const children = folder.children ?? [];
  return (
    <section
      className={folderViewClass}
      aria-label={folder.name}
      onDragEnter={upload.onDragEnter}
      onDragOver={upload.onDragOver}
      onDragLeave={upload.onDragLeave}
      onDrop={upload.onDrop}
    >
      <ToolbarStrip label="Folder tools">
        <span className={folderCountClass}>{countLabel(folder, children.length)}</span>
        <Link href={filesHref} prefetch title="Browse files (grid / list)" className={folderBrowseClass}>
          Browse files
        </Link>
        <div className="flex-1" />
        <button
          type="button"
          aria-pressed={props.selecting}
          onClick={props.onToggleSelect}
          className={selectToggleClass(props.selecting)}
        >
          Select
        </button>
        {renderButton({ variant: 'primary', onClick: create, disabled: creating, children: 'New document' })}
      </ToolbarStrip>
      <div className={folderBodyClass}>
        <div className={folderContentClass}>
          {upload.picker}
          {createError === null ? null : (
            <p role="alert" className={filesNoteClass}>
              {createError}
            </p>
          )}
          {upload.notice === null ? null : (
            <p role="alert" className={filesNoteClass}>
              {upload.notice}
            </p>
          )}
          {props.toolbar}
          <div className={folderDropClass(upload.dropCount > 0)}>
          {children.length === 0 ? (
            renderEmptyState({
              title: 'This folder is empty',
              detail: 'Upload files or create a page to get started.',
              action: emptyActions(props),
            })
          ) : (
            <table className={folderTableClass} aria-label={`${folder.name} contents`}>
              <thead>
                <tr>
                  <th scope="col" className={folderHeadClass}>
                    Name
                  </th>
                  <th scope="col" className={folderHeadClass}>
                    Type
                  </th>
                  <th scope="col" className={folderHeadEndClass}>
                    Modified
                  </th>
                  <th scope="col" className={folderHeadClass}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody data-page-rows="">{children.map((child) => row(child, props))}</tbody>
            </table>
          )}
          </div>
          {upload.dropCount > 0 ? (
            <p className={folderDropNoteClass}>{`Drop to upload ${upload.dropCount} files into ${folder.name}`}</p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
