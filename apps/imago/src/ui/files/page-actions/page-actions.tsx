'use client';

import { Fragment, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'sonner';
import { useApiClient } from '@/api/swr-provider';
import { RetainedSurface } from '@/retained-adapters/retained-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/retained/components/ui/dropdown-menu';
import { useDriveStore } from '@/retained/hooks/useDrive';
import { useMultiSelectStore } from '@/retained/stores/useMultiSelectStore';
import { isNativeApp } from '@/retained/lib/capacitor-bridge';
import { isPageTypeValue, type PageTypeValue } from '@pagespace/lib/utils/enums';
import { FAVORITES, favoritesOf } from '../favorites/favorites';
import { drivePageHref } from '../recents/recents';
import { pageKey, usePage } from '../page-object/page-object';
import { addFavorite, downloadExport, removeFavorite, setHomePage, setPageProtected } from './page-actions-api';
import { isContentMode } from '@/retained/components/layout/middle-content/content-header/useContentModeConversion';
import type { PageToolAction, PageToolsMenu } from '../page-tools/page-tools';
import {
  exportLabel,
  pageActionGroups,
  pageActionsLabel,
  type ExportFormat,
  type PageActionDialog,
  type PageActionItem,
} from './page-actions-model';

export type PageActionsMenuProps = {
  readonly driveId: string;
  readonly pageId: string;
  /** The control that opens the menu: one button element. */
  readonly trigger: ReactNode;
  /**
   * Void action: the page's container opens the dialog that owns an item (Rename, Share,
   * Move…). Without one, those items are not offered.
   */
  readonly onDialog?: (dialog: PageActionDialog) => void;
  /**
   * The page's own tools (Version history, Publish, Format, Print), from usePageTools: the
   * page's head passes them; a tree row does not, and its menu leaves them out.
   */
  readonly tools?: PageToolsMenu;
};

/** What runs once the menu has closed (a dialog or sheet to open); null for nothing. */
type AfterClose = MutableRefObject<(() => void) | null>;

/** The page fields the menu needs from GET /api/pages/[pageId]; null until the page loads. */
export type MenuPage = {
  readonly title: string;
  readonly type: PageTypeValue;
  readonly isPrivate: boolean;
  readonly parentId: string | null;
};

export const menuPageOf = (body: unknown): MenuPage | null => {
  if (typeof body !== 'object' || body === null) return null;
  const { title, type, isPrivate, parentId } = body as Record<string, unknown>;
  if (typeof title !== 'string' || typeof type !== 'string' || !isPageTypeValue(type)) return null;
  return { title, type, isPrivate: isPrivate === true, parentId: typeof parentId === 'string' ? parentId : null };
};

/** A filename a browser can save: the title without what a filesystem refuses. */
export const exportStem = (title: string): string =>
  title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().replace(/\s+/g, '-').toLowerCase() || 'download';

const EXTENSION: Readonly<Record<ExportFormat, string>> = { docx: 'docx', markdown: 'md', csv: 'csv', xlsx: 'xlsx' };

/** The format's name without the "Export as " the menu item carries. */
const formatName = (format: ExportFormat): string => exportLabel(format).replace('Export as ', '');

/**
 * The page "…" menu, shared by the page head and a tree row's hover "…". Its data loads only
 * while it is open, so a tree of rows does not fetch once per row.
 */
export function PageActionsMenu({ driveId, pageId, trigger, onDialog, tools }: PageActionsMenuProps) {
  const [open, setOpen] = useState(false);
  // An item that opens a dialog or sheet waits until the menu has closed and handed focus back:
  // opening it while this modal menu is still closing left `pointer-events: none` on the body.
  const afterClose = useRef<(() => void) | null>(null);
  const onOpenChange = (next: boolean) => {
    if (next) tools?.onOpen();
    setOpen(next);
  };
  return (
    <RetainedSurface fill={false}>
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        {open ? (
          <OpenPageActions driveId={driveId} pageId={pageId} onDialog={onDialog} tools={tools} afterClose={afterClose} />
        ) : null}
      </DropdownMenu>
    </RetainedSurface>
  );
}

function OpenPageActions({
  driveId,
  pageId,
  onDialog,
  tools,
  afterClose,
}: Pick<PageActionsMenuProps, 'driveId' | 'pageId' | 'onDialog' | 'tools'> & { readonly afterClose: AfterClose }) {
  const client = useApiClient();
  const { mutate } = useSWRConfig();
  const page = menuPageOf(usePage(pageId).data);
  const favorites = favoritesOf(useSWR<unknown>(FAVORITES).data, driveId);
  const drive = useDriveStore((state) => state.drives.find((candidate) => candidate.id === driveId));
  const updateDrive = useDriveStore((state) => state.updateDrive);
  const enterMultiSelect = useMultiSelectStore((state) => state.enterMultiSelectMode);
  const togglePage = useMultiSelectStore((state) => state.togglePageSelection);
  if (page === null) return null;

  const isFavorite = favorites.some((favorite) => favorite.id === pageId);
  // Read at open, never on the server: the menu's content renders only once opened.
  const isNative = isNativeApp();
  const canManageDrive = drive !== undefined && (drive.isOwned || drive.role === 'ADMIN');
  const isHomePage = drive?.homePageId === pageId;
  const groups = pageActionGroups({
    pageType: page.type,
    isFavorite,
    isPrivate: page.isPrivate,
    isHomePage,
    canManageDrive,
    surface: tools === undefined ? 'row' : 'head',
    publish: tools?.publish ?? null,
    browserTabs: !isNative,
  })
    .map((group) => group.filter((item) => item.kind !== 'dialog' || onDialog !== undefined))
    .filter((group) => group.length > 0);

  const toggleFavorite = async () => {
    const toastId = toast.loading(isFavorite ? 'Removing from favorites...' : 'Adding to favorites...');
    try {
      if (isFavorite) await removeFavorite(client, pageId);
      else await addFavorite(client, pageId);
      await mutate(FAVORITES);
      toast.success(isFavorite ? 'Page removed from favorites.' : 'Page added to favorites.', { id: toastId });
    } catch {
      toast.error('Error updating favorites.', { id: toastId });
    }
  };

  const toggleProtected = async () => {
    const nextPrivate = !page.isPrivate;
    const toastId = toast.loading(nextPrivate ? 'Protecting page...' : 'Unprotecting page...');
    try {
      await setPageProtected(client, pageId, nextPrivate);
      await mutate(pageKey(pageId));
      toast.success(nextPrivate ? 'Page is now private' : 'Page is now visible to all drive members', { id: toastId });
    } catch {
      toast.error('Error updating page privacy.', { id: toastId });
    }
  };

  const toggleHomePage = async () => {
    const next = isHomePage ? null : pageId;
    const toastId = toast.loading(next ? 'Setting home page...' : 'Removing home page...');
    try {
      await setHomePage(client, driveId, next);
      updateDrive(driveId, { homePageId: next });
      toast.success(next ? 'Home page set.' : 'Home page removed.', { id: toastId });
    } catch {
      toast.error('Error updating home page.', { id: toastId });
    }
  };

  const exportPage = async (format: ExportFormat) => {
    const toastId = toast.loading(`Exporting as ${formatName(format)}...`);
    try {
      await downloadExport(client, pageId, format, `${exportStem(page.title)}.${EXTENSION[format]}`);
      toast.success(`Exported as ${formatName(format)}`, { id: toastId });
    } catch {
      toast.error(`Failed to export as ${formatName(format)}`, { id: toastId });
    }
  };

  const selectMultiple = () => {
    enterMultiSelect(driveId);
    togglePage({ id: pageId, title: page.title, type: page.type, driveId, parentId: page.parentId });
  };

  /** Runs `action` once the menu has closed (it opens a dialog or sheet). */
  const later = (action: () => void) => () => {
    afterClose.current = action;
  };
  const tool = (action: PageToolAction) => () => tools?.run(action);

  /** The action a plain item runs; a link or submenu item is rendered on its own below. */
  const actionOf = (item: PageActionItem): (() => void) | undefined => {
    switch (item.kind) {
      case 'favorite':
        return () => void toggleFavorite();
      case 'protect':
        return () => void toggleProtected();
      case 'home-page':
        return () => void toggleHomePage();
      case 'dialog':
        return onDialog === undefined ? undefined : later(() => onDialog(item.dialog));
      case 'history':
        return later(tool({ kind: 'history' }));
      case 'publish':
        return tool({ kind: 'publish' });
      case 'select-multiple':
        return selectMultiple;
      case 'print':
        return () => window.print();
      default:
        return undefined;
    }
  };

  const renderItem = (item: PageActionItem): ReactNode => {
    if (item.kind === 'open-new-tab') {
      return (
        <DropdownMenuItem key={item.kind} asChild>
          <Link href={drivePageHref(driveId, pageId)} target="_blank" rel="noopener">
            {item.label}
          </Link>
        </DropdownMenuItem>
      );
    }
    if (item.kind === 'export') {
      return (
        <DropdownMenuSub key={item.kind}>
          <DropdownMenuSubTrigger>{item.label}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label="Export">
            {item.formats.map((format) => (
              <DropdownMenuItem key={format} onSelect={() => void exportPage(format)}>
                {exportLabel(format)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      );
    }
    if (item.kind === 'published') {
      return (
        <DropdownMenuSub key={item.kind}>
          <DropdownMenuSubTrigger>{item.label}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label={item.label}>
            {item.groups.map((group, index) => (
              <Fragment key={index}>
                {index === 0 ? null : <DropdownMenuSeparator />}
                {group.map((published) => {
                  switch (published.kind) {
                    case 'open-published':
                      return (
                        <DropdownMenuItem key={published.kind} asChild>
                          <a href={published.url} target="_blank" rel="noreferrer">
                            {published.label}
                          </a>
                        </DropdownMenuItem>
                      );
                    case 'publish-settings':
                      return (
                        <DropdownMenuItem key={published.kind} onSelect={later(tool({ kind: 'publish-settings' }))}>
                          {published.label}
                        </DropdownMenuItem>
                      );
                    default:
                      return (
                        <DropdownMenuItem
                          key={published.kind}
                          variant={published.kind === 'unpublish' ? 'destructive' : 'default'}
                          disabled={published.kind !== 'copy-link' && tools?.publishing === true}
                          onSelect={tool({ kind: published.kind })}
                        >
                          {published.label}
                        </DropdownMenuItem>
                      );
                  }
                })}
              </Fragment>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      );
    }
    if (item.kind === 'format') {
      return (
        <DropdownMenuSub key={item.kind}>
          <DropdownMenuSubTrigger>{item.label}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label={item.label}>
            <DropdownMenuRadioGroup
              value={tools?.contentMode}
              onValueChange={(mode) => {
                // Converting asks to confirm first, so it waits for the menu to close too.
                if (isContentMode(mode)) afterClose.current = tool({ kind: 'format', mode });
              }}
            >
              {item.choices.map((choice) => (
                <DropdownMenuRadioItem key={choice.mode} value={choice.mode} disabled={tools?.converting === true}>
                  {choice.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      );
    }
    return (
      <DropdownMenuItem
        key={`${item.kind}-${item.label}`}
        disabled={item.kind === 'publish' && tools?.publishing === true}
        onSelect={actionOf(item)}
      >
        {item.label}
      </DropdownMenuItem>
    );
  };

  return (
    // Radix names the menu after its trigger; the menu is named for the page instead.
    <DropdownMenuContent
      align="end"
      aria-label={pageActionsLabel(page.title)}
      aria-labelledby={undefined}
      onCloseAutoFocus={(event) => {
        const run = afterClose.current;
        afterClose.current = null;
        if (run === null) return;
        // The dialog or sheet takes focus; handing it back to the trigger first would only flash a ring.
        event.preventDefault();
        run();
      }}
    >
      {groups.map((group, index) => (
        <Fragment key={index}>
          {index === 0 ? null : <DropdownMenuSeparator />}
          {group.map(renderItem)}
        </Fragment>
      ))}
    </DropdownMenuContent>
  );
}
