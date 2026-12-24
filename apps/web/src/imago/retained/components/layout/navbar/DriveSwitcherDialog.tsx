"use client";

import { useEffect, useState } from "react";
import type { KeyboardEvent } from "react";
import { formatDistanceToNow } from "date-fns";
import Link from "@/imago/retained-adapters/link";
import { useRouter } from "@/imago/retained-adapters/navigation";
import { Check, Folder, Layers, Plus, Settings, Star } from "lucide-react";

import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/imago/retained/components/ui/command";
import CreateDriveDialog from "@/imago/retained/components/layout/left-sidebar/CreateDriveDialog";
import { useTouchDevice } from "@/hooks/useTouchDevice";
import { useFavoritesSync } from "@/imago/retained/hooks/useFavorites";
import { scopeDriveOf } from "@/imago/ui/frame/drives/section-scope";
import { useRouteAddress } from "@/imago/ui/frame/drives/use-section-scope";
import { stageFor } from "@/imago/ui/frame/stage/stage";
import { useDriveStore, type Drive } from "@/hooks/useDrive";
import { detectCoarsePointer } from "@/lib/pointer-capability";
import { cn } from "@/lib/utils";

import { useDrivePicker } from "./useDrivePicker";
import { OrgMark } from "@/components/orgs/OrgMark";
import { DriveMark, hasOwnDriveMark } from "@/components/drives/DriveMark";

interface DriveSwitcherDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * On touch, focusing the search raises the on-screen keyboard over the drives the person came to
 * tap. Focus the dialog itself instead (it stays inside, for Escape and screen readers); tapping
 * the search brings the keyboard up. With a mouse and keyboard the search is focused as usual.
 */
function keepKeyboardDownOnTouch(event: Event) {
  if (!detectCoarsePointer()) return;
  event.preventDefault();
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true });
}

/**
 * Dragging the list puts the keyboard away. Touch, not `scroll`: cmdk scrolls the list itself to
 * keep the highlighted row in view, which must not take the search away from someone typing.
 */
function dismissKeyboard() {
  if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
}

/**
 * The drive picker: a command palette, not a dropdown.
 *
 * The 256px dropdown it replaces was too narrow for the size of a real drive
 * list and had to fold its search, its sections, and its two actions into one
 * scrolling column. Here the search input, the All drives / Create drive bar,
 * and the keyboard hints are fixed chrome; only the drive list scrolls.
 *
 * Filtering is done by `useDrivePicker`, not by cmdk — the groups have to
 * behave differently under a query (Recent disappears) and cmdk's built-in
 * fuzzy match would rank across groups we want kept apart.
 */
export default function DriveSwitcherDialog({ open, onOpenChange }: DriveSwitcherDialogProps) {
  const [isCreateOpen, setCreateOpen] = useState(false);

  return (
    <>
      <CommandDialog
        open={open}
        onOpenChange={onOpenChange}
        title="Switch drive"
        description="Search your drives and open one"
        // Phone: top-anchored 12px below the safe area instead of centred, so
        // the keyboard never covers the input and the notch never covers the
        // dialog (the header pads the same inset; in the iOS app it is real);
        // the dialog becomes a column whose list takes whatever height is left
        // above the bottom inset. sm+: the usual centred 576px.
        className="max-sm:top-[calc(var(--safe-area-top)+0.75rem)] max-sm:flex max-sm:max-h-[calc(100dvh-var(--safe-area-top)-var(--safe-area-bottom)-1.5rem)] max-sm:max-w-[calc(100%-1.5rem)] max-sm:translate-y-0 max-sm:flex-col max-sm:[&_[data-slot=command]]:min-h-0 max-sm:[&_[data-slot=command]]:flex-1 sm:max-w-xl"
        showCloseButton
        // useDrivePicker owns filtering (Recent must vanish under a query, and
        // groups must not be re-ranked against each other). Item values are
        // `group:id`, so cmdk's own filter would hide rows matched by name.
        shouldFilter={false}
        onOpenAutoFocus={keepKeyboardDownOnTouch}
      >
        {/*
          The body — its query, its store subscriptions, its favourites sync —
          mounts only while the dialog is open. Every section's focus line
          renders one of these, and a closed one must cost a single state.
        */}
        <DrivePickerBody
          onClose={() => onOpenChange(false)}
          onCreate={() => {
            onOpenChange(false);
            setCreateOpen(true);
          }}
        />
      </CommandDialog>

      <CreateDriveDialog isOpen={isCreateOpen} setIsOpen={setCreateOpen} />
    </>
  );
}

