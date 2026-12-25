'use client';

// The rows of a folder page and of the files browser, alike (IMX-6.3, 6.9): each opens the page's
// one object menu (PageObjectMenu), answers the keyboard (arrows move between rows, F2 renames,
// Delete trashes), drags onto a folder row to move, and carries a checkbox while Select multiple
// is on, with the multi-select toolbar above the rows.

import { useState, type DragEvent, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { noticeStillPublished } from '@/lib/canvas/still-published-notice';
import { useApiClient } from '@/imago/api/swr-provider';
import { CopyPageDialog } from '@/imago/retained/components/dialogs/CopyPageDialog';
import { DeletePageDialog } from '@/imago/retained/components/dialogs/DeletePageDialog';
import { MovePageDialog } from '@/imago/retained/components/dialogs/MovePageDialog';
import { RenameDialog } from '@/imago/retained/components/dialogs/RenameDialog';
import type { SelectedPageInfo } from '@/stores/useMultiSelectStore';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import type { FileNode } from '../file-model/file-node';
import { MultiSelectToolbar } from '../multi-select/multi-select-toolbar';
import { useMultiSelection, type MultiSelection } from '../multi-select/use-multi-select';
import { PageObjectMenu } from '../page-object-menu/page-object-menu';
import { movePages, renamePage, trashPage } from './files-browser-actions';
import { PAGE_DRAG_TYPE, canDropInto, draggedIdsFor, findNode, rowKeyIntent, type RowKeyIntent } from './page-rows-model';

/** What a row element takes: its keys and its drag and drop. */
export type RowBehaviour = Pick<
  HTMLAttributes<HTMLElement>,
  'onKeyDown' | 'draggable' | 'onDragStart' | 'onDragEnd' | 'onDragOver' | 'onDragLeave' | 'onDrop' | 'tabIndex'
> & {
  readonly 'data-page-row': string;
  readonly 'data-drop-target'?: string;
};

export type PageRows = {
  readonly behaviour: (node: FileNode, pending: boolean) => RowBehaviour;
  /** A folder row the dragged pages would drop into. */
  readonly dropTargetId: string | null;
  /** The row's ⋯ (and, through its row, right-click, long-press, Shift+F10 and the menu key). */
  readonly menu: (node: FileNode) => ReactNode;
  /** The row's checkbox while Select multiple is on; null otherwise. */
  readonly checkbox: (node: FileNode, className: string) => ReactNode;
  readonly selection: MultiSelection;
  /** The multi-select toolbar; nothing while Select multiple is off. */
  readonly toolbar: ReactNode;
  /** The Rename, Trash, Move to… and Copy to… dialogs the keys and the toolbar open; null while none is. */
  readonly dialogs: ReactNode;
};

type Dialog =
  | { readonly kind: 'rename' | 'trash'; readonly node: FileNode }
  | { readonly kind: 'move' | 'copy'; readonly pageIds: readonly string[] };

/** A field that keeps its own keys: typing a name never moves the row. */
const isTextEntry = (target: EventTarget): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    (target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'checkbox'));

/** Focuses the row the intent names among the rows around `row`: its link, or the row itself. */
const focusRow = (row: HTMLElement, intent: Exclude<RowKeyIntent, 'rename' | 'trash'>): void => {
  const rows = [...(row.closest('[data-page-rows]')?.querySelectorAll<HTMLElement>('[data-page-row]') ?? [])];
  const index = rows.indexOf(row);
  const target = {
    next: rows[Math.min(index + 1, rows.length - 1)],
    prev: rows[Math.max(index - 1, 0)],
    first: rows[0],
    last: rows.at(-1),
  }[intent];
  if (target === undefined) return;
  (target.querySelector<HTMLElement>('[data-row-focus]') ?? target).focus();
};

const movedToast = (count: number, folder: string): string =>
  `Moved ${count} ${count === 1 ? 'page' : 'pages'} into ${folder}`;

