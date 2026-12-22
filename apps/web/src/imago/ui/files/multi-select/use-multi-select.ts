'use client';

import { useMultiSelectStore } from '@/imago/retained/stores/useMultiSelectStore';
import type { FileNode } from '../file-model/file-node';

/** Multi-select on: every row carries a checkbox for its page. */
export type TreeRowSelection = {
  readonly selectedIds: ReadonlySet<string>;
  /** Void action: selects or clears one row's page. */
  readonly toggle: (node: FileNode) => void;
};

export type MultiSelection = {
  /** Select multiple is on in this drive. */
  readonly active: boolean;
  readonly selectedIds: ReadonlySet<string>;
  /** The page ids selected, in the order they were picked. */
  readonly pageIds: readonly string[];
  /** The rows' checkboxes, when the mode is on. */
  readonly rowSelection: TreeRowSelection | undefined;
  /** Void action: turns Select multiple on in this drive. */
  readonly enter: () => void;
  readonly exit: () => void;
  readonly clear: () => void;
};

/**
 * The tree's multi-select, on the vendored useMultiSelectStore that classic's tree uses. Only the
 * drive it was entered in counts as active.
 */
export function useMultiSelection(driveId: string): MultiSelection {
  const active = useMultiSelectStore((state) => state.isMultiSelectMode && state.activeDriveId === driveId);
  const selected = useMultiSelectStore((state) => state.selectedPages);
  const togglePage = useMultiSelectStore((state) => state.togglePageSelection);
  const enterMode = useMultiSelectStore((state) => state.enterMultiSelectMode);
  const exit = useMultiSelectStore((state) => state.exitMultiSelectMode);
  const clear = useMultiSelectStore((state) => state.clearSelection);
  const selectedIds = new Set(selected.keys());
  const rowSelection: TreeRowSelection | undefined = active
    ? {
        selectedIds,
        toggle: (node: FileNode) =>
          togglePage({ id: node.id, title: node.name, type: node.pageType, driveId, parentId: null }),
      }
    : undefined;
  return { active, selectedIds, pageIds: [...selected.keys()], rowSelection, enter: () => enterMode(driveId), exit, clear };
}
