import { ACCESSORY_BAR_MAX, EDITABLE, followKeyboardViewport, KEYBOARD_MOVE_MS, readKeyboardViewport } from './keyboard-viewport';

/**
 * What stands at the foot of a screen and rises with the keyboard: the formatting dock while it is
 * up, and every composer. `data-clears-home-indicator` marks a composer whose own padding holds
 * the home indicator's inset.
 */
const FOOT = '[data-phone-toolbar="editing"], [data-clears-home-indicator], [data-keyboard-foot]';
const DOCK = '[data-phone-toolbar="editing"]';
const FRAME = '[data-tier]';

/** Kept clear between the caret and the keyboard: the formatting dock (44px) and a line's breath. */
const REVEAL_MARGIN = 72;
/** A composer's own space over the keyboard: what composerFootClass leaves without a home indicator. */
const COMPOSER_GAP = 12;
/** Within this of its end, a thread is at its end. */
const END_SLACK = 4;

const scrolls = (element: Element): element is HTMLElement =>
  element instanceof HTMLElement && /auto|scroll/.test(getComputedStyle(element).overflowY);

/** The thread a composer writes to: the first scroller beside it. */
const threadBeside = (foot: Element): HTMLElement | null => {
  for (const element of foot.parentElement?.querySelectorAll('*') ?? []) {
    if (!foot.contains(element) && scrolls(element)) return element;
  }
  return null;
};

/** The scroller a field sits in: the nearest with something to scroll, else the outermost, which the room makes scroll. */
const scrollerAround = (field: Element): HTMLElement | null => {
  let outermost: HTMLElement | null = null;
  for (let box = field.parentElement; box !== null && !box.matches(FRAME); box = box.parentElement) {
    if (!scrolls(box)) continue;
    if (box.scrollHeight > box.clientHeight) return box;
    outermost = box;
  }
  return outermost;
};

/** Where the viewer types: the caret in rich text, else the focused field's own box. */
const typingRect = (field: Element): DOMRect => {
  const selection = document.getSelection();
  if (!field.matches('input, textarea, select') && selection !== null && selection.rangeCount > 0) {
    // An empty line has no rects; its element does.
    const caret = selection.getRangeAt(0).getClientRects()[0];
    if (caret !== undefined) return caret;
    const at = selection.focusNode;
    const line = at instanceof Element ? at : at?.parentElement;
    if (line && field.contains(line)) return line.getBoundingClientRect();
  }
  return field.getBoundingClientRect();
};

const isAtEnd = (scroller: HTMLElement): boolean =>
  scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= END_SLACK;

/** How far the app's keyboard covers the layout viewport beyond what visualViewport already gave up; 0 with none. */
const coveredBeyondFrame = (): { readonly visibleBottom: number; readonly covered: number } => {
  const { layoutHeight, viewport, browserViewport } = readKeyboardViewport();
  const bottomOf = (box: typeof viewport) => (box === null ? layoutHeight : box.offsetTop + box.height);
  const visibleBottom = bottomOf(viewport);
  return { visibleBottom, covered: bottomOf(browserViewport) - visibleBottom };
};

type Target = {
  readonly field: Element;
  readonly foot: HTMLElement | null;
  readonly scroller: HTMLElement | null;
};
/** With the scroller's own padding: as written on it, and as it computes. */
type Lifted = Target & { readonly written: string; readonly padding: number };

/** What has to move for `field`, or null when it is not the frame's to move. */
const targetOf = (field: Element | null): Target | null => {
  if (field === null || field.closest(FRAME) === null) return null;
  const body = field.closest('[data-phone-doc-body]');
  const foot = field.closest<HTMLElement>(FOOT) ?? body?.querySelector<HTMLElement>(DOCK) ?? null;
  if (foot !== null && !foot.matches(DOCK)) return { field, foot, scroller: threadBeside(foot) };
  // A field in the dock itself (a link's address) belongs to the document above it.
  const typedIn = foot?.contains(field) ? (body?.querySelector(EDITABLE) ?? field) : field;
  return { field, foot, scroller: scrollerAround(typedIn) };
};

const isThread = ({ foot, scroller }: Target): boolean => foot !== null && scroller !== null && !foot.matches(DOCK);

/** How far `target` has to rise for its foot, or its scroller's end, to stand on `visibleBottom`. */
const roomFor = ({ foot, scroller }: Target, visibleBottom: number): number => {
  if (foot === null) {
    return scroller === null ? 0 : Math.max(0, Math.round(scroller.getBoundingClientRect().bottom - visibleBottom));
  }
  const style = getComputedStyle(foot);
  // Its padding for the home indicator goes under the keyboard, which covers the indicator.
  const inset = parseFloat(style.paddingBottom) || 0;
  const spare = foot.matches(DOCK) ? inset : foot.matches('[data-clears-home-indicator]') ? Math.max(0, inset - COMPOSER_GAP) : 0;
  // Where it stands without the lift, also halfway through a slide.
  const risen = parseFloat(style.translate?.split(' ')[1] ?? '') || 0;
  return Math.max(0, Math.round(foot.getBoundingClientRect().bottom - risen - spare - visibleBottom));
};

