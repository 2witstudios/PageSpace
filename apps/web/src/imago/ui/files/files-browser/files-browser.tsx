'use client';

import { withAllDrives } from '@/imago/ui/frame/drives/section-scope';
import { useAllDrives } from '@/imago/ui/frame/drives/use-section-scope';

// The folder browser (C-Files-Browser) at /[driveId]/files/browse/[[...path]]:
// the folder the path names, listed from the drive tree the pane shows, with
// the Files strip, the sortable table or tiles, each row's one page menu, the
// keys, drag to move, multi-select, and the empty and drop states.

import { useImagoPageId } from '../../chat/use-chat-data/use-chat-data';
import { useRouter } from '@/imago/routing/navigation';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import useSWR from 'swr';
import { renderErrorState, renderLoadingState } from '../../frame/edge-state/edge-state.render';
import { DRIVES, drivesFrom } from '../../frame/drives/drives';
import { PAGE_NOT_FOUND, renderNotFound } from '../../frame/not-found/not-found.render';
import { useUiState } from '../../store/store';
import type { UiState } from '../../store/state';
import { useCreateFile, fileHref } from '../create-file/create-file';
import type { FileNode } from '../file-model/file-node';
import { onlyListed, withPendingCreates } from '../tree-view/tree-view';
import { useFileTree } from '../use-file-tree/use-file-tree';
import { browseHref, resolveFolder, shortDate, typeLabelOf, viewOf, VIEW_STORAGE_KEY, type FilesView } from './files-browser-model';
import { renderFilesBrowser, type BrowserRow, type Crumb } from './files-browser.render';
import { rowCheckboxClass } from './files-browser-class';
import { DEFAULT_SORT, nextSort, sortNodes, type SortKey, type SortState } from './files-browser-sort';
import { useFolderUpload } from './use-folder-upload';
import { usePageRows } from './use-page-rows';

export type FilesBrowserProps = {
  readonly driveId: string;
  /** The folder ids from the top of the drive down, as the route names them; empty is the top. */
  readonly folderIds: readonly string[];
};

const selectPending = (state: UiState) => state.resources.pendingFiles;
const selectCreateError = (state: UiState) => state.resources.fileCreateError;

export function FilesBrowser({ driveId, folderIds }: FilesBrowserProps): ReactNode {
  const router = useRouter();
  const allDrives = useAllDrives(driveId);
  const folderHref = (path: Parameters<typeof browseHref>[1]) => withAllDrives(browseHref(driveId, path), allDrives);
  const tree = useFileTree(driveId);
  const imagoPageId = useImagoPageId();
  const pending = useUiState(selectPending);
  const createError = useUiState(selectCreateError);
  const drivesData = useSWR<unknown>(DRIVES);

  const [view, setView] = useState<FilesView>('list');
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT);

  // The chosen view is read after mount (the server has no storage to read) and kept for the next visit.
  useEffect(() => {
    setView(viewOf(window.localStorage.getItem(VIEW_STORAGE_KEY)));
  }, []);
  const chooseView = useCallback((next: FilesView) => {
    setView(next);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // Storage is unavailable (private mode, quota): the view still changes for this visit.
    }
  }, []);

  const drawn = useMemo(
    () =>
      tree.nodes === undefined
        ? undefined
        : withPendingCreates(onlyListed(tree.nodes, tree.listedIds), pending, driveId),
    [tree.nodes, tree.listedIds, pending, driveId],
  );
  const nodes = drawn?.nodes ?? [];
  const path = drawn === undefined ? undefined : resolveFolder(drawn.nodes, folderIds);
  const folder = path?.at(-1);
  const driveName = drivesFrom(drivesData.data, null)?.find((entry) => entry.id === driveId)?.name ?? 'Pages';

  const create = useCreateFile({
    driveId,
    nodes,
    selectedId: folder?.id ?? null,
    revalidate: tree.retry,
    open: (href) => router.push(withAllDrives(href, allDrives)),
  });

  const upload = useFolderUpload({ driveId, parentId: folder?.id ?? null, uploaded: tree.retry });
  const pageRows = usePageRows({
    driveId,
    parentId: folder?.id ?? null,
    tree: nodes,
    changed: tree.retry,
    renamed: tree.rename,
  });

  if (drawn === undefined) {
    return tree.error === undefined
      ? renderLoadingState('Loading files…')
      : renderErrorState({ title: 'Could not load these files', retry: tree.retry });
  }
  if (path === undefined) {
    return renderNotFound({ ...PAGE_NOT_FOUND, homeHref: folderHref([]), linkLabel: 'Back to Pages' });
  }

  const items = sortNodes(folder?.children ?? drawn.nodes, sort);

  const hrefOf = (node: FileNode): string =>
    node.kind === 'folder' ? folderHref([...path, node]) : withAllDrives(fileHref(driveId, node.id), allDrives);

  const rows: readonly BrowserRow[] = items.map((node): BrowserRow => {
    const isPending = drawn.pendingIds.includes(node.id);
    return {
      id: node.id,
      title: node.name,
      pageType: node.pageType,
      ...(node.id === imagoPageId ? { imago: true as const } : {}),
      typeLabel: typeLabelOf(node.pageType),
      updated: node.updatedAt === undefined ? null : shortDate(node.updatedAt),
      created: node.createdAt === undefined ? null : shortDate(node.createdAt),
      href: hrefOf(node),
      pending: isPending,
      dropTarget: pageRows.dropTargetId === node.id,
      behaviour: pageRows.behaviour(node, isPending),
      menu: isPending ? null : pageRows.menu(node),
      checkbox: isPending ? null : pageRows.checkbox(node, rowCheckboxClass),
    };
  });

  const crumbs: readonly Crumb[] = [
    { href: folderHref([]), label: driveName, current: path.length === 0 },
    ...path.map((node, index): Crumb => ({
      href: folderHref(path.slice(0, index + 1)),
      label: node.name,
      current: index === path.length - 1,
    })),
  ];

  return (
    <>
      {renderFilesBrowser({
        crumbs,
        view,
        onView: chooseView,
        sort,
        onSort: (key: SortKey) => setSort((current) => nextSort(current, key)),
        rows,
        folderName: folder?.name ?? driveName,
        empty: items.length === 0,
        dropCount: upload.dropCount,
        onNewPage: () => void create(),
        onUpload: upload.openPicker,
        ...upload.dropHandlers,
        picker: upload.picker,
        createError,
        uploadNotice: upload.notice,
        selecting: pageRows.selection.active,
        onToggleSelect: pageRows.selection.active ? pageRows.selection.exit : pageRows.selection.enter,
        toolbar: pageRows.toolbar,
      })}
      {pageRows.dialogs}
    </>
  );
}
