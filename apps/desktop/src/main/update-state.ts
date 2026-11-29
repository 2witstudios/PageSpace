/**
 * What the auto-updater should tell the user, kept apart from Electron so it
 * can be tested.
 *
 * electron-updater is chatty: every re-check of an update that is still
 * newer than the running app emits `update-available` again, and once a
 * download has finished it re-validates the cached file and emits
 * `update-downloaded` again. Left unfiltered, the user would get a fresh pair
 * of dialogs every four hours.
 *
 * Its `error` event is no use for telling failures apart: it fires for failed
 * checks (offline, GitHub unreachable — nothing to act on) and failed
 * downloads (a bad or mismatched release asset — the user must be told, or
 * they wait for a restart prompt that never comes), and checks and downloads
 * overlap. So failures are attributed by promise instead: a check's own
 * promise rejecting is a failed check, and its `downloadPromise` rejecting is
 * a failed download of that check's version.
 */

export interface UpdateState {
  /** The version being downloaded, if any. */
  readonly downloading: string | null;
  /** The last version the user was told is available. */
  readonly announced: string | null;
  /** The version that finished downloading and was offered as a restart. */
  readonly ready: string | null;
}

export type UpdateEvent =
  | { readonly type: 'available'; readonly version: string }
  | { readonly type: 'downloaded'; readonly version: string }
  | { readonly type: 'download-failed'; readonly version: string };

/** The dialog to show for a transition, or null to stay quiet. */
export type UpdatePrompt = 'available' | 'ready' | 'failed' | null;

export interface UpdateTransition {
  readonly state: UpdateState;
  readonly prompt: UpdatePrompt;
}

export const initialUpdateState: UpdateState = {
  downloading: null,
  announced: null,
  ready: null,
};

export function nextUpdateState(state: UpdateState, event: UpdateEvent): UpdateTransition {
  switch (event.type) {
    case 'available': {
      // Announce once per version, and never for one that is already ready.
      const isNew = event.version !== state.announced && event.version !== state.ready;
      return {
        state: {
          ...state,
          downloading: event.version,
          announced: isNew ? event.version : state.announced,
        },
        prompt: isNew ? 'available' : null,
      };
    }

    case 'downloaded': {
      const isNew = event.version !== state.ready;
      return {
        state: { ...state, downloading: null, ready: event.version },
        prompt: isNew ? 'ready' : null,
      };
    }

    case 'download-failed': {
      // A re-check during a download shares electron-updater's one download
      // promise, so a single failure can be reported more than once. Only the
      // first, for the download actually in flight, counts.
      if (state.downloading !== event.version) return { state, prompt: null };
      // A failed re-download also means the cached installer behind an
      // earlier "ready" is gone.
      return {
        state: {
          ...state,
          downloading: null,
          ready: state.ready === event.version ? null : state.ready,
        },
        prompt: 'failed',
      };
    }
  }
}

/** The part of electron-updater's check result a manual check acts on. */
export interface CheckResult {
  readonly isUpdateAvailable: boolean;
  readonly version: string;
}

/**
 * What a user-initiated "Check for Updates..." should say. The check's own
 * events stay quiet for a version the user already knows about, so the manual
 * path must answer for it — otherwise the menu item would appear to do
 * nothing.
 *
 * `before` is the state when the check started, `now` the state when it
 * resolved; the event handlers may have spoken in between (a first sighting,
 * a download finishing, a download failing), and then there is nothing to
 * add.
 */
export type ManualCheckOutcome =
  | { readonly kind: 'up-to-date' }
  | { readonly kind: 'ready'; readonly version: string }
  | { readonly kind: 'downloading'; readonly version: string }
  | { readonly kind: 'handled'; readonly version: string };

export function manualCheckOutcome(
  before: UpdateState,
  now: UpdateState,
  result: CheckResult | null,
): ManualCheckOutcome {
  if (!result || !result.isUpdateAvailable) return { kind: 'up-to-date' };
  const { version } = result;
  if (version === now.ready) {
    // Ready before the check: the handler stayed quiet, so offer it again.
    // Ready only now: the handler has just offered it.
    return version === before.ready ? { kind: 'ready', version } : { kind: 'handled', version };
  }
  if (version === now.downloading && version === before.announced) {
    return { kind: 'downloading', version };
  }
  return { kind: 'handled', version };
}
