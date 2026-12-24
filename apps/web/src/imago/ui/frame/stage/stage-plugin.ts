import type { UiSlice, UiState } from '../../store/state';
import type { HideableSection } from './stage';

const withImago = (state: UiState, patch: { imagoCollapsed?: boolean; imagoClosed?: boolean }): UiState => {
  const { imagoCollapsed, imagoClosed } = { ...state.resources, ...patch };
  return imagoCollapsed === state.resources.imagoCollapsed && imagoClosed === state.resources.imagoClosed
    ? state
    : { ...state, resources: { ...state.resources, imagoCollapsed, imagoClosed } };
};

/** `imagoFolded` never outlives a choice: whatever the viewer does to Imago settles it. */
const withImagoFolded = (state: UiState, imagoFolded: boolean): UiState =>
  state.resources.imagoFolded === imagoFolded ? state : { ...state, resources: { ...state.resources, imagoFolded } };

const withCollapsed = (state: UiState, collapsedSections: readonly HideableSection[]): UiState => ({
  ...state,
  resources: { ...state.resources, collapsedSections },
});

const withPhoneDrawer = (state: UiState, phoneDrawerOpen: boolean): UiState =>
  state.resources.phoneDrawerOpen === phoneDrawerOpen ? state : { ...state, resources: { ...state.resources, phoneDrawerOpen } };

/**
 * The stage itself lives in the URL; the store holds only which sections'
 * panes the viewer hid and where they put Imago (IMC-1.3). Both transactions return the same snapshot when
 * nothing changes, so a repeated click re-renders nothing.
 */
export const stagePlugin = {
  resources: (): {
    /** Sections whose list the viewer hid; the stage itself lives in the URL. */
    readonly collapsedSections: readonly HideableSection[];
    /** Imago docked beside a page is folded to the Ask pill (IMC-1.3). */
    readonly imagoCollapsed: boolean;
    /**
     * The shell folded Imago's sheet to uncover what was opened. Only where Imago floats: docked, it
     * covers nothing, so the viewer's own choice (`imagoCollapsed`) is all that counts there.
     */
    readonly imagoFolded: boolean;
    /** Imago was closed while it filled the middle: the empty middle shows. */
    readonly imagoClosed: boolean;
    /** Under 600px the sections live in a left drawer, shut until a head's Open sidebar opens it. */
    readonly phoneDrawerOpen: boolean;
  } => ({ collapsedSections: [], imagoCollapsed: false, imagoFolded: false, imagoClosed: false, phoneDrawerOpen: false }),
  transactions: {
    collapseSection: (state: UiState, section: HideableSection): UiState =>
      state.resources.collapsedSections.includes(section)
        ? state
        : withCollapsed(state, [...state.resources.collapsedSections, section]),
    expandSection: (state: UiState, section: HideableSection): UiState =>
      state.resources.collapsedSections.includes(section)
        ? withCollapsed(
            state,
            state.resources.collapsedSections.filter((entry) => entry !== section),
          )
        : state,
    /** The phone drawer opens from a head's Open sidebar button. */
    openPhoneDrawer: (state: UiState): UiState => withPhoneDrawer(state, true),
    /** It closes on its scrim, Escape, a pick that lands on the same address, and any navigation. */
    closePhoneDrawer: (state: UiState): UiState => withPhoneDrawer(state, false),
    collapseImago: (state: UiState): UiState => withImago(state, { imagoCollapsed: true }),
    expandImago: (state: UiState): UiState => withImagoFolded(withImago(state, { imagoCollapsed: false }), false),
    /** Uncovers the page without recording a choice; `unfoldImago` forgets it once Imago can dock. */
    foldImago: (state: UiState): UiState => withImagoFolded(state, true),
    unfoldImago: (state: UiState): UiState => withImagoFolded(state, false),
    closeImago: (state: UiState): UiState => withImago(state, { imagoClosed: true }),
    openImagoGround: (state: UiState): UiState => withImago(state, { imagoClosed: false }),
    /** Ask Imago: open it, docked or on the ground, whatever hid it. */
    openImago: (state: UiState): UiState => withImagoFolded(withImago(state, { imagoCollapsed: false, imagoClosed: false }), false),
  },
} satisfies UiSlice;
