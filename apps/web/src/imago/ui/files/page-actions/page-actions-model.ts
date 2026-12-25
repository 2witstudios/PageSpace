import type { PageTypeValue } from '@pagespace/lib/utils/enums';

/** The menu's title, as the board names it. */
export const pageActionsLabel = (title: string): string => `Page actions for ${title}`;

export const favoriteLabel = (isFavorite: boolean): string => (isFavorite ? 'Unfavorite' : 'Favorite');

export const protectLabel = (isPrivate: boolean): string => (isPrivate ? 'Unprotect page' : 'Protect page');

export const homePageLabel = (isHomePage: boolean): string =>
  isHomePage ? 'Remove as site front page' : 'Set as site front page';

/** The export formats a page type offers (apps/web's ExportDropdown, by type). */
export type ExportFormat = 'docx' | 'markdown' | 'csv' | 'xlsx';

export const exportFormatsFor = (pageType: PageTypeValue): readonly ExportFormat[] => {
  if (pageType === 'DOCUMENT') return ['docx', 'markdown'];
  if (pageType === 'SHEET') return ['csv', 'xlsx'];
  return [];
};

export const exportLabel = (format: ExportFormat): string =>
  ({ docx: 'Export as DOCX', markdown: 'Export as Markdown', csv: 'Export as CSV', xlsx: 'Export as Excel' })[format];

/** Dialogs the menu opens and the page's container owns (Rename, Share, Move/Copy, Trash…). */
export type PageActionDialog = 'add-child' | 'rename' | 'share' | 'permissions' | 'move' | 'copy' | 'trash';

/**
 * Where the menu opens: the page's own head (desktop and phone), or a row's ⋯ (a task, a
 * favorite, a recent, a folder's page, a browser tile). Format and Print act on the open page,
 * so they are the head's alone; Share is the row's, as the head has its own Share button.
 */
export type PageActionSurface = 'head' | 'row';

/** Said beside Publish for a private page. */
export const PRIVATE_PUBLISH_NOTE = 'Private in this drive. Publishing makes it public on the web.';

/** The page's publish state as the menu offers it; null when it offers no Publish at all. */
export type PublishMenuState =
  | { readonly kind: 'unpublished'; readonly isPrivate?: true }
  | { readonly kind: 'published'; readonly url: string; readonly stale: boolean };

/** The publish status the menu reads (usePublishStatusStore's PublishStatus, the fields it needs). */
export type PublishStatusView = {
  readonly published: boolean;
  readonly url: string | null;
  readonly available: boolean;
  readonly canEdit: boolean;
  readonly isStale: boolean;
};

/**
 * Whether and how the head's menu offers Publish: not for a type that cannot be published, nor
 * for a canvas (its own strip publishes it), nor while the status loads, nor where publishing is
 * unavailable or the viewer cannot edit.
 */
export const publishMenuStateOf = (
  pageType: PageTypeValue,
  publishable: boolean,
  status: PublishStatusView | undefined,
  isPrivate = false,
): PublishMenuState | null => {
  if (!publishable || pageType === 'CANVAS' || status === undefined) return null;
  if (!status.available || !status.canEdit) return null;
  if (!status.published || status.url === null) return { kind: 'unpublished', ...(isPrivate && { isPrivate: true as const }) };
  return { kind: 'published', url: status.url, stale: status.isStale };
};

/** The items of the "Published" submenu, in groups. */
export type PublishedItem =
  | { readonly kind: 'open-published'; readonly label: 'Open published page'; readonly url: string }
  | { readonly kind: 'copy-link'; readonly label: 'Copy link' }
  | { readonly kind: 'publish-changes'; readonly label: 'Publish changes' }
  | { readonly kind: 'publish-settings'; readonly label: 'Publish settings…' }
  | { readonly kind: 'unpublish'; readonly label: 'Unpublish' };

export const publishedItemsOf = (url: string, stale: boolean): readonly (readonly PublishedItem[])[] => [
  [
    { kind: 'open-published', label: 'Open published page', url },
    { kind: 'copy-link', label: 'Copy link' },
    ...(stale ? [{ kind: 'publish-changes', label: 'Publish changes' } as const] : []),
    { kind: 'publish-settings', label: 'Publish settings…' },
  ],
  [{ kind: 'unpublish', label: 'Unpublish' }],
];

/** A document's format choices, in the Format submenu. */
export type FormatChoice = { readonly mode: 'html' | 'markdown'; readonly label: string };

export const FORMAT_CHOICES: readonly FormatChoice[] = [
  { mode: 'html', label: 'Rich text' },
  { mode: 'markdown', label: 'Markdown' },
];

