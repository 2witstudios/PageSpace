/**
 * Onboarding Handoff Store
 *
 * Carries the user's first request from the onboarding modal to the global
 * assistant, which is what turns the last screen from a form into the product's
 * actual loop.
 *
 * Why a store rather than a prop: GlobalAssistantView is mounted deep inside
 * CenterPanel and takes no props today. Threading one through would couple the
 * onboarding flow to the chat component tree; a store lets onboarding hand off
 * without importing any chat internals, and lets the assistant pick the request
 * up whenever it becomes ready rather than whenever onboarding happens to
 * render.
 *
 * Backed by sessionStorage, because the consumer is not always mounted when the
 * request is queued: a user invited straight to a page lands on a route where
 * CenterPanel deliberately does not mount the global assistant, and a refresh
 * there would otherwise drop an in-memory request while onboarding had already
 * been marked complete — losing it with no way to retry.
 *
 * `claim()` is deliberately take-once: it returns the pending request and
 * clears it in the same call, so a remount, a re-render, or a second consumer
 * can never re-send it. Sending a user's first request twice would be
 * duplicated work they pay for.
 *
 * It carries who asked, and only they can claim it: the assistant sends it without a
 * click, as whoever is signed in by then.
 */

import { create } from 'zustand';
import { currentPersonId, mayKeepFor } from '@/lib/auth/current-person';
import { onPersonChange } from '@/lib/auth/session-end';

const STORAGE_KEY = 'pagespace:onboarding:pendingRequest';

export interface PendingRequest {
  readonly text: string;
  readonly userId: string;
}

/**
 * sessionStorage throws in some privacy modes; never let that break onboarding. A request stored before requests named
 * who asked is plain text: nothing tells whose it is, so it counts as none.
 */
function readStored(): PendingRequest | null {
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? 'null');
    if (typeof stored !== 'object' || stored === null || !('text' in stored) || !('userId' in stored)) return null;
    const { text, userId } = stored;
    return typeof text === 'string' && typeof userId === 'string' ? { text, userId } : null;
  } catch {
    return null;
  }
}

function writeStored(value: PendingRequest | null): void {
  try {
    if (value === null) window.sessionStorage.removeItem(STORAGE_KEY);
    else window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Ignored — the in-memory value still works for this page view.
  }
}

interface OnboardingHandoffState {
  pendingRequest: PendingRequest | null;
  /** Queue the signed-in person's first request for the assistant to pick up. */
  setPendingRequest: (request: string) => void;
  /** Take the pending request, clearing it. Null if there is none, or if someone else asked; without a person it waits. */
  claim: () => PendingRequest | null;
  /** Put a claimed request back after a failed send, so it is not lost. Not once this page shows someone else. */
  restore: (request: PendingRequest) => void;
  /** Drop any pending request without sending it. */
  clear: () => void;
  /** Re-read sessionStorage into the store (after a reload). */
  hydrate: () => void;
}

export const useOnboardingHandoffStore = create<OnboardingHandoffState>((set, get) => {
  const keep = (pendingRequest: PendingRequest | null) => {
    writeStored(pendingRequest);
    set({ pendingRequest });
  };
  return {
    pendingRequest: null,

    setPendingRequest: (request) => {
      const text = request.trim();
      const userId = currentPersonId();
      if (text && userId) keep({ text, userId });
    },

    claim: () => {
      const person = currentPersonId();
      const pending = get().pendingRequest ?? readStored();
      if (person === null || pending === null) return null;
      keep(null);
      return pending.userId === person ? pending : null;
    },

    restore: (request) => {
      if (mayKeepFor(request.userId)) keep(request);
    },

    clear: () => keep(null),

    hydrate: () => {
      const stored = readStored();
      if (stored !== null && get().pendingRequest === null) set({ pendingRequest: stored });
    },
  };
});

onPersonChange(() => useOnboardingHandoffStore.getState().clear());
