/**
 * Lets the orbs in `root` flow for a few seconds when a pointer comes over it, the
 * way a still orb wakes in the app. The frames are not fetched before that, so the
 * page pays nothing for them, and never for anyone who asked for less motion.
 * imago-window.css plays them.
 */
export function wakeOrbs(root: HTMLElement): () => void {
  const orbs = Array.from(root.querySelectorAll<HTMLElement>(".imw-orb"));
  let stopped = false;

  const wake = async () => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const strip = orbs[0] && getComputedStyle(orbs[0]).getPropertyValue("--imw-orb-frames").match(/url\(["']?([^"')]+)/)?.[1];
    if (!strip) return;
    const frames = new Image();
    frames.src = strip;
    try {
      await frames.decode();
    } catch {
      return; // The still stays.
    }
    if (!stopped) for (const orb of orbs) orb.dataset.awake = "";
  };
  const rest = (event: AnimationEvent) => {
    if (event.animationName === "imw-orb-flow" && event.target instanceof HTMLElement) delete event.target.dataset.awake;
  };

  // display: contents has no box to enter, but its children's events still pass through it.
  const enter = (event: PointerEvent) => {
    if (!(event.relatedTarget instanceof Node && root.contains(event.relatedTarget))) void wake();
  };
  root.addEventListener("pointerover", enter);
  root.addEventListener("animationend", rest);
  return () => {
    stopped = true;
    root.removeEventListener("pointerover", enter);
    root.removeEventListener("animationend", rest);
  };
}
