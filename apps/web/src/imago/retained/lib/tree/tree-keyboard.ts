/**
 * The page tree's keyboard, apart from React: which key does what on a row, and which visible row
 * a move lands on. Up/Down step rows, Right opens a row or enters it, Left closes it or goes to its
 * parent, F2 renames, Delete trashes, and Shift+F10 or the ContextMenu key opens the row's menu.
 */

export type TreeKeyAction =
  | 'next'
  | 'prev'
  | 'expand'
  | 'collapse'
  | 'first-child'
  | 'parent'
  | 'rename'
  | 'trash'
  | 'menu';

export type TreeKeyRow = {
  hasChildren: boolean;
  isExpanded: boolean;
  /** The trash view's rows only restore or delete permanently: no Rename, no Trash. */
  isTrashView: boolean;
};

export type TreeKey = { key: string; shiftKey: boolean };

export const treeKeyAction = ({ key, shiftKey }: TreeKey, row: TreeKeyRow): TreeKeyAction | null => {
  switch (key) {
    case 'ArrowDown':
      return 'next';
    case 'ArrowUp':
      return 'prev';
    case 'ArrowRight':
      if (!row.hasChildren) return null;
      return row.isExpanded ? 'first-child' : 'expand';
    case 'ArrowLeft':
      return row.hasChildren && row.isExpanded ? 'collapse' : 'parent';
    case 'F2':
      return row.isTrashView ? null : 'rename';
    case 'Delete':
      return row.isTrashView ? null : 'trash';
    case 'ContextMenu':
      return 'menu';
    case 'F10':
      return shiftKey ? 'menu' : null;
    default:
      return null;
  }
};

/**
 * The visible row a move lands on, by index into the rows' depths (top to bottom); null when there
 * is none.
 */
export const treeKeyTarget = (
  depths: readonly number[],
  index: number,
  action: 'next' | 'prev' | 'first-child' | 'parent'
): number | null => {
  const depth = depths[index];
  if (depth === undefined) return null;
  switch (action) {
    case 'next':
      return index + 1 < depths.length ? index + 1 : null;
    case 'prev':
      return index > 0 ? index - 1 : null;
    case 'first-child':
      return depths[index + 1] === depth + 1 ? index + 1 : null;
    case 'parent':
      for (let candidate = index - 1; candidate >= 0; candidate -= 1) {
        if ((depths[candidate] ?? depth) < depth) return candidate;
      }
      return null;
  }
};
