/**
 * What the auto-updater should tell the user, kept apart from Electron so it
 * can be tested.
 *
 * electron-updater is chatty: every re-check of an update that is still
 * newer than the running app emits `update-available` again, and once a
 * download has finished it re-validates the cached file and emits
 * `update-downloaded` again. Left unfiltered, the user would get a fresh pair
 * of dialogs every four hours. It also emits `error` for both failed checks
 * (offline, GitHub unreachable — nothing to act on) and failed downloads (a
 * bad or mismatched release asset — the user must be told, or they wait for a
 * restart prompt that never comes).
 */

export interface UpdateState {
  /** A check is in flight; an error now belongs to the check. */
  readonly checking: boolean;
  /** The version being downloaded, if any. */
  readonly downloading: string | null;
  /** The last version the user was told is available. */
  readonly announced: string | null;
  /** The last version that finished downloading and was offered as a restart. */
  readonly ready: string | null;
}

export type UpdateEvent =
  | { readonly type: 'checking' }
  | { readonly type: 'available'; readonly version: string }
  | { readonly type: 'not-available' }
  | { readonly type: 'downloaded'; readonly version: string }
  | { readonly type: 'error' };

/** The dialog to show for a transition, or null to stay quiet. */
export type UpdatePrompt = 'available' | 'ready' | 'failed' | null;

export interface UpdateTransition {
  readonly state: UpdateState;
  readonly prompt: UpdatePrompt;
}

export const initialUpdateState: UpdateState = {
  checking: false,
  downloading: null,
  announced: null,
  ready: null,
};

export function nextUpdateState(state: UpdateState, event: UpdateEvent): UpdateTransition {
  switch (event.type) {
    case 'checking':
      return { state: { ...state, checking: true }, prompt: null };

    case 'not-available':
      return { state: { ...state, checking: false }, prompt: null };

    case 'available': {
      // Announce once per version, and never for one that is already ready.
      const isNew = event.version !== state.announced && event.version !== state.ready;
      return {
        state: {
          ...state,
          checking: false,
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

    case 'error': {
      if (state.checking) {
        // A failed check: background noise. Any download already in flight
        // carries on and reports its own outcome.
        return { state: { ...state, checking: false }, prompt: null };
      }
      // A failed download — unless it was only re-validating a version the
      // user has already been offered.
      const surface = state.downloading !== null && state.downloading !== state.ready;
      return {
        state: { ...state, downloading: null },
        prompt: surface ? 'failed' : null,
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
 * What a user-initiated "Check for Updates..." should say, given the state
 * from just before the check. The check's own `update-available` event stays
 * quiet for a version the user already knows about, so the manual path must
 * answer for it — otherwise the menu item would appear to do nothing.
 */
export type ManualCheckOutcome =
  | { readonly kind: 'up-to-date' }
  | { readonly kind: 'ready'; readonly version: string }
  | { readonly kind: 'downloading'; readonly version: string }
  | { readonly kind: 'announced'; readonly version: string };

export function manualCheckOutcome(
  before: UpdateState,
  result: CheckResult | null,
): ManualCheckOutcome {
  if (!result || !result.isUpdateAvailable) return { kind: 'up-to-date' };
  const { version } = result;
  if (version === before.ready) return { kind: 'ready', version };
  if (version === before.announced) return { kind: 'downloading', version };
  return { kind: 'announced', version };
}