export type PageActionItem =
  | { readonly kind: 'open-new-tab'; readonly label: 'Open in new tab' }
  | { readonly kind: 'copy-link'; readonly label: 'Copy page link' }
  | { readonly kind: 'dialog'; readonly dialog: PageActionDialog; readonly label: string }
  | { readonly kind: 'favorite'; readonly label: string }
  | { readonly kind: 'protect'; readonly label: string }
  | { readonly kind: 'home-page'; readonly label: string }
  | { readonly kind: 'history'; readonly label: 'Version history' }
  | { readonly kind: 'publish'; readonly label: 'Publish to web'; readonly note?: string }
  | { readonly kind: 'published'; readonly label: 'Published'; readonly groups: readonly (readonly PublishedItem[])[] }
  | { readonly kind: 'format'; readonly label: 'Format'; readonly choices: readonly FormatChoice[] }
  | { readonly kind: 'export'; readonly label: 'Export'; readonly formats: readonly ExportFormat[] }
  | { readonly kind: 'print'; readonly label: 'Print' }
  | { readonly kind: 'select-multiple'; readonly label: 'Select multiple' };

export type PageActionGroup = readonly PageActionItem[];

export type PageActionsState = {
  readonly pageType: PageTypeValue;
  readonly isFavorite: boolean;
  readonly isPrivate: boolean;
  readonly isHomePage: boolean;
  /** Whether the viewer can set the front page of the drive's published site: an owner or admin, where the drive can publish. */
  readonly canSetFrontPage: boolean;
  readonly surface: PageActionSurface;
  /** Publish as the menu offers it (publishMenuStateOf); null for none. */
  readonly publish: PublishMenuState | null;
  /**
   * A new tab is a browser tab that shares the session. False in the native app, where
   * Capacitor hands one to Safari, signed out: there Open in new tab is left out, as
   * classic hides its tab actions on native.
   */
  readonly browserTabs: boolean;
};

const publishItemOf = (publish: PublishMenuState | null): PageActionItem[] => {
  if (publish === null) return [];
  if (publish.kind === 'unpublished') {
    return [{ kind: 'publish', label: 'Publish to web', ...(publish.isPrivate && { note: PRIVATE_PUBLISH_NOTE }) }];
  }
  return [{ kind: 'published', label: 'Published', groups: publishedItemsOf(publish.url, publish.stale) }];
};

/**
 * The page's own items: Version history · Publish · Format (documents) · Export · Print (where
 * the type exports). A row leaves out Format and Print, which act on the page that is open.
 */
const pageToolsOf = (state: PageActionsState): PageActionItem[] => {
  const exportFormats = exportFormatsFor(state.pageType);
  const head = state.surface === 'head';
  return [
    { kind: 'history', label: 'Version history' },
    ...publishItemOf(state.publish),
    ...(head && state.pageType === 'DOCUMENT' ? [{ kind: 'format', label: 'Format', choices: FORMAT_CHOICES } as const] : []),
    ...(exportFormats.length > 0 ? [{ kind: 'export', label: 'Export', formats: exportFormats } as const] : []),
    ...(head && exportFormats.length > 0 ? [{ kind: 'print', label: 'Print' } as const] : []),
  ];
};

/**
 * The page's actions, in the order PageTreeItem's context menu gives them, grouped by the
 * separators between them, with the page's own tools as the second group. Items the page type,
 * the surface or the viewer does not have are left out.
 */
export const pageActionGroups = (state: PageActionsState): readonly PageActionGroup[] => {
  const navigation: PageActionItem[] = [
    ...(state.browserTabs ? [{ kind: 'open-new-tab', label: 'Open in new tab' } as const] : []),
    { kind: 'copy-link', label: 'Copy page link' },
    { kind: 'dialog', dialog: 'add-child', label: 'Add child page' },
    { kind: 'dialog', dialog: 'rename', label: 'Rename' },
    ...(state.surface === 'row' ? [{ kind: 'dialog', dialog: 'share', label: 'Share' } as const] : []),
    { kind: 'favorite', label: favoriteLabel(state.isFavorite) },
    { kind: 'protect', label: protectLabel(state.isPrivate) },
    { kind: 'dialog', dialog: 'permissions', label: 'Permissions' },
  ];
  if (state.canSetFrontPage) navigation.push({ kind: 'home-page', label: homePageLabel(state.isHomePage) });
  const tree: PageActionItem[] = [
    { kind: 'select-multiple', label: 'Select multiple' },
    { kind: 'dialog', dialog: 'move', label: 'Move to...' },
    { kind: 'dialog', dialog: 'copy', label: 'Copy to...' },
  ];
  const trash: PageActionItem[] = [{ kind: 'dialog', dialog: 'trash', label: 'Trash' }];
  return [navigation, pageToolsOf(state), tree, trash].filter((group) => group.length > 0);
};