interface DrivePickerBodyProps {
  onClose: () => void;
  onCreate: () => void;
}

function DrivePickerBody({ onClose, onCreate }: DrivePickerBodyProps) {
  const [query, setQuery] = useState("");
  // This dialog opens from every section's subtitle, including on a phone
  // where nothing else that syncs favourites or loads drives is mounted.
  useFavoritesSync();
  const fetchDrives = useDriveStore((state) => state.fetchDrives);
  useEffect(() => {
    fetchDrives();
  }, [fetchDrives]);

  const {
    favoriteDrives,
    recentDrives,
    allDrives,
    ownerGroups,
    isSearching,
    selectDrive,
    selectAllDrives,
    isFavorite,
    toggleFavorite,
  } = useDrivePicker(query);

  const router = useRouter();
  // The query needs no reset: this body unmounts with the dialog.
  const close = () => onClose();

  const handleSelect = (drive: Drive) => {
    close();
    selectDrive(drive);
  };

  // All drives is first and highlighted with no query, so a stray Enter on
  // the focus you are already in must be a no-op, not a trip to its home.
  const handleSelectAll = () => {
    close();
    if (isAllDrivesCurrent) return;
    selectAllDrives();
  };

  // Current comes from the route, not the persisted store: the store is only
  // synced to the URL while the sidebar is mounted, which on a phone (a closed
  // sheet) it is not, while this dialog opens from every section's subtitle.
  const currentDriveId = scopeDriveOf(stageFor(useRouteAddress()));
  const isAllDrivesCurrent = currentDriveId === null;

  // cmdk highlights its first row after every keystroke and Enter picks it.
  // With no query All drives is first: the way out, one Enter away. Under a
  // query it moves BELOW the results, so Enter picks the typed drive; when
  // nothing matches it is withheld, so Enter on a typo goes nowhere.
  const allDrivesRow = (
    <CommandGroup>
      <CommandItem
        value="focus:all"
        onSelect={handleSelectAll}
        aria-label={isAllDrivesCurrent ? "All drives, current" : "All drives"}
        aria-current={isAllDrivesCurrent ? "true" : undefined}
        className={cn("cursor-pointer gap-2.5", isAllDrivesCurrent && "bg-primary-soft")}
        data-current={isAllDrivesCurrent ? "true" : undefined}
        data-focus="all"
      >
        <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">All drives</span>
        {isAllDrivesCurrent && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />}
      </CommandItem>
    </CommandGroup>
  );

  // Shift+Enter favourites the highlighted row. cmdk keeps focus on the input
  // and walks rows via aria-activedescendant, so a button INSIDE a row is
  // unreachable from the keyboard and invisible to a screen reader; the star
  // is therefore a pointer affordance only, and this is the accessible path.
  // Capture phase, so cmdk's own Enter (select) never sees it.
  const handleKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" || !event.shiftKey) return;
    // Only from the search input, where cmdk's highlight is what the key
    // refers to; a focused button (Create drive) keeps its own Enter.
    if (!(event.target instanceof HTMLInputElement)) return;
    // From the input, Shift+Enter never selects: on a row that is not a
    // drive (All drives) it is a no-op rather than a navigation.
    event.preventDefault();
    event.stopPropagation();
    const selected = event.currentTarget.querySelector<HTMLElement>(
      '[cmdk-item][data-selected="true"][data-drive-id]'
    );
    if (!selected?.dataset.driveId) return;
    void toggleFavorite(selected.dataset.driveId);
  };

  const renderItem = (drive: Drive, group: string) => (
    <DriveRow
      key={`${group}:${drive.id}`}
      drive={drive}
      group={group}
      isCurrent={drive.id === currentDriveId}
      isFavorite={isFavorite(drive.id)}
      onSelect={() => handleSelect(drive)}
      onToggleFavorite={() => toggleFavorite(drive.id)}
    />
  );

  return (
      <div className="flex min-h-0 flex-1 flex-col" onKeyDownCapture={handleKeyDownCapture}>
      <CommandInput placeholder="Search drives…" value={query} onValueChange={setQuery} />

      {/*
        Fixed chrome under the input, outside the list on purpose: cmdk's
        arrow keys walk CommandItems, and Create drive is an action, not a
        destination — it should not sit between ↓ and the first row.
      */}
      <div className="flex shrink-0 border-b border-border bg-card">
        <button
          type="button"
          onClick={onCreate}
          className="flex h-10 flex-1 items-center justify-center gap-2 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:bg-accent focus-visible:text-foreground"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Create drive
        </button>
      </div>

      <CommandList
        className="max-h-[60vh] max-sm:min-h-0 max-sm:flex-1 max-sm:max-h-none"
        onTouchMove={dismissKeyboard}
      >
        {/* All drives is a focus like any drive: a row, first, and picking it keeps the section you are in. */}
        {!isSearching && allDrivesRow}

        {/* cmdk's own empty state never fires now that All drives is always a row. */}
        {allDrives.length === 0 && (
          <div className="py-6 text-center text-sm text-muted-foreground" role="status">
            {isSearching ? "No drives match." : "No drives yet."}
          </div>
        )}

        {favoriteDrives.length > 0 && (
          <CommandGroup heading="Favorites">
            {favoriteDrives.map((drive) => renderItem(drive, "favorite"))}
          </CommandGroup>
        )}

        {recentDrives.length > 0 && !isSearching && (
          <CommandGroup heading="Recent">
            {recentDrives.map((drive) => renderItem(drive, "recent"))}
          </CommandGroup>
        )}

        {/*
          DRV-9: the same drives under org headers and a Personal group. cmdk hides
          group headings from assistive tech, so the header's settings icon is only a pointer
          shortcut; the group's last option, "<org> settings", is the way to the org hub for the
          keyboard and screen readers (UI-1).
        */}
        {allDrives.length > 0 && ownerGroups && !isSearching ? (
          ownerGroups.map((group) => (
            <CommandGroup
              key={group.key}
              heading={
                <span className="flex items-center gap-2" data-testid={`picker-group-${group.kind}`}>
                  {group.kind === "org" && <OrgMark name={group.label} avatarUrl={group.avatarUrl} size="sm" decorative />}
                  <span>{group.label}</span>
                  <span className="text-muted-foreground/70">· {group.drives.length}</span>
                  {group.kind === "org" && (
                    <Link
                      href={`/orgs/${group.orgId}/settings`}
                      onClick={close}
                      className="ml-auto rounded p-0.5 text-muted-foreground hover:text-foreground"
                      aria-label={`${group.label} settings`}
                      title="Organization settings"
                    >
                      <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                    </Link>
                  )}
                </span>
              }
            >
              {group.drives.map((drive) => renderItem(drive, group.key))}
              {/* DRV-6: Restricted drives are never in the picker; every member finds them in the directory. */}
              {group.kind === "org" && (
                <CommandItem
                  value={`org-drives:${group.orgId}`}
                  onSelect={() => {
                    close();
                    router.push(`/orgs/${group.orgId}/drives`);
                  }}
                  className="cursor-pointer gap-2.5 text-muted-foreground"
                >
                  <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">Browse {group.label} drives</span>
                </CommandItem>
              )}
              {group.kind === "org" && (
                <CommandItem
                  value={`org-settings:${group.orgId}`}
                  onSelect={() => {
                    close();
                    router.push(`/orgs/${group.orgId}/settings`);
                  }}
                  className="cursor-pointer gap-2.5 text-muted-foreground"
                >
                  <Settings className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{group.label} settings</span>
                </CommandItem>
              )}
            </CommandGroup>
          ))
        ) : allDrives.length > 0 && (
          <CommandGroup heading={isSearching ? "Results" : `All drives · ${allDrives.length}`}>
            {allDrives.map((drive) => renderItem(drive, "all"))}
          </CommandGroup>
        )}

        {/* Not when nothing matched: alone it would be highlighted, and Enter on a typo must not leave the drive. */}

        {isSearching && allDrives.length > 0 && allDrivesRow}
      </CommandList>

      {/* Keyboard hints for a keyboard: gone on touch, where there is none to hint at. */}
      <div
        aria-hidden="true"
        className="flex h-9 items-center gap-4 border-t border-border px-3.5 text-xs text-muted-foreground pointer-coarse:hidden"
      >
        <span>
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd>
          move
        </span>
        <span>
          <Kbd>↵</Kbd>
          open
        </span>
        <span>
          <Kbd>⇧↵</Kbd>
          favorite
        </span>
        <span>
          <Kbd>esc</Kbd>
          close
        </span>
      </div>
      </div>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="mr-1 inline-flex h-5 min-w-[18px] items-center justify-center rounded border border-border bg-card px-1 font-sans text-[11px] text-foreground">
      {children}
    </kbd>
  );
}

