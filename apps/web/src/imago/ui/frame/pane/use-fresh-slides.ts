import { useLayoutEffect, useRef, type RefObject } from 'react';

/** What slides when the panes move, each on its own CSS transition. */
const SLIDING = '.workspace-motion, .pane-motion, .floating-sheet';

const slidesIn = (frame: HTMLElement): Animation[] =>
  (frame.getAnimations?.({ subtree: true }) ?? []).filter(({ effect }) =>
    effect instanceof KeyframeEffect && effect.target?.matches(SLIDING) === true);

/** The slides waiting for the next frame. The app has one frame, so one set. */
let held: readonly Animation[] = [];

/** Lets the held slides go now: a resize about to stop them has to find them running. */
export const releaseSlides = (): void => {
  for (const slide of held) if (slide.playState === 'paused') slide.play();
  held = [];
};

/**
 * Starts the panes' slides when they can be seen. A tap draws the whole frame in one task, and the
 * browser dates a transition from before that task: on a slow device its time is up by the first
 * paint, and the panes jump. So the slides a new `layout` starts are held at their first frame and
 * let go in the next, all together, which keeps the edges two panes share on each other. One
 * already under way, or held by something else, is left alone.
 */
export function useFreshSlides(frameRef: RefObject<HTMLElement | null>, layout: string): void {
  const known = useRef(new WeakSet<Animation>());
  useLayoutEffect(() => {
    let next = requestAnimationFrame(() => {
      if (frameRef.current === null) return;
      const started = slidesIn(frameRef.current).filter((slide) => !known.current.has(slide));
      for (const slide of started) known.current.add(slide);
      held = started.filter(({ playState }) => playState === 'running');
      for (const slide of held) {
        slide.pause();
        slide.currentTime = 0;
      }
      next = requestAnimationFrame(releaseSlides);
    });
    return () => {
      cancelAnimationFrame(next);
      releaseSlides();
    };
  }, [frameRef, layout]);
}