/**
 * Keeps what the viewer types in above the iOS app's keyboard without resizing the frame: the
 * composer or the dock is moved up by `translate`, and the scroller behind it gets the same room
 * at its end. Nothing here renders React or runs per frame; a keyboard event costs one measure and
 * a few style writes. Sizing the frame instead laid out and re-rendered the whole shell on every
 * open, and WebKit's page process died under it (#3233).
 *
 * Only the frame's own content: a dialog or a sheet is outside it and follows the root's visible
 * box (useKeyboardFrame). In a browser visualViewport shrinks and the frame with it, so there is
 * never anything left to lift.
 */
export const followKeyboardLift = (): (() => void) => {
  let lifted: Lifted | null = null;
  let frame = 0;
  let settle: ReturnType<typeof setTimeout> | undefined;

  /** Puts back what `next` does not move too. */
  const release = (next: Target | null) => {
    if (lifted === null) return;
    const { foot, scroller, written } = lifted;
    if (foot !== null && foot !== next?.foot) foot.style.translate = '';
    if (scroller !== null && scroller !== next?.scroller) {
      const follows = isThread(lifted) && isAtEnd(scroller);
      scroller.style.paddingBottom = written;
      if (follows) returnToEnd(scroller);
    }
    lifted = null;
  };

  /** Scrolls what is typed in up from under the keyboard; in Safari the browser pans to it itself. */
  const reveal = () => {
    if (lifted === null || lifted.scroller === null) return;
    const { field, foot, scroller } = lifted;
    // A composer is already clear of the keyboard, and Monaco scrolls its own lines.
    if ((foot !== null && !foot.matches(DOCK)) || foot?.contains(field) || field.closest('.monaco-editor') !== null) return;
    const { bottom, top } = typingRect(field);
    const hidden = bottom + REVEAL_MARGIN - coveredBeyondFrame().visibleBottom;
    // A field taller than what is left keeps its top in sight.
    if (hidden > 0) scroller.scrollTop += Math.min(hidden, Math.max(0, top - scroller.getBoundingClientRect().top));
  };

  const lift = () => {
    const { visibleBottom, covered } = coveredBeyondFrame();
    const next = covered < ACCESSORY_BAR_MAX ? null : targetOf(document.activeElement?.closest(EDITABLE) ?? null);
    const was = lifted;
    release(next);
    if (next === null) return;
    const { foot, scroller } = next;
    const room = roomFor(next, visibleBottom);
    const follows = isThread(next) && scroller !== null && isAtEnd(scroller);
    // A scroller already lifted keeps its room until the new one is known: without it, it would jump.
    const own =
      was !== null && was.scroller === scroller
        ? { written: was.written, padding: was.padding }
        : {
            written: scroller?.style.paddingBottom ?? '',
            padding: scroller === null ? 0 : parseFloat(getComputedStyle(scroller).paddingBottom) || 0,
          };
    lifted = { ...next, ...own };
    if (foot !== null) foot.style.translate = `0 ${-room}px`;
    if (scroller !== null) scroller.style.paddingBottom = `${own.padding + room}px`;
    if (follows && scroller !== null) scroller.scrollTop = scroller.scrollHeight;
  };

  /**
   * Taking the room back clamps a thread at its end, which use-stick-to-bottom reads as the reader
   * scrolling up, and it stops following new messages. One last step down tells it otherwise.
   */
  const returnToEnd = (thread: HTMLElement) => {
    thread.scrollTop = thread.scrollHeight - thread.clientHeight - 2;
    requestAnimationFrame(() => requestAnimationFrame(() => void (thread.scrollTop = thread.scrollHeight)));
  };

  // After the frame React needs: focus has just mounted the dock.
  const plan = () => {
    cancelAnimationFrame(frame);
    clearTimeout(settle);
    frame = requestAnimationFrame(lift);
    settle = setTimeout(reveal, KEYBOARD_MOVE_MS);
  };
  const onFocusIn = () => {
    if (coveredBeyondFrame().covered >= ACCESSORY_BAR_MAX && document.activeElement?.closest(EDITABLE) !== lifted?.field) plan();
  };
  // The scroller runs on under the keyboard, so neither WebKit nor the editor sees a new line there as hidden.
  const onInput = () => {
    if (lifted !== null) requestAnimationFrame(reveal);
  };

  const unfollow = followKeyboardViewport(() => {
    if (lifted !== null || coveredBeyondFrame().covered >= ACCESSORY_BAR_MAX) plan();
  });
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('input', onInput);
  return () => {
    unfollow();
    document.removeEventListener('focusin', onFocusIn);
    document.removeEventListener('input', onInput);
    cancelAnimationFrame(frame);
    clearTimeout(settle);
    release(null);
  };
};
