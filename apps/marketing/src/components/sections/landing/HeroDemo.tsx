"use client";

import { useEffect, useLayoutEffect, type ReactNode } from "react";
import { useAnimate } from "motion/react";
import { shouldRewindHeroDemo } from "./hero-demo-rewind";
import { heroDemoTimeline } from "./hero-demo-timeline";
import { wakeOrbs } from "./wake-orbs";

/**
 * Plays the Imago run the hero window already depicts.
 *
 * The window ships *finished*: this takes the server-rendered markup as
 * `children` (the same wrapping trick ScaledAppWindow uses, so none of that
 * markup moves into the client bundle) and only ever rewinds it on the client.
 * So the SSR HTML, the OG capture in scripts/capture-og.spec.ts, reduced-motion
 * users, and anyone whose JS fails all get the finished frame — the animation is
 * a thing that happens *to* the rest state, never a thing it is assembled from.
 *
 * The rewind runs in a layout effect, before the browser paints, which is what
 * stops the finished window flashing ahead of the sequence.
 *
 * What moves, and when, is hero-demo-timeline.ts; the markup says which element
 * is which with `data-demo-part`.
 *
 * The window's *arrival* is not ours: landing.css's `lp-land` brings
 * .appwin-outer in as the last beat of the page's cinematic open, finishing at
 * ~2050ms. This picks up from there, so the run reads as the product doing
 * something once it has landed rather than as a second, competing entrance.
 */

// Keep in step with landing.css: .appwin-outer's lp-land is 900ms delay + 1150ms.
const WINDOW_LANDED = 2000;

// Opacity and transform only: the chat and the document are fixed-height
// overflow-hidden boxes, so anything that reflows here shows up as CLS.
const EFFECTS = {
  rise: { from: "translateY(6px)", to: "translateY(0px)", ease: [0.2, 0.7, 0.3, 1] },
  pop: { from: "scale(0.4)", to: "scale(1)", ease: [0.34, 1.56, 0.64, 1] },
} as const;

/**
 * Module scope, so it is false for exactly one mount per document: the
 * hydration of the server-rendered window. Every later mount in the same
 * document is a client-side navigation back to `/`, which is a different
 * situation entirely — see the cutoff in the layout effect.
 */
let hasHydratedOnce = false;

export function HeroDemo({ children }: { children: ReactNode }) {
  const [scope, animate] = useAnimate<HTMLDivElement>();

  useLayoutEffect(() => {
    const root = scope.current;
    if (!root) return;
    // The signal capture-og.spec.ts waits on. It means "the hero is showing its
    // final state", so it is raised on every path that leaves the window finished.
    const finish = () => {
      root.dataset.demo = "done";
    };

    // Leave the rest state completely alone for anyone who asked for less
    // motion — same check the carousel autoplay uses.
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }

    // Don't rewind a window the user is already looking at — see
    // shouldRewindHeroDemo for why late hydration makes that a visible flash.
    const isHydration = !hasHydratedOnce;
    hasHydratedOnce = true;
    if (!shouldRewindHeroDemo({ isHydration, elapsedMs: performance.now(), windowLandedMs: WINDOW_LANDED })) {
      finish();
      return;
    }

    const parts = (name: string) => Array.from(root.querySelectorAll<HTMLElement>(`[data-demo-part="${name}"]`));
    const { steps, doneMs } = heroDemoTimeline({
      tools: parts("tool").length,
      docBlocks: parts("doc").length,
      startMs: WINDOW_LANDED,
    });

    const played = steps.flatMap((step) => {
      const el = parts(step.part)[step.index];
      if (!el) return [];
      const { from, to, ease } = EFFECTS[step.effect];
      // Hidden now, before the first paint; motion then gets both ends of every
      // keyframe, so it never infers a start from a transform it did not write.
      el.style.opacity = "0";
      el.style.transform = from;
      const controls = animate(
        el,
        { opacity: [0, 1], transform: [from, to] },
        { delay: step.atMs / 1000, duration: step.durationMs / 1000, ease },
      );
      return [{ el, controls }];
    });
    const done = window.setTimeout(finish, doneMs);

    return () => {
      window.clearTimeout(done);
      for (const { el, controls } of played) {
        controls.stop();
        el.style.opacity = "";
        el.style.transform = "";
      }
    };
  }, [scope, animate]);

  useEffect(() => {
    if (scope.current) return wakeOrbs(scope.current);
  }, [scope]);

  return (
    <div ref={scope} className="hero-demo" data-demo="idle">
      {children}
    </div>
  );
}
