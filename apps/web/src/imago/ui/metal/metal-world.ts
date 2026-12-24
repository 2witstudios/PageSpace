// The world Imago's orb reflects at its edge (docs/imago/liquid-metal-engine.md §D2). A page
// cannot read its own pixels, so the engine paints a stand-in of the viewport at quarter scale
// from layout and colour: the shell's regions (its `data-slot`s, or anything marked
// `data-metal-env`) as filled rounded rects, and the text in its columns as one bar per line
// box. At orb scale the reflection is compressed and blurred, so structure, tone and the accent
// survive; glyphs would only shimmer.

export const WORLD_SCALE = 0.25;

/** Surfaces: the shell's slots and the parts inside them that mark themselves. */
export const ENV_SELECTOR = '[data-slot], [data-metal-env]';
/** Text: the columns' content, painted as line bars. */
export const INK_SELECTOR = '[data-slot="list"], [data-slot="object"], [data-slot="chat"], [data-slot="empty"], [data-metal-ink]';

const hasAlpha = (css: string): boolean => css !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(css);

/** Repaints `world` from the document; returns false when it has no 2D context. */
export const paintWorld = (world: HTMLCanvasElement, doc: Document): boolean => {
  const view = doc.defaultView;
  const ctx = world.getContext('2d');
  if (view === null || ctx === null) return false;
  const width = Math.max(8, Math.ceil(view.innerWidth * WORLD_SCALE));
  const height = Math.max(8, Math.ceil(view.innerHeight * WORLD_SCALE));
  if (world.width !== width || world.height !== height) {
    world.width = width;
    world.height = height;
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = view.getComputedStyle(doc.body).backgroundColor;
  ctx.fillRect(0, 0, width, height);
  ctx.setTransform(WORLD_SCALE, 0, 0, WORLD_SCALE, 0, 0);
  // Only what is in the viewport reaches the world: the phone tier parks the panes it isn't
  // showing beside the viewport, and a long thread runs far below it.
  const visible = (rect: DOMRect) =>
    rect.width > 0 && rect.height > 0 && rect.bottom >= 0 && rect.top <= view.innerHeight && rect.right >= 0 && rect.left <= view.innerWidth;

  for (const el of doc.querySelectorAll<HTMLElement>(ENV_SELECTOR)) {
    const rect = el.getBoundingClientRect();
    if (!visible(rect)) continue;
    const style = view.getComputedStyle(el);
    if (!hasAlpha(style.backgroundColor)) continue;
    ctx.fillStyle = style.backgroundColor;
    ctx.beginPath();
    ctx.roundRect(rect.left, rect.top, rect.width, rect.height, parseFloat(style.borderTopLeftRadius) || 0);
    ctx.fill();
  }

  // An element wholly outside the viewport takes its text with it. One with no box (display:
  // contents) may still hold visible text, so it is walked.
  const offscreen = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    return (rect.width > 0 || rect.height > 0) && !visible(rect);
  };
  const skipped = (el: Element): boolean => el.matches('canvas,textarea,[data-metal-skip]') || offscreen(el);
  const colours = new Map<Element, string>();
  const colourOf = (host: Element): string => {
    const known = colours.get(host);
    if (known !== undefined) return known;
    const colour = view.getComputedStyle(host).color;
    colours.set(host, colour);
    return colour;
  };

  const range = doc.createRange();
  ctx.globalAlpha = 0.55;
  for (const root of doc.querySelectorAll<HTMLElement>(INK_SELECTOR)) {
    if (root.closest('canvas,textarea,[data-metal-skip]') !== null || offscreen(root)) continue;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : skipped(node as Element) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP,
    });
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      if (host === null || !node.nodeValue?.trim()) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (!visible(rect)) continue;
        ctx.fillStyle = colourOf(host);
        const bar = rect.height * 0.5;
        ctx.fillRect(rect.left, rect.top + (rect.height - bar) / 2, rect.width, bar);
      }
    }
  }
  ctx.globalAlpha = 1;
  return true;
};
