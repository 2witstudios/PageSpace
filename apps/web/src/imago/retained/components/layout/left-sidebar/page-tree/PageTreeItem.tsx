"use client";

import React, { useState, useCallback, useMemo, CSSProperties, MouseEvent, KeyboardEvent } from "react";
import Link from "@/imago/retained-adapters/link";
import { useParams } from "@/imago/retained-adapters/navigation";
import { useTabsStore } from "@/stores/useTabsStore";
import { shouldOpenInNewTab } from "@/lib/tabs/tab-navigation-utils";
import {
  ChevronRight,
  ExternalLink,
  FolderPlus,
  Plus,
  Trash2,
  Pencil,
  Star,
  Undo2,
  CheckSquare,
  FolderInput,
  Copy,
  Lock,
  LockOpen,
  Users,
  Home,
  MoreHorizontal,
  ArrowUp,
  ArrowDown,
} from "lucide-react";
import { useTouchDevice } from "@/hooks/useTouchDevice";
import { useCapacitor } from "@/hooks/useCapacitor";
import { useIsTablet } from "@/hooks/useDeviceTier";
import { TreePage } from "@/hooks/usePageTree";
import { PageTypeIcon } from "@/imago/retained/components/common/PageTypeIcon";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/imago/retained/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/imago/retained/components/ui/dropdown-menu";
import { Checkbox } from "@/components/ui/checkbox";
import { useFavorites } from "@/imago/retained/hooks/useFavorites";
import { useDriveStore } from "@/hooks/useDrive";
import { drivePublishes } from '@/lib/drives/drive-publishes';
import { toast } from "sonner";
import { DeletePageDialog } from "@/imago/retained/components/dialogs/DeletePageDialog";
import { RenameDialog } from "@/imago/retained/components/dialogs/RenameDialog";
import { MovePageDialog } from "@/imago/retained/components/dialogs/MovePageDialog";
import { CopyPageDialog } from "@/imago/retained/components/dialogs/CopyPageDialog";
import { ShareDialog } from "@/imago/retained/components/layout/middle-content/content-header/page-settings/ShareDialog";
import { patch, del, post } from "@/lib/auth/auth-fetch";
import { noticeStillPublished } from "@/lib/canvas/still-published-notice";
import { refusalReason } from "@/imago/api/errors";
import { Projection } from "@/lib/tree/sortable-tree";
import { cn } from "@/lib/utils";
import { treeKeyAction, treeKeyTarget } from "@/lib/tree/tree-keyboard";
import { useSortable } from "@dnd-kit/sortable";
import { useMultiSelectStore, SelectedPageInfo } from "@/stores/useMultiSelectStore";
import { PageViewersInline } from "@/imago/retained/components/common/PageViewers";

export type DropPosition = "before" | "after" | "inside" | null;

/**
 * The row's actions are drawn twice from one list: into the context menu (right-click, and a long
 * press on touch) and into the ⋯ menu, the path that needs neither. The two Radix item families
 * take the same props, so the list only needs to know which family it is drawn with.
 */
type MenuKit = {
  Item: typeof ContextMenuItem | typeof DropdownMenuItem;
  Separator: typeof ContextMenuSeparator | typeof DropdownMenuSeparator;
};
const contextKit: MenuKit = { Item: ContextMenuItem, Separator: ContextMenuSeparator };
const dropdownKit: MenuKit = { Item: DropdownMenuItem, Separator: DropdownMenuSeparator };

/** Focuses the title of the visible row an arrow key lands on, within the row's tree. */
const focusTreeRow = (row: HTMLElement, action: "next" | "prev" | "first-child" | "parent") => {
  const tree = row.closest("nav") ?? row.ownerDocument.body;
  const rows = Array.from(tree.querySelectorAll<HTMLElement>("[data-tree-node-id]"));
  const depths = rows.map((candidate) => Number(candidate.dataset.treeDepth ?? 0));
  const target = treeKeyTarget(depths, rows.indexOf(row), action);
  if (target === null) return;
  rows[target]?.querySelector<HTMLElement>("a[href]")?.focus();
};

interface HandleProps {
  ref: (element: HTMLElement | null) => void;
  listeners: ReturnType<typeof useSortable>["listeners"];
  attributes: ReturnType<typeof useSortable>["attributes"];
}

interface WrapperProps {
  ref: (element: HTMLElement | null) => void;
  style: CSSProperties;
}

