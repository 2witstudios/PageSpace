import type { TreePage } from "@/imago/retained/hooks/usePageTree";
import { findNodeAndParent } from "./tree-utils";

/**
 * The position a page takes when it is inserted at `insertAt` among `siblings` (its new siblings,
 * itself left out): 1 with none, half the first at the start, one past the last at the end, and
 * the midpoint between two.
 */
export function positionAt(siblings: readonly { position: number }[], insertAt: number): number {
  if (siblings.length === 0) return 1;
  if (insertAt <= 0) return (siblings[0]?.position ?? 1) / 2;
  if (insertAt >= siblings.length) return (siblings[siblings.length - 1]?.position ?? 0) + 1;
  const prev = siblings[insertAt - 1];
  const next = siblings[insertAt];
  return ((prev?.position ?? 0) + (next?.position ?? (prev?.position ?? 0) + 2)) / 2;
}

export type PageMove = {
  readonly pageId: string;
  readonly newParentId: string | null;
  readonly newPosition: number;
};

/**
 * Move up / Move down in the page tree: the page swaps places with its previous or next sibling
 * under the same parent. The way to reorder without dragging (touch, or no fine pointer at all).
 * Null when there is no sibling on that side, or the page is not in the tree.
 */
export function stepMove(tree: TreePage[], pageId: string, direction: "up" | "down"): PageMove | null {
  const found = findNodeAndParent(tree, pageId);
  if (found === null) return null;
  const siblings = found.parent?.children ?? tree;
  const at = siblings.findIndex((sibling) => sibling.id === pageId);
  const to = direction === "up" ? at - 1 : at + 1;
  if (at < 0 || to < 0 || to >= siblings.length) return null;
  const others = siblings.filter((sibling) => sibling.id !== pageId);
  return { pageId, newParentId: found.parent?.id ?? null, newPosition: positionAt(others, to) };
}
