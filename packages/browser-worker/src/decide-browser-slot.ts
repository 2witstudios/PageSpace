/**
 * Which of an agent's browser Sprites a session goes to — pure.
 *
 * An agent keeps up to N Sprites (slots) with its browser installed; each
 * hosts at most one worker, pinned to one session. Given what each slot was
 * observed to be doing, in slot order:
 *  - the slot already serving this session is reused (idempotent provision);
 *  - otherwise the first slot with no live worker is claimed — an existing
 *    Sprite before an absent one, so an installed browser is preferred to a
 *    fresh install;
 *  - a worker nobody has instructed for `reclaimAfterIdleMs` is treated as
 *    free: its session's web process has given up on it (or the platform
 *    restarted it after it expired itself), and keeping it would hold the
 *    slot forever;
 *  - every slot busy with a recent session ⇒ `busy`, never a takeover.
 */
export type BrowserSlotObservation =
  | { readonly kind: 'absent' }
  | { readonly kind: 'idle' }
  | { readonly kind: 'serving'; readonly sessionId: string; readonly idleMs: number };

export type BrowserSlotDecision =
  | { readonly action: 'reuse'; readonly slot: number }
  | { readonly action: 'claim'; readonly slot: number; readonly create: boolean }
  | { readonly action: 'busy' };

export type DecideBrowserSlotOptions = {
  readonly sessionId: string;
  readonly slots: readonly BrowserSlotObservation[];
  readonly reclaimAfterIdleMs: number;
};

export const decideBrowserSlot = ({ sessionId, slots, reclaimAfterIdleMs }: DecideBrowserSlotOptions): BrowserSlotDecision => {
  const mine = slots.findIndex((slot) => slot.kind === 'serving' && slot.sessionId === sessionId);
  if (mine !== -1) return { action: 'reuse', slot: mine };
  const free = slots.findIndex((slot) => slot.kind === 'idle' || (slot.kind === 'serving' && slot.idleMs >= reclaimAfterIdleMs));
  if (free !== -1) return { action: 'claim', slot: free, create: false };
  const absent = slots.findIndex((slot) => slot.kind === 'absent');
  if (absent !== -1) return { action: 'claim', slot: absent, create: true };
  return { action: 'busy' };
};