interface DriveRowProps {
  drive: Drive;
  group: string;
  isCurrent: boolean;
  isFavorite: boolean;
  onSelect: () => void;
  onToggleFavorite: () => void;
}

function DriveRow({ drive, group, isCurrent, isFavorite, onSelect, onToggleFavorite }: DriveRowProps) {
  const isTouchDevice = useTouchDevice();

  const accessed =
    group === "recent" && drive.lastAccessedAt
      ? formatDistanceToNow(new Date(drive.lastAccessedAt), { addSuffix: true })
      : null;

  return (
    <CommandItem
      // Same drive can appear in Favorites and All; cmdk dedupes by value, so
      // the value carries the group. Filtering is ours (shouldFilter=false),
      // so an opaque value is fine.
      value={`${group}:${drive.id}`}
      onSelect={onSelect}
      // The option's name carries the state a nested control cannot: cmdk rows
      // are reached by aria-activedescendant, so nothing inside them is a
      // separate control to assistive tech.
      aria-label={[drive.name, isCurrent ? "current drive" : null, isFavorite ? "favorite" : null]
        .filter(Boolean)
        .join(", ")}
      className={cn("group/row cursor-pointer gap-2.5", isCurrent && "bg-primary-soft")}
      data-current={isCurrent ? "true" : undefined}
      data-drive-id={drive.id}
    >
      {hasOwnDriveMark(drive) ? (
        <DriveMark drive={drive} size="sm" decorative />
      ) : (
        <Folder className="h-4 w-4 shrink-0" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 truncate">{drive.name}</span>
      {accessed && <span className="text-xs text-muted-foreground tabular-nums">{accessed}</span>}
      {/*
        Pointer affordance only (aria-hidden): the keyboard path is Shift+Enter
        on the highlighted row, listed in the hint footer. cmdk selects the
        row on click, so stop the click here or a star tap switches drive.
      */}
      <span
        role="presentation"
        aria-hidden="true"
        data-testid="favorite-toggle"
        title={isFavorite ? "Remove from favorites" : "Add to favorites"}
        onClick={(event) => {
          event.stopPropagation();
          event.preventDefault();
          onToggleFavorite();
        }}
        className={cn(
          "flex h-6 w-6 items-center justify-center rounded-sm transition-opacity hover:bg-accent",
          // The highlighted row (cmdk's data-selected) shows its star as hover does,
          // so the keyboard sees what Shift+Enter will toggle.
          isTouchDevice || isFavorite
            ? "opacity-100"
            : "opacity-0 group-hover/row:opacity-100 group-data-[selected=true]/row:opacity-100"
        )}
      >
        <Star
          className={cn(
            "h-3.5 w-3.5",
            isFavorite ? "fill-yellow-500 text-yellow-500" : "text-muted-foreground"
          )}
        />
      </span>
      {isCurrent && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />}
    </CommandItem>
  );
}