export function usePageRows({
  driveId,
  parentId,
  tree,
  changed,
  renamed,
}: {
  readonly driveId: string;
  /** The folder the rows are listed in; null for the top of the drive. */
  readonly parentId: string | null;
  /** The whole drive tree: a drop never puts a folder inside itself. */
  readonly tree: readonly FileNode[];
  /** Void action: the tree reloads after a move, trash or copy. */
  readonly changed: () => void;
  /** Void action: the tree shows a new title at once. */
  readonly renamed: (pageId: string, title: string) => void;
}): PageRows {
  const client = useApiClient();
  const selection = useMultiSelection(driveId);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [dragging, setDragging] = useState<readonly string[]>([]);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const move = async (pageIds: readonly string[], folder: FileNode): Promise<void> => {
    try {
      await movePages(client, pageIds, { driveId, parentId: folder.id });
      toast.success(movedToast(pageIds.length, folder.name));
      if (selection.active) selection.clear();
      changed();
    } catch {
      toast.error('Error moving pages.');
    }
  };

  const rename = async (node: FileNode, title: string): Promise<void> => {
    try {
      await renamePage(client, node.id, title);
      renamed(node.id, title);
      toast.success('Page renamed.');
    } catch {
      toast.error('Error renaming page.');
    } finally {
      setDialog(null);
    }
  };

  const trash = async (node: FileNode, trashChildren: boolean): Promise<void> => {
    try {
      const answer = await trashPage(client, node.id, trashChildren);
      changed();
      toast.success('Page moved to trash.');
      noticeStillPublished(answer, 'trash');
    } catch {
      toast.error('Error moving page to trash.');
    } finally {
      setDialog(null);
    }
  };

  const behaviour = (node: FileNode, pending: boolean): RowBehaviour => ({
    'data-page-row': node.id,
    ...(dropTargetId === node.id ? { 'data-drop-target': '' } : {}),
    tabIndex: -1,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      // Keys typed in the row's open menu reach here through the portal; they are the menu's.
      if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target) || isTextEntry(event.target)) return;
      const intent = rowKeyIntent(event);
      if (intent === null) return;
      if (intent === 'rename' || intent === 'trash') {
        if (pending) return;
        event.preventDefault();
        setDialog({ kind: intent, node });
        return;
      }
      event.preventDefault();
      focusRow(event.currentTarget, intent);
    },
    draggable: !pending,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      if (pending) return;
      const ids = draggedIdsFor(node.id, selection.pageIds);
      event.dataTransfer.setData(PAGE_DRAG_TYPE, JSON.stringify(ids));
      event.dataTransfer.effectAllowed = 'move';
      setDragging(ids);
    },
    onDragEnd: () => {
      setDragging([]);
      setDropTargetId(null);
    },
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes(PAGE_DRAG_TYPE) || !canDropInto(tree, node, dragging)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (dropTargetId !== node.id) setDropTargetId(node.id);
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      const next = event.relatedTarget;
      if (dropTargetId === node.id && (!(next instanceof Node) || !event.currentTarget.contains(next))) setDropTargetId(null);
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes(PAGE_DRAG_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      setDropTargetId(null);
      setDragging([]);
      if (canDropInto(tree, node, dragging)) void move(dragging, node);
    },
  });

  const checkbox = (node: FileNode, className: string): ReactNode => {
    const rows = selection.rowSelection;
    if (rows === undefined) return null;
    return (
      <input
        type="checkbox"
        className={className}
        aria-label={`Select ${node.name}`}
        checked={rows.selectedIds.has(node.id)}
        onChange={() => rows.toggle(node)}
      />
    );
  };

  const pagesOf = (pageIds: readonly string[]): SelectedPageInfo[] =>
    pageIds.flatMap((id) => {
      const node = findNode(tree, id);
      return node === undefined ? [] : [{ id, title: node.name, type: node.pageType, driveId, parentId }];
    });

  const afterBulk = () => {
    setDialog(null);
    selection.exit();
    changed();
  };

  const one = dialog !== null && (dialog.kind === 'rename' || dialog.kind === 'trash') ? dialog.node : undefined;
  const many = dialog !== null && (dialog.kind === 'move' || dialog.kind === 'copy') ? pagesOf(dialog.pageIds) : [];

  return {
    behaviour,
    dropTargetId,
    menu: (node) => <PageObjectMenu driveId={driveId} pageId={node.id} title={node.name} />,
    checkbox,
    selection,
    toolbar: (
      <MultiSelectToolbar
        selection={selection}
        onMove={(pageIds) => setDialog({ kind: 'move', pageIds })}
        onCopy={(pageIds) => setDialog({ kind: 'copy', pageIds })}
        onTrashed={changed}
      />
    ),
    // Mounted only while one is open: a folder of rows carries no retained surface at rest.
    dialogs:
      dialog === null ? null : (
      <RetainedSurface fill={false}>
        <RenameDialog
          isOpen={dialog.kind === 'rename'}
          onClose={() => setDialog(null)}
          onRename={(title) => {
            if (one !== undefined) void rename(one, title);
          }}
          initialName={one?.name ?? ''}
          title="Rename Page"
          description="Enter a new name for your page."
        />
        <DeletePageDialog
          pageId={one?.id ?? ''}
          isOpen={dialog.kind === 'trash'}
          onClose={() => setDialog(null)}
          onConfirm={(trashChildren) => {
            if (one !== undefined) void trash(one, trashChildren);
          }}
          hasChildren={(one?.children?.length ?? 0) > 0}
        />
        <MovePageDialog isOpen={dialog.kind === 'move'} onClose={() => setDialog(null)} pages={many} onSuccess={afterBulk} />
        <CopyPageDialog isOpen={dialog.kind === 'copy'} onClose={() => setDialog(null)} pages={many} onSuccess={afterBulk} />
      </RetainedSurface>
      ),
  };
}