export interface PageTreeItemProps {
  item: TreePage;
  /** The drive of the tree the row is in. The address can name another one: All drives shows every drive's tree. */
  driveId: string;
  depth: number;
  isActive: boolean;
  isOver: boolean;
  dropPosition: DropPosition;
  projectedDepth?: number | null;
  projected: Projection | null;
  handleProps: HandleProps;
  wrapperProps: WrapperProps;
  isExpanded: boolean;
  onToggleExpand: (id: string) => void;
  onOpenCreateDialog: (parentId: string | null) => void;
  mutate: () => void;
  isTrashView?: boolean;
  /** Phone and touch-screen rows are 44px tall (C-Resp-Phone-Tree), with a finger-sized chevron. */
  roomyRows?: boolean;
  /** Move up / Move down: reorder among siblings without dragging. Absent where order is fixed. */
  onMoveStep?: (id: string, direction: "up" | "down") => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  // For file drop indicators
  fileDragState?: {
    overId: string | null;
    dropPosition: DropPosition;
  };
}

export const PageTreeItem = React.memo(function PageTreeItem({
  item,
  driveId,
  depth,
  isActive,
  isOver,
  dropPosition: internalDropPosition,
  projectedDepth,
  projected,
  handleProps,
  wrapperProps,
  isExpanded,
  onToggleExpand,
  onOpenCreateDialog,
  mutate,
  isTrashView = false,
  roomyRows = false,
  onMoveStep,
  canMoveUp = false,
  canMoveDown = false,
  fileDragState,
}: PageTreeItemProps) {
  // Silence unused var - projected is passed but only needed for future use
  void projected;

  // Use projected depth for indicator positioning when available
  const indicatorDepth = projectedDepth ?? depth;

  const [isHovered, setIsHovered] = useState(false);
  const [isConfirmTrashOpen, setConfirmTrashOpen] = useState(false);
  const [isRenameOpen, setRenameOpen] = useState(false);
  const [isMoveOpen, setMoveOpen] = useState(false);
  const [isCopyOpen, setCopyOpen] = useState(false);
  // Null until first asked for: a mounted ShareDialog, even closed, asks the server what the viewer may do, once per row.
  const [isPermissionsOpen, setPermissionsOpen] = useState<boolean | null>(null);
  const [isActionsOpen, setActionsOpen] = useState(false);
  const params = useParams();
  const { addFavorite, removeFavorite, isFavorite } = useFavorites();
  const createTab = useTabsStore((state) => state.createTab);
  const isTouchDevice = useTouchDevice();
  const { isNative } = useCapacitor();
  const isTablet = useIsTablet();
  const hideTabActions = isNative && !isTablet;
  const hasChildren = item.children && item.children.length > 0;

  // Front page of the drive's published site (owner/admin, where the drive can publish).
  // Primitive selectors: a tree row only re-renders when these booleans flip,
  // not on every drives-store refresh.
  const canSetFrontPage = useDriveStore((state) => {
    const drive = state.drives.find((d) => d.id === driveId);
    return !!drive && (drive.isOwned || drive.role === 'ADMIN') && drivePublishes(drive);
  });
  const isHomePage = useDriveStore(
    (state) => {
      const drive = state.drives.find((d) => d.id === driveId);
      return drive?.homePageId === item.id && drivePublishes(drive);
    }
  );
  const updateDriveInStore = useDriveStore((state) => state.updateDrive);

  // Multi-select state
  const isMultiSelectMode = useMultiSelectStore((state) => state.isMultiSelectMode);
  const activeDriveId = useMultiSelectStore((state) => state.activeDriveId);
  const enterMultiSelectMode = useMultiSelectStore((state) => state.enterMultiSelectMode);
  const togglePageSelection = useMultiSelectStore((state) => state.togglePageSelection);
  const isPageSelected = useMultiSelectStore((state) => state.selectedPages.has(item.id));

  const isInMultiSelectMode = isMultiSelectMode && activeDriveId === driveId;

  // Memoize page info for selection to prevent unnecessary re-renders
  const pageInfo: SelectedPageInfo = useMemo(() => ({
    id: item.id,
    title: item.title,
    type: item.type,
    driveId: driveId,
    parentId: item.parentId ?? null,
  }), [item.id, item.title, item.type, item.parentId, driveId]);

  const handleEnterMultiSelect = useCallback(() => {
    enterMultiSelectMode(driveId);
    togglePageSelection(pageInfo);
  }, [enterMultiSelectMode, driveId, togglePageSelection, pageInfo]);

  const handleCheckboxClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    togglePageSelection(pageInfo);
  }, [togglePageSelection, pageInfo]);

  const linkHref = `/dashboard/${driveId}/${item.id}`;

  // Handle Cmd/Ctrl+click or middle-click to open in new tab
  const handleLinkClick = useCallback((e: MouseEvent<HTMLAnchorElement>) => {
    if (shouldOpenInNewTab(e)) {
      e.preventDefault();
      createTab({ path: linkHref, activate: false });
    }
    // Normal clicks are handled by useTabSync via URL change
  }, [linkHref, createTab]);

  // Handle middle-click on mousedown (for middle-click detection)
  const handleMouseDown = useCallback((e: MouseEvent<HTMLAnchorElement>) => {
    e.stopPropagation();
    if (e.button === 1) {
      e.preventDefault();
      createTab({ path: linkHref, activate: false });
    }
  }, [linkHref, createTab]);

  // Open in new tab from context menu (opens in background like browsers)
  const handleOpenInNewTab = useCallback(() => {
    createTab({ path: linkHref, activate: false });
  }, [linkHref, createTab]);

  // Combine file drops AND internal dnd-kit drags for drop indicators
  const isFileDragOver = fileDragState?.overId === item.id;
  const isInternalDragOver = isOver && !isActive;
  const showDropIndicator = isFileDragOver || isInternalDragOver;

  // Determine drop position:
  // - For file drags: use fileDragState.dropPosition
  // - For internal drags: use dropPosition from SortableTree
  const dropPosition: DropPosition = isFileDragOver
    ? fileDragState?.dropPosition ?? null
    : internalDropPosition ?? null;

  const handleRename = async (newName: string) => {
    const toastId = toast.loading("Renaming page...");
    try {
      await patch(`/api/pages/${item.id}`, { title: newName });
      await mutate();
      toast.success("Page renamed.", { id: toastId });
    } catch {
      toast.error("Error renaming page.", { id: toastId });
    } finally {
      setRenameOpen(false);
    }
  };

  const handleDelete = async (trashChildren: boolean) => {
    const toastId = toast.loading("Moving page to trash...");
    try {
      const answer = await del(`/api/pages/${item.id}`, { trash_children: trashChildren });
      await mutate();
      toast.success("Page moved to trash.", { id: toastId });
      noticeStillPublished(answer, "trash");
    } catch {
      toast.error("Error moving page to trash.", { id: toastId });
    } finally {
      setConfirmTrashOpen(false);
    }
  };

  const handleRestore = async () => {
    const toastId = toast.loading("Restoring page...");
    try {
      const { message } = await post<{ message: string }>(`/api/pages/${item.id}/restore`);
      await mutate();
      toast.success(message, { id: toastId });
    } catch (error) {
      toast.error(refusalReason(error) ?? "Error restoring page.", { id: toastId });
    }
  };

  const handlePermanentDelete = async () => {
    const toastId = toast.loading("Permanently deleting page...");
    try {
      const { message } = await del<{ message: string }>(`/api/trash/${item.id}`);
      await mutate();
      toast.success(message, { id: toastId });
    } catch (error) {
      toast.error(refusalReason(error) ?? "Error permanently deleting page.", { id: toastId });
    }
  };

  const handleFavoriteToggle = async () => {
    const isCurrentlyFavorite = isFavorite(item.id);
    const action = isCurrentlyFavorite ? removeFavorite : addFavorite;
    const actionVerb = isCurrentlyFavorite ? "Removing from" : "Adding to";
    const toastId = toast.loading(`${actionVerb} favorites...`);
    try {
      await action(item.id);
      toast.success(`Page ${actionVerb.toLowerCase()} favorites.`, { id: toastId });
    } catch {
      toast.error(`Error updating favorites.`, { id: toastId });
    }
  };

  const handleHomePageToggle = async () => {
    const next = isHomePage ? null : item.id;
    const toastId = toast.loading(next ? "Setting front page..." : "Removing front page...");
    try {
      await patch(`/api/drives/${driveId}`, { homePageId: next });
      // No tree mutate: the page tree itself didn't change. The server's
      // drive:updated broadcast refreshes other clients.
      updateDriveInStore(driveId, { homePageId: next });
      toast.success(next ? "Site front page set." : "Site front page removed.", { id: toastId });
    } catch {
      toast.error("Error updating the site front page.", { id: toastId });
    }
  };

  const handlePrivacyToggle = async () => {
    const nextPrivate = !item.isPrivate;
    const toastId = toast.loading(nextPrivate ? "Protecting page..." : "Unprotecting page...");
    try {
      const answer = await patch(`/api/pages/${item.id}`, { isPrivate: nextPrivate });
      await mutate();
      toast.success(nextPrivate ? "Page is now private" : "Page is now visible to all drive members", { id: toastId });
      noticeStillPublished(answer, "private");
    } catch {
      toast.error("Error updating page privacy.", { id: toastId });
    }
  };

  // The row's keyboard (IMX-6.7): arrows move between rows and open or close them, F2 renames,
  // Delete trashes, Shift+F10 and the ContextMenu key open the ⋯ menu. Keys from the row's menus,
  // portalled out of the row, and from a row being dragged are not the row's.
  const handleRowKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isActive || !event.currentTarget.contains(event.target as Node)) return;
    const target = event.target as HTMLElement;
    if (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
    const action = treeKeyAction(event, { hasChildren: Boolean(hasChildren), isExpanded, isTrashView });
    if (action === null) return;
    event.preventDefault();
    switch (action) {
      case "expand":
      case "collapse":
        onToggleExpand(item.id);
        return;
      case "rename":
        setRenameOpen(true);
        return;
      case "trash":
        setConfirmTrashOpen(true);
        return;
      case "menu":
        setActionsOpen(true);
        return;
      default:
        focusTreeRow(event.currentTarget, action);
    }
  };

  const menuItems = ({ Item, Separator }: MenuKit) =>
    isTrashView ? (
      <>
        <Item onSelect={handleRestore}>
          <Undo2 className="mr-2 h-4 w-4" />
          <span>Restore</span>
        </Item>
        <Item
          onSelect={handlePermanentDelete}
          className="text-red-500 focus:text-red-500"
        >
          <Trash2 className="mr-2 h-4 w-4" />
          <span>Delete Permanently</span>
        </Item>
      </>
    ) : (
      <>
        {!hideTabActions && (
          <Item onSelect={handleOpenInNewTab}>
            <ExternalLink className="mr-2 h-4 w-4" />
            <span>Open in new tab</span>
          </Item>
        )}
        <Item onSelect={() => onOpenCreateDialog(item.id)}>
          <FolderPlus className="mr-2 h-4 w-4" />
          <span>Add child page</span>
        </Item>
        <Item onSelect={() => setRenameOpen(true)}>
          <Pencil className="mr-2 h-4 w-4" />
          <span>Rename</span>
        </Item>
        <Item onSelect={handleFavoriteToggle}>
          <Star
            className={cn(
              "mr-2 h-4 w-4",
              isFavorite(item.id) && "text-yellow-500 fill-yellow-500"
            )}
          />
          <span>{isFavorite(item.id) ? "Unfavorite" : "Favorite"}</span>
        </Item>
        <Item onSelect={handlePrivacyToggle}>
          {item.isPrivate ? (
            <LockOpen className="mr-2 h-4 w-4" />
          ) : (
            <Lock className="mr-2 h-4 w-4" />
          )}
          <span>{item.isPrivate ? "Unprotect page" : "Protect page"}</span>
        </Item>
        <Item onSelect={() => setPermissionsOpen(true)}>
          <Users className="mr-2 h-4 w-4" />
          <span>Permissions</span>
        </Item>
        {canSetFrontPage && (
          <Item onSelect={handleHomePageToggle}>
            <Home className="mr-2 h-4 w-4" />
            <span>{isHomePage ? "Remove as site front page" : "Set as site front page"}</span>
          </Item>
        )}
        {onMoveStep && (
          <>
            <Separator />
            <Item disabled={!canMoveUp} onSelect={() => onMoveStep(item.id, "up")}>
              <ArrowUp className="mr-2 h-4 w-4" />
              <span>Move up</span>
            </Item>
            <Item disabled={!canMoveDown} onSelect={() => onMoveStep(item.id, "down")}>
              <ArrowDown className="mr-2 h-4 w-4" />
              <span>Move down</span>
            </Item>
          </>
        )}
        <Separator />
        <Item onSelect={handleEnterMultiSelect}>
          <CheckSquare className="mr-2 h-4 w-4" />
          <span>Select multiple</span>
        </Item>
        <Item onSelect={() => setMoveOpen(true)}>
          <FolderInput className="mr-2 h-4 w-4" />
          <span>Move to...</span>
        </Item>
        <Item onSelect={() => setCopyOpen(true)}>
          <Copy className="mr-2 h-4 w-4" />
          <span>Copy to...</span>
        </Item>
        <Separator />
        <Item
          onSelect={() => setConfirmTrashOpen(true)}
          className="text-red-500 focus:text-red-500"
        >
          <Trash2 className="mr-2 h-4 w-4" />
          <span>Trash</span>
        </Item>
      </>
    );

  return (
    <>
      <div
        ref={wrapperProps.ref}
        style={wrapperProps.style}
        className={cn("relative", isActive && "z-50")}
        onMouseEnter={() => !isTouchDevice && setIsHovered(true)}
        onMouseLeave={() => !isTouchDevice && setIsHovered(false)}
      >
        {/* Drop indicator - BEFORE */}
        {showDropIndicator && dropPosition === "before" && (
          <div className="relative">
            <div
              className="absolute left-0 right-0 h-0.5 bg-primary -top-[1px] pointer-events-none z-10"
              style={{ left: `${indicatorDepth * 12 + 4}px` }}
            />
            <div className="h-0.5 w-full" />
          </div>
        )}

        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              {...handleProps.attributes}
              data-tree-node-id={item.id}
              data-tree-depth={depth}
              onKeyDown={handleRowKeyDown}
              className={cn(
                "group relative flex items-center px-1 py-1.5 rounded-lg transition-all duration-200 outline-none ring-0 focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0",
                showDropIndicator && dropPosition === "inside" &&
                  "bg-primary/10 dark:bg-primary/20 ring-2 ring-primary ring-inset",
                !isActive && !showDropIndicator &&
                  "hover:bg-gray-200 dark:hover:bg-gray-700",
                params.pageId === item.id && "bg-gray-200 dark:bg-gray-700",
                roomyRows && "min-h-[44px]",
                isInMultiSelectMode && isPageSelected && "bg-primary/10 dark:bg-primary/20 ring-1 ring-primary/50"
              )}
              style={{ paddingLeft: `${depth * 8 + 16}px` }}
            >
              {/* Multi-select Checkbox */}
              {isInMultiSelectMode && (
                <div
                  className="flex items-center mr-1"
                  onClick={handleCheckboxClick}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <Checkbox
                    checked={isPageSelected}
                    className="h-4 w-4"
                    aria-label={`Select ${item.title}`}
                  />
                </div>
              )}

              {/* Expand/Collapse Chevron — absolutely positioned in the indent gutter so it doesn't shift the icon */}
              {hasChildren && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleExpand(item.id);
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  aria-expanded={isExpanded}
                  aria-label={isExpanded ? "Collapse" : "Expand"}
                  className={cn(
                    "absolute flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors cursor-pointer",
                    // A roomy (phone or touch) row's chevron takes the row's full height, nudged
                    // left into the indent so it does not cover the drag handle beside it.
                    roomyRows ? "h-11 w-6 -ml-1" : "w-4 h-4"
                  )}
                  style={{ left: `${depth * 8}px` }}
                >
                  <ChevronRight
                    className={cn(
                      "h-3 w-3 text-gray-500 transition-transform duration-200",
                      isExpanded && "rotate-90"
                    )}
                  />
                </button>
              )}

              {/* Icon - Drag Handle */}
              <div
                ref={handleProps.ref}
                {...handleProps.listeners}
                className="p-0.5 rounded hover:bg-gray-200 dark:hover:bg-gray-700 cursor-grab active:cursor-grabbing touch-manipulation select-none"
              >
                <PageTypeIcon
                  type={item.type}
                  pageId={item.id}
                  isTaskLinked={item.isTaskLinked}
                  className={cn(
                    "h-4 w-4 flex-shrink-0",
                    hasChildren ? "text-primary" : "text-gray-500"
                  )}
                />
              </div>

              {/* Change indicator dot */}
              {item.hasChanges && (
                <span
                  role="img"
                  className="w-2 h-2 rounded-full bg-blue-500 flex-shrink-0 ml-1"
                  aria-label="Has changes since last viewed"
                />
              )}

              {/* Title - Click to Navigate. Its press reaches the row's context-menu trigger, so a
                  long press opens the actions on touch; the iOS link callout would take it first. */}
              <Link
                href={linkHref}
                aria-current={params.pageId === item.id ? "page" : undefined}
                onClick={handleLinkClick}
                onMouseDown={hideTabActions ? undefined : handleMouseDown}
                onTouchEnd={(e) => e.stopPropagation()}
                className="flex-1 min-w-0 ml-1.5 truncate text-sm font-medium text-gray-900 dark:text-gray-100 hover:underline cursor-pointer touch-manipulation [-webkit-touch-callout:none]"
              >
                {item.title}
              </Link>

              {/* Private page indicator */}
              {item.isPrivate && (
                <Lock className="h-3 w-3 flex-shrink-0 text-muted-foreground ml-1" aria-label="Private page" />
              )}

              {/* Site front page indicator */}
              {isHomePage && (
                <Home className="h-3 w-3 flex-shrink-0 text-muted-foreground ml-1" aria-label="Site front page" />
              )}

              {/* Currently viewing indicators */}
              <PageViewersInline pageId={item.id} />

              {/* Action Button - Add child */}
              <div
                className={cn(
                  "flex items-center ml-2 transition-opacity duration-200",
                  // Tab reaches these buttons without a hover: they show while one holds focus.
                  isTouchDevice || isHovered ? "opacity-100" : "opacity-0 focus-within:opacity-100"
                )}
              >
                <button
                  className="p-1 rounded hover:bg-gray-200 dark:hover:bg-gray-700 cursor-pointer"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenCreateDialog(item.id);
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  aria-label="Add child page"
                >
                  <Plus className="h-3 w-3 text-gray-500" />
                </button>
              </div>

              {/* Row actions ⋯ (IMX-6.7): the same actions as the context menu, for a pointer that
                  has no right-click and a keyboard (Shift+F10 opens it). Shown on hover and keyboard
                  focus, and always on a touch screen, which has no hover. */}
              <div
                className={cn(
                  "flex items-center transition-opacity duration-200 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100",
                  (isTouchDevice || isActionsOpen) && "opacity-100"
                )}
              >
                <DropdownMenu open={isActionsOpen} onOpenChange={setActionsOpen}>
                  <DropdownMenuTrigger asChild>
                    <button
                      className="p-1 rounded hover:bg-gray-200 dark:hover:bg-gray-700 cursor-pointer"
                      onPointerDown={(e) => e.stopPropagation()}
                      aria-label={`Actions for ${item.title}`}
                    >
                      <MoreHorizontal className="h-3 w-3 text-gray-500" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-48">
                    {menuItems(dropdownKit)}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>

              {/* Visual hint for inside drop */}
              {showDropIndicator && dropPosition === "inside" && (
                <div className="absolute inset-0 pointer-events-none">
                  <div className="absolute inset-x-4 inset-y-1 border-2 border-primary rounded-md opacity-50" />
                </div>
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-48">
            {menuItems(contextKit)}
          </ContextMenuContent>
        </ContextMenu>

        {/* Drop indicator - AFTER */}
        {showDropIndicator && dropPosition === "after" && (
          <div className="relative">
            <div className="h-0.5 w-full" />
            <div
              className="absolute left-0 right-0 h-0.5 bg-primary -bottom-[1px] pointer-events-none z-10"
              style={{ left: `${indicatorDepth * 12 + 4}px` }}
            />
          </div>
        )}
      </div>

      <DeletePageDialog
        pageId={item.id}
        isOpen={isConfirmTrashOpen}
        onClose={() => setConfirmTrashOpen(false)}
        onConfirm={handleDelete}
        hasChildren={hasChildren}
      />

      <RenameDialog
        isOpen={isRenameOpen}
        onClose={() => setRenameOpen(false)}
        onRename={handleRename}
        initialName={item.title}
        title="Rename Page"
        description="Enter a new name for your page."
      />

      <MovePageDialog
        isOpen={isMoveOpen}
        onClose={() => setMoveOpen(false)}
        pages={[pageInfo]}
        onSuccess={() => mutate()}
      />

      <CopyPageDialog
        isOpen={isCopyOpen}
        onClose={() => setCopyOpen(false)}
        pages={[pageInfo]}
        onSuccess={() => mutate()}
      />

      {isPermissionsOpen !== null && (
        <ShareDialog
          driveId={driveId}
          pageId={item.id}
          defaultTab="permissions"
          open={isPermissionsOpen}
          onOpenChange={setPermissionsOpen}
        />
      )}
    </>
  );
});
