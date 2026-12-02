import { useEffect } from 'react';
import { useStickToBottomContext } from 'use-stick-to-bottom';

type ReadingAnchor = {
  readonly message: Element | undefined;
  readonly progress: number;
  readonly scrollTop: number;
};

const measure = (scroller: HTMLElement): ReadingAnchor => {
  const edge = scroller.getBoundingClientRect().top;
  const message = Array.from(scroller.querySelectorAll('[data-message-id]'))
    .find(node => node.getBoundingClientRect().bottom > edge);
  const bounds = message?.getBoundingClientRect();
  // A message can wrap to a different height when docked. Keep the reader at the same place
  // within that message, including a gap before it, rather than restoring a stale pixel offset.
  const progress = bounds?.height ? (edge - bounds.top) / bounds.height : 0;
  return { message, progress, scrollTop: scroller.scrollTop };
};

export function WorkspaceReadingPosition() {
  const { scrollRef, state, stopScroll } = useStickToBottomContext();
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return;
    const oldAnchor = scroller.style.overflowAnchor;
    scroller.style.overflowAnchor = 'none';
    let anchor: ReadingAnchor | null = null;
    let width = scroller.clientWidth;
    let height = scroller.clientHeight;
    let adjusted: number | null = null;
    const resized = () => scroller.clientWidth !== width || scroller.clientHeight !== height;
    const capture = () => {
      if (resized() || adjusted === scroller.scrollTop) return;
      adjusted = null;
      const distance = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
      anchor = distance <= 4 ? null : measure(scroller);
    };
    const observer = new ResizeObserver(() => {
      if (!resized()) return;
      width = scroller.clientWidth;
      height = scroller.clientHeight;
      if (!anchor || width === 0 || height === 0) return;
      if (state.isAtBottom) stopScroll();
      const { message, progress, scrollTop } = anchor;
      if (message && scroller.contains(message)) {
        const bounds = message.getBoundingClientRect();
        scroller.scrollTop += bounds.top - scroller.getBoundingClientRect().top + bounds.height * progress;
      } else {
        scroller.scrollTop = scrollTop;
      }
      adjusted = scroller.scrollTop;
    });
    observer.observe(scroller);
    scroller.addEventListener('scroll', capture, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener('scroll', capture);
      scroller.style.overflowAnchor = oldAnchor;
    };
  }, [scrollRef, state, stopScroll]);
  return null;
}
