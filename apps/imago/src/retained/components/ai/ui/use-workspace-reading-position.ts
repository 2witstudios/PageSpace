import { useEffect } from 'react';
import { useStickToBottomContext } from 'use-stick-to-bottom';

type TextAnchor = {
  readonly node: Text;
  readonly offset: number;
  readonly messageOffset: number;
};

type ReadingAnchor = {
  readonly messageId: string | null;
  readonly text: TextAnchor | null;
  readonly top: number;
  readonly scrollTop: number;
};

function* textNodes(element: Element): Generator<Text> {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) yield node as Text;
}

const characterRect = (range: Range, text: Text, offset: number): DOMRect => {
  range.setStart(text, offset);
  range.setEnd(text, Math.min(offset + 1, text.length));
  return range.getBoundingClientRect();
};

/** Locate the first rendered character on or below the top reading line. */
function textAt(message: Element, edge: number, range: Range): TextAnchor | null {
  let messageOffset = 0;
  for (const node of textNodes(message)) {
    if (node.data.trim() !== '') {
      range.selectNodeContents(node);
      const bounds = range.getBoundingClientRect();
      if (bounds.height > 0 && bounds.bottom > edge) {
        let first = 0;
        let last = node.length - 1;
        while (first < last) {
          const middle = (first + last) >>> 1;
          if (characterRect(range, node, middle).bottom > edge) last = middle;
          else first = middle + 1;
        }
        return { node, offset: first, messageOffset: messageOffset + first };
      }
    }
    messageOffset += node.length;
  }
  return null;
}

function resolveText(message: Element, anchor: TextAnchor): { node: Text; offset: number } | null {
  if (message.contains(anchor.node) && anchor.offset < anchor.node.length) return anchor;
  let offset = anchor.messageOffset;
  for (const node of textNodes(message)) {
    if (offset < node.length) return { node, offset };
    offset -= node.length;
  }
  return null;
}

function measure(scroller: HTMLElement, range: Range): ReadingAnchor {
  const edge = scroller.getBoundingClientRect().top;
  const message = Array.from(scroller.querySelectorAll('[data-message-id]'))
    .find(node => node.getBoundingClientRect().bottom > edge);
  const text = message ? textAt(message, edge, range) : null;
  const top = text ? characterRect(range, text.node, text.offset).top : message?.getBoundingClientRect().top ?? edge;
  return { messageId: message?.getAttribute('data-message-id') ?? null, text, top: top - edge, scrollTop: scroller.scrollTop };
}

export function WorkspaceReadingPosition() {
  const { scrollRef, state, stopScroll } = useStickToBottomContext();
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return;
    const range = document.createRange();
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
      anchor = distance <= 4 ? null : measure(scroller, range);
    };
    const observer = new ResizeObserver(() => {
      if (!resized()) return;
      width = scroller.clientWidth;
      height = scroller.clientHeight;
      if (!anchor || width === 0 || height === 0) return;
      if (state.isAtBottom) stopScroll();
      const message = anchor.messageId === null ? null
        : scroller.querySelector(`[data-message-id="${CSS.escape(anchor.messageId)}"]`);
      if (message) {
        const text = anchor.text && resolveText(message, anchor.text);
        const bounds = text ? characterRect(range, text.node, text.offset) : message.getBoundingClientRect();
        scroller.scrollTop += bounds.top - scroller.getBoundingClientRect().top - anchor.top;
      } else {
        scroller.scrollTop = anchor.scrollTop;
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
