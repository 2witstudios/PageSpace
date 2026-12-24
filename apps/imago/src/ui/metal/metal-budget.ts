// What the orb may spend (docs/imago/liquid-metal-engine.md §6). A live orb in the idle mood
// moves slowly, so after a quiet spell it drops its frame rate, and on a phone or tablet it stops
// altogether until the viewer does something. While Imago thinks or speaks it runs at full rate.
// Pure: the engine owns the clock and the events.

import type { MetalMood } from './metal-mood';

export type MetalBudget = {
  /** Frames a second while the viewer is active or Imago is thinking or speaking. */
  readonly activeFps: number;
  /** Frames a second after `idleAfter` ms with no input in a quiet mood. */
  readonly idleFps: number;
  readonly idleAfter: number;
  /** Live orbs stop after this many ms with no input in a quiet mood, until the next input. */
  readonly stopAfter: number;
  /** The world repaints at most this often while a live orb is drawing, in ms. */
  readonly worldInterval: number;
};

/** A fine pointer: the orb looks as it always has while anyone is using the page. */
export const DESKTOP_BUDGET: MetalBudget = { activeFps: 60, idleFps: 20, idleAfter: 3000, stopAfter: 60_000, worldInterval: 250 };

/** A coarse pointer (phones and tablets): on battery, and no hover to keep an orb alive. */
export const TOUCH_BUDGET: MetalBudget = { activeFps: 30, idleFps: 15, idleAfter: 2000, stopAfter: 6000, worldInterval: 1000 };

export const budgetFor = ({ coarse }: { readonly coarse: boolean }): MetalBudget => (coarse ? TOUCH_BUDGET : DESKTOP_BUDGET);

export type Pace = 'active' | 'idle' | 'stopped';

/** Thinking and speaking carry the agent's state, so they never slow down. */
export const isBusy = (mood: MetalMood): boolean => mood === 'thinking' || mood === 'speaking';

export const paceFor = (
  budget: MetalBudget,
  { now, lastInput, mood }: { readonly now: number; readonly lastInput: number; readonly mood: MetalMood },
): Pace => {
  if (isBusy(mood)) return 'active';
  const quiet = now - lastInput;
  return quiet < budget.idleAfter ? 'active' : quiet < budget.stopAfter ? 'idle' : 'stopped';
};

/** Half a 120Hz frame: rAF timestamps jitter, and a frame a hair early still counts. */
const FRAME_SLACK = 4;

/** Whether a frame is due at `now` at this pace. */
export const frameDue = (budget: MetalBudget, pace: Pace, now: number, lastDrawn: number): boolean => {
  const fps = pace === 'idle' ? budget.idleFps : budget.activeFps;
  return now - lastDrawn >= 1000 / fps - FRAME_SLACK;
};
