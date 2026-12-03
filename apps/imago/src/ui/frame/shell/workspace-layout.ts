import { dockedColumns, TOKEN_WIDTHS, type PaneSizes } from '../pane-resize/pane-sizes';
import { columnsFor, type Columns } from '../stage/columns';
import { isHideableSection, paneLayout, type HideableSection, type PaneLayout, type Stage } from '../stage/stage';
import type { ViewportTier } from '../viewport/viewport-tier';

export type WorkspaceSlot = 'list' | 'object' | 'chat' | 'empty';
export type FocusSlot = WorkspaceSlot | 'rail';
type Placement = 'inline' | 'overlay' | 'screen' | 'hidden';

export type SlotLayout = {
  readonly placement: Placement;
  readonly left: string;
  readonly right: string;
  readonly interactive: boolean;
};

type WorkspaceChoices = {
  readonly collapsedSections: readonly HideableSection[];
  readonly imagoCollapsed: boolean;
  readonly imagoClosed: boolean;
  readonly paneSheetOpen: boolean;
  readonly phoneDrawerOpen: boolean;
  readonly phoneAsking: boolean;
  readonly sizes: PaneSizes;
};

const notFoundColumns: Columns = {
  pane: false, page: true, imago: 'docked', paneSheet: false, showSidebarIn: null,
  askPill: false, collapseImago: true, closeImago: false, closePage: false,
};

const zero = '0px';
const full = '100%';
const rest = (width: string) => `calc(100% - ${width})`;
const slot = (placement: Placement, left: string, right: string, covered = false): SlotLayout => ({
  placement, left, right, interactive: placement !== 'hidden' && !covered,
});

const focusOnExit: Readonly<Record<FocusSlot, readonly FocusSlot[]>> = {
  rail: ['chat', 'object', 'list'],
  list: ['object', 'chat', 'empty', 'rail'],
  object: ['chat', 'list', 'empty', 'rail'],
  chat: ['object', 'empty', 'list', 'rail'],
  empty: ['chat', 'object', 'list', 'rail'],
};

export function layoutFor(
  stage: Stage,
  choices: WorkspaceChoices,
  viewport: { readonly tier: ViewportTier; readonly rowWidth: number | null },
  missing = false,
) {
  const { tier, rowWidth } = viewport;
  const phone = tier === 'phone';
  const hideable = isHideableSection(stage.section);
  const collapsedSections = phone ? []
    : tier !== 'narrow' || !hideable ? choices.collapsedSections
      : choices.paneSheetOpen ? [] : [stage.section];
  const list: PaneLayout = missing
    ? { list: 'closed', listHidden: false, object: true }
    : paneLayout(stage, { collapsedSections });
  const columns = missing
    ? {
        ...notFoundColumns,
        imago: tier === 'desktop' && !choices.imagoCollapsed ? 'docked' : 'collapsed',
        askPill: tier === 'desktop' && choices.imagoCollapsed,
        collapseImago: tier === 'desktop' && !choices.imagoCollapsed,
      } satisfies Columns
    : columnsFor(stage, {
        paneCollapsed: hideable && collapsedSections.includes(stage.section),
        imagoCollapsed: choices.imagoCollapsed,
        imagoClosed: choices.imagoClosed,
      }, tier);

  const docked = dockedColumns(choices.sizes, rowWidth, {
    left: !phone && columns.pane && !columns.paneSheet
      ? tier === 'overlay' ? TOKEN_WIDTHS.paneOverlay : list.list === 'list' ? TOKEN_WIDTHS.listPane : TOKEN_WIDTHS.treePane
      : null,
    imago: !phone && columns.imago === 'docked' ? TOKEN_WIDTHS.chatPane : null,
  });
  const left = docked.left === null ? zero : `var(--workspace-drag-left, ${docked.left.width}px)`;
  const right = docked.imago === null ? zero : `var(--workspace-drag-imago, ${docked.imago.width}px)`;
  const rail = !phone;
  const drawer = phone && choices.phoneDrawerOpen;
  const sidebarSheet = !phone && columns.paneSheet;
  const chatOverlay = !phone && columns.imago === 'overlay';
  const phoneAsking = phone && !missing && stage.object?.kind === 'page' && choices.phoneAsking;
  const phoneScreen = !phone ? null
    : phoneAsking || (!missing && !list.object && stage.section === 'chat') ? 'chat'
      : list.object || list.list === 'closed' ? 'object' : 'list';

  const listWidth = sidebarSheet ? 'var(--spacing-pane-overlay)' : left;
  const chatWidth = chatOverlay ? 'var(--spacing-chat-overlay)' : right;
  const chatGround = columns.imago === 'ground';
  const slots: Readonly<Record<WorkspaceSlot, SlotLayout>> = phone ? {
    list: phoneScreen === 'list' ? slot('screen', zero, zero, drawer) : slot('hidden', zero, full),
    object: phoneScreen === 'object' || phoneAsking
      ? slot('screen', zero, zero, drawer || phoneAsking)
      : slot('hidden', full, zero),
    chat: phoneScreen === 'chat' ? slot(phoneAsking ? 'overlay' : 'screen', zero, zero, drawer) : slot('hidden', full, zero),
    empty: slot('hidden', zero, full),
  } : {
    list: slot(sidebarSheet ? 'overlay' : columns.pane ? 'inline' : 'hidden', zero, rest(listWidth)),
    object: slot(columns.page ? 'inline' : 'hidden', left, columns.page ? right : rest(left)),
    chat: slot(chatOverlay ? 'overlay' : chatGround || docked.imago !== null ? 'inline' : 'hidden',
      chatGround ? left : rest(chatWidth), zero),
    empty: slot(columns.imago === 'none' ? 'inline' : 'hidden', left, columns.imago === 'none' ? zero : rest(left)),
  };
  return { list, columns, docked, rail, railWidth: rail ? 'var(--spacing-rail-width)' : zero, drawer, phoneScreen, phoneAsking, sidebarSheet, chatOverlay, slots, focusOnExit };
}
