import type { UiSlice, UiState } from '../../store/state';

export type TourRequest = {
  /** The agent to show, in its drive; without one, the first agent of the open drive. */
  readonly agent?: { readonly id: string; readonly driveId: string };
};

export type TourRun = TourRequest & {
  /** Tells one run from the next, so starting again begins at the first stop. */
  readonly run: number;
};

/** The tour is client state only: a refresh ends it, and it can always be started again. */
export const tourPlugin = {
  resources: (): {
    /** The tour under way; null when there is none. */
    readonly tour: TourRun | null;
    /** How many tours were started since the page loaded. */
    readonly tourRuns: number;
    /** A tour was followed to its last stop. */
    readonly toured: boolean;
    /** The person began to write before the server said whether this is their first run: their screen stays as it is until they load again. */
    readonly helloPassed: boolean;
  } => ({ tour: null, tourRuns: 0, toured: false, helloPassed: false }),
  transactions: {
    /** `empty`: what they are writing in is an empty chat, which stays one: it must not become an earlier conversation. */
    passHello: (state: UiState, empty: boolean): UiState =>
      state.resources.helloPassed
        ? state
        : { ...state, resources: { ...state.resources, helloPassed: true, chatNew: empty || state.resources.chatNew } },
    /** Someone else signed in: the first run and the tour are theirs. The count of runs goes on, so their first tour is not taken for the last one. */
    resetTour: (state: UiState): UiState =>
      ({ ...state, resources: { ...state.resources, ...tourPlugin.resources(), tourRuns: state.resources.tourRuns } }),
    startTour: (state: UiState, request: TourRequest): UiState => {
      const run = state.resources.tourRuns + 1;
      return { ...state, resources: { ...state.resources, tour: { ...request, run }, tourRuns: run } };
    },
    /** `finished`: the last stop was reached, rather than skipped. */
    endTour: (state: UiState, finished: boolean): UiState =>
      state.resources.tour === null
        ? state
        : { ...state, resources: { ...state.resources, tour: null, toured: state.resources.toured || finished } },
  },
} satisfies UiSlice;
