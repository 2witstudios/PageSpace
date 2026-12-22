// The rules a folder page's and the files browser's rows share, apart from React: the keys a
// focused row answers, and which page drags may drop onto which folder.

import type { FileNode } from '../file-model/file-node';

/** The media type a dragged page row carries: its ids, never 'Files', so it is not an upload. */
export const PAGE_DRAG_TYPE = 'application/x-pagespace-pages';

export type RowKeyIntent = 'next' | 'prev' | 'first' | 'last' | 'rename' | 'trash';

type KeyLike = {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
};

const INTENTS: Readonly<Record<string, RowKeyIntent>> = {
  ArrowDown: 'next',
  ArrowUp: 'prev',
  Home: 'first',
  End: 'last',
  F2: 'rename',
  Delete: 'trash',
};

/** What a key on a focused row does; null leaves it to the link, the menu or the browser. */
export const rowKeyIntent = (event: KeyLike): RowKeyIntent | null => {
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return null;
  return INTENTS[event.key] ?? null;
};

/** A selected row drags the whole selection with it; any other row drags itself. */
export const draggedIdsFor = (pageId: string, selectedIds: readonly string[]): readonly string[] =>
  selectedIds.includes(pageId) ? selectedIds : [pageId];

/** A page anywhere in the tree, by id. */
export const findNode = (nodes: readonly FileNode[], id: string): FileNode | undefined => {
  for (const node of nodes) {
    if (node.id === id) return node;
    const inner = findNode(node.children ?? [], id);
    if (inner !== undefined) return inner;
  }
  return undefined;
};

const holds = (node: FileNode, id: string): boolean =>
  (node.children ?? []).some((child) => child.id === id || holds(child, id));

/**
 * Whether dragged pages may drop into a folder: only a folder takes them, and never one of the
 * dragged pages or a page inside one of them.
 */
export const canDropInto = (tree: readonly FileNode[], target: FileNode, draggedIds: readonly string[]): boolean => {
  if (target.kind !== 'folder' || draggedIds.length === 0 || draggedIds.includes(target.id)) return false;
  return draggedIds.every((id) => {
    const dragged = findNode(tree, id);
    return dragged === undefined || !holds(dragged, target.id);
  });
};
