/**
 * Which of an agent's browser Sprites a session goes to, and which a reaper
 * may clear — pure.
 *
 * An agent keeps up to N Sprites (slots) with its browser installed; each
 * hosts at most one worker. Ownership of a slot is its LEASE, a file in the
 * Sprite changed only by compare-and-set (`sprites-substrate-adapter.ts`):
 * whoever holds the lease may evict, install, start and stop; nobody else
 * touches the slot. A lease is `own` while its session uses the slot and
 * `drain` while it is being emptied.
 *
 * Given what each slot was observed to be, in slot order:
 *  - the slot whose worker already serves this session is reused;
 *  - otherwise the first claimable slot is claimed — a free kept Sprite
 *    before an absent one, so an installed browser beats a fresh install;
 *  - a slot held by another session is claimable only once that session is
 *    over: its worker ended itself, or has gone `reclaimAfterIdleMs` without
 *    an instruction, or — answering nothing at all (installing, hung, or a
 *    slow wake) — has held the lease that long. A health check that merely
 *    failed never hands a live browser to someone else;
 *  - every slot held by a live session ⇒ `busy`, never a takeover.
 */
export type BrowserSlotLease = {
  readonly state: 'own' | 'drain';
  readonly sessionId: string;
  /** How long ago the lease was taken. */
  readonly heldMs: number;
};

export type BrowserSlotObservation =
  | { readonly kind: 'absent' }
  | { readonly kind: 'free' }
  | {
      readonly kind: 'held';
      readonly lease: BrowserSlotLease;
      /** The worker's own report, or `null` when it did not answer for the lease's session. */
      readonly worker: { readonly idleMs: number } | null;
      /** The worker ended itself for idleness (its marker is present). */
      readonly ended: boolean;
    };

export type BrowserSlotDecision =
  | { readonly action: 'reuse'; readonly slot: number }
  | { readonly action: 'claim'; readonly slot: number; readonly create: boolean }
  | { readonly action: 'busy' };

export type DecideBrowserSlotOptions = {
  readonly sessionId: string;
  readonly slots: readonly BrowserSlotObservation[];
  readonly reclaimAfterIdleMs: number;
};

/** Is the session holding this slot over, so another may take the slot (or a reaper empty it)? */
export const isSlotAbandoned = (slot: BrowserSlotObservation, reclaimAfterIdleMs: number): boolean => {
  if (slot.kind !== 'held') return false;
  if (slot.ended) return true;
  if (slot.worker !== null && slot.lease.state === 'own') return slot.worker.idleMs >= reclaimAfterIdleMs;
  return slot.lease.heldMs >= reclaimAfterIdleMs;
};

export const decideBrowserSlot = ({ sessionId, slots, reclaimAfterIdleMs }: DecideBrowserSlotOptions): BrowserSlotDecision => {
  const mine = (slot: BrowserSlotObservation) => slot.kind === 'held' && slot.lease.state === 'own' && slot.lease.sessionId === sessionId;
  const serving = slots.findIndex((slot) => mine(slot) && slot.kind === 'held' && slot.worker !== null && !slot.ended);
  if (serving !== -1) return { action: 'reuse', slot: serving };
  // Our own lease without a live worker (it crashed, or our claim died mid-way): take it over and restart.
  const ours = slots.findIndex(mine);
  if (ours !== -1) return { action: 'claim', slot: ours, create: false };
  const free = slots.findIndex((slot) => slot.kind === 'free' || isSlotAbandoned(slot, reclaimAfterIdleMs));
  if (free !== -1) return { action: 'claim', slot: free, create: false };
  const absent = slots.findIndex((slot) => slot.kind === 'absent');
  if (absent !== -1) return { action: 'claim', slot: absent, create: true };
  return { action: 'busy' };
};
