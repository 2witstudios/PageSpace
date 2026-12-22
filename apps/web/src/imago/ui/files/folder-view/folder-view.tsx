'use client';

import { useRouter } from '@/imago/routing/navigation';
import { useCallback, useMemo, type ReactNode } from 'react';
import { useUiState } from '../../store/store';
import type { UiState } from '../../store/state';
import { renderErrorState, renderLoadingState } from '../../frame/edge-state/edge-state.render';
import { PAGE_NOT_FOUND, renderNotFound } from '../../frame/not-found/not-found.render';
import { todayOf } from '../../time/time';
import { fileHref, isCreatingIn, useCreateFile } from '../create-file/create-file';
import { onlyListed, pathTo, withPendingCreates } from '../tree-view/tree-view';
import { useFileTree } from '../use-file-tree/use-file-tree';
import { withAllDrives } from '../../frame/drives/section-scope';
import { useAllDrives } from '../../frame/drives/use-section-scope';
import { browseHref } from '../files-browser/files-browser-model';
import { rowCheckboxClass } from '../files-browser/files-browser-class';
import { useFolderUpload } from '../files-browser/use-folder-upload';
import { usePageRows } from '../files-browser/use-page-rows';
import type { FileNode } from '../file-model/file-node';
import { renderFolderView } from './folder-view.render';

export type FolderViewProps = {
  readonly driveId: string;
  readonly folderId: string;
  /** The clock the Modified column reads; injected for tests. */
  readonly now?: () => Date;
};

const selectPending = (state: UiState) => state.resources.pendingFiles;
const selectCreateError = (state: UiState) => state.resources.fileCreateError;

const systemNow = (): Date => new Date();

/**
 * A FOLDER page at /imago/[driveId]/files/[pageId], in the object slot: its
 * children and the path down to it, read from the drive's tree, the one the
 * tree pane shows, so the browser lists exactly what the drive tree lists
 * and never asks the children route (which checks only the parent). It is
 * live with the tree; New document in the Folder tools strip creates a
 * document in this folder. Its rows share the files browser's: the page menu,
 * the keys, drag to move and multi-select; files dropped on it upload into it.
 */
export function FolderView({ driveId, folderId, now = systemNow }: FolderViewProps): ReactNode {
  const router = useRouter();
  const allDrives = useAllDrives(driveId);
  const tree = useFileTree(driveId);
  const pending = useUiState(selectPending);
  const createError = useUiState(selectCreateError);
  const { nodes, listedIds } = tree;

  const drawn = useMemo(
    () => (nodes === undefined ? undefined : withPendingCreates(onlyListed(nodes, listedIds), pending, driveId)),
    [nodes, listedIds, pending, driveId],
  );

  const open = useCallback((href: string) => router.push(withAllDrives(href, allDrives)), [allDrives, router]);
  const create = useCreateFile({
    driveId,
    nodes: drawn?.nodes ?? [],
    selectedId: folderId,
    revalidate: tree.retry,
    open,
  });
  const upload = useFolderUpload({ driveId, parentId: folderId, uploaded: tree.retry });
  const pageRows = usePageRows({ driveId, parentId: folderId, tree: drawn?.nodes ?? [], changed: tree.retry, renamed: tree.rename });
  const hrefFor = useCallback((pageId: string) => withAllDrives(fileHref(driveId, pageId), allDrives), [allDrives, driveId]);
  const filesHref = withAllDrives(`/${encodeURIComponent(driveId)}/files`, allDrives);

  if (drawn === undefined) {
    return tree.error === undefined
      ? renderLoadingState('Loading folder…')
      : renderErrorState({ title: 'Could not load this folder', retry: tree.retry });
  }
  // The drive tree is the authority on what the viewer sees: a folder it
  // does not list draws as any unknown page does.
  const path = pathTo(drawn.nodes, folderId);
  if (path === undefined) {
    return renderNotFound({ ...PAGE_NOT_FOUND, homeHref: filesHref, linkLabel: 'Back to Pages' });
  }
  const view = renderFolderView({
    path,
    // The Browse files link opens this folder in the browser: its path of ids from the top of the drive.
    filesHref: withAllDrives(browseHref(driveId, path), allDrives),
    hrefFor,
    pendingIds: drawn.pendingIds,
    today: todayOf(now()),
    create: () => void create(),
    creating: isCreatingIn(pending, driveId),
    createError,
    rowOf: (node: FileNode, pending: boolean) => ({
      behaviour: pageRows.behaviour(node, pending),
      dropTarget: pageRows.dropTargetId === node.id,
      menu: pending ? null : pageRows.menu(node),
      checkbox: pending ? null : pageRows.checkbox(node, rowCheckboxClass),
    }),
    selecting: pageRows.selection.active,
    onToggleSelect: pageRows.selection.active ? pageRows.selection.exit : pageRows.selection.enter,
    toolbar: pageRows.toolbar,
    upload: { ...upload.dropHandlers, dropCount: upload.dropCount, picker: upload.picker, onUpload: upload.openPicker, notice: upload.notice },
  });
  return (
    <>
      {view}
      {pageRows.dialogs}
    </>
  );
}
