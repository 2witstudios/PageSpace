import { ACCESSORY_BAR_MAX, EDITABLE, followKeyboardViewport, KEYBOARD_MOVE_MS, readKeyboardOver } from './keyboard-viewport';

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
/**
 * The room a thread keeps at its end (v3.css puts it under the last message of a
 * `data-keyboard-thread`). It counts as the thread's own content, so use-stick-to-bottom sees the
 * thread grow and shrink and goes on following it, and a thread that loads later has it too.
 */
const ROOM = '--keyboard-room';
const THREAD = '[data-keyboard-thread]';

/** The scrollers `field` sits in, the nearest first. */
const scrollersAround = (field: Element): HTMLElement[] => {
  const boxes: HTMLElement[] = [];
  for (let box = field.parentElement; box !== null && !box.matches(FRAME); box = box.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(box).overflowY)) boxes.push(box);
  }
  return boxes;
};

/** Placed on the screen, not in a scroller: a sheet's cell editor, which keeps itself above the keyboard. */
const isFixed = (field: Element): boolean => {
  for (let box: Element | null = field; box !== null && !box.matches(FRAME); box = box.parentElement) {
    if (getComputedStyle(box).position === 'fixed') return true;
  }
  return false;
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

/** What moves for a field: at most a foot that rises, and one of a thread or a scroller that gets the room. */
type Target = {
  readonly field: Element;
  readonly foot: HTMLElement | null;
  /** Carries ROOM: the pane a composer shares with its thread, or the thread a message is edited in. */
  readonly thread: HTMLElement | null;
  /** Padded by the room at its end. */
  readonly scroller: HTMLElement | null;
};

/** What has to move for `field`, a field in the frame. */
const targetOf = (field: Element, visibleBottom: number): Target => {
  const body = field.closest('[data-phone-doc-body]');
  const foot = field.closest<HTMLElement>(FOOT) ?? body?.querySelector<HTMLElement>(DOCK) ?? null;
  if (foot !== null && !foot.matches(DOCK)) return { field, foot, thread: foot.parentElement, scroller: null };
  const thread = field.closest<HTMLElement>(THREAD);
  if (thread !== null) return { field, foot, thread, scroller: null };
  // A field in the dock itself belongs to the document above it.
  const typedIn = foot?.contains(field) ? (body?.querySelector(EDITABLE) ?? field) : field;
  if (isFixed(typedIn)) return { field, foot, thread: null, scroller: null };
  // The nearest that runs on under the keyboard. An outer one would only squeeze what fills it.
  const scroller = scrollersAround(typedIn).find((box) => box.getBoundingClientRect().bottom > visibleBottom) ?? null;
  return { field, foot, thread: null, scroller };
};

/** How far `target` has to rise for its foot, or else its scroller's end, to stand on `visibleBottom`. */
const roomFor = ({ foot, thread, scroller }: Target, visibleBottom: number): number => {
  if (foot === null) {
    const box = scroller ?? (thread === null ? undefined : scrollersAround(thread)[0]) ?? thread;
    return box === null ? 0 : Math.max(0, Math.round(box.getBoundingClientRect().bottom - visibleBottom));
  }
  const style = getComputedStyle(foot);
  // Its padding for the home indicator goes under the keyboard, which covers the indicator.
  const inset = parseFloat(style.paddingBottom) || 0;
  const spare = foot.matches(DOCK) ? inset : foot.matches('[data-clears-home-indicator]') ? Math.max(0, inset - COMPOSER_GAP) : 0;
  // Where it stands without the lift, also halfway through a slide.
  const risen = parseFloat(style.translate?.split(' ')[1] ?? '') || 0;
  return Math.max(0, Math.round(foot.getBoundingClientRect().bottom - risen - spare - visibleBottom));
};

/** The padding a scroller was given, and what to put back for it. */
type Padding = { readonly given: string; readonly written: string; readonly own: number };
type Lifted = Target & { readonly padding: Padding | null };

/** The scroller still has the padding the lift gave it, not one its own component wrote since (the dock pads the page body). */
const keepsPadding = ({ scroller, padding }: Lifted): boolean => padding !== null && scroller?.style.paddingBottom === padding.given;

/**
 * Keeps what the viewer types in above the iOS app's keyboard without resizing the frame: the
 * composer or the dock is moved up by `translate`, and what scrolls behind it gets the same room at
 * its end. Nothing here renders React or runs per frame; a keyboard event costs one measure and a
 * few style writes. Sizing the frame instead laid out and re-rendered the whole shell on every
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
    const { foot, thread, scroller, padding } = lifted;
    if (foot !== null && foot !== next?.foot) foot.style.translate = '';
    if (thread !== null && thread !== next?.thread) thread.style.removeProperty(ROOM);
    if (scroller !== null && padding !== null && scroller !== next?.scroller && keepsPadding(lifted)) {
      scroller.style.paddingBottom = padding.written;
    }
    lifted = null;
  };

  /** Scrolls what is typed in up from under the keyboard; in Safari the browser pans to it itself. */
  const reveal = () => {
    if (lifted === null || !lifted.field.contains(document.activeElement)) return;
    const { field, foot } = lifted;
    // A foot is already clear of the keyboard, and Monaco scrolls its own lines.
    if (foot?.contains(field) || isFixed(field) || field.closest('.monaco-editor') !== null) return;
    const { visibleBottom } = readKeyboardOver();
    for (const box of scrollersAround(field)) {
      const { bottom, top } = typingRect(field);
      const hidden = bottom + REVEAL_MARGIN - visibleBottom;
      if (hidden <= 0) return;
      // A field taller than what is left keeps its top in sight.
      box.scrollTop += Math.min(hidden, Math.max(0, top - box.getBoundingClientRect().top));
    }
  };

  /** What to move now. Focus in a popover opened from the composer or the dock keeps its anchor up. */
  const wanted = (): Target | null => {
    const { visibleBottom, over } = readKeyboardOver();
    if (over < ACCESSORY_BAR_MAX) return null;
    const field = document.activeElement?.closest(EDITABLE) ?? null;
    if (field === null) return null;
    if (field.closest(FRAME) !== null) return targetOf(field, visibleBottom);
    return lifted?.foot?.isConnected ? lifted : null;
  };

  const lift = () => {
    const next = wanted();
    const was = lifted;
    release(next);
    if (next === null) return;
    const { field, foot, thread, scroller } = next;
    const room = roomFor(next, readKeyboardOver().visibleBottom);
    let padding: Padding | null = null;
    if (scroller !== null) {
      // A scroller already lifted keeps its room until the new one is written: without it, it would jump.
      const kept = was !== null && was.scroller === scroller && keepsPadding(was) ? was.padding : null;
      const own = kept?.own ?? (parseFloat(getComputedStyle(scroller).paddingBottom) || 0);
      padding = { given: `${own + room}px`, written: kept?.written ?? scroller.style.paddingBottom, own };
      scroller.style.paddingBottom = padding.given;
    }
    if (foot !== null) foot.style.translate = `0 ${-room}px`;
    thread?.style.setProperty(ROOM, `${room}px`);
    lifted = { field, foot, thread, scroller, padding };
  };

  // After the frame React needs: focus has just mounted the dock.
  const plan = () => {
    cancelAnimationFrame(frame);
    clearTimeout(settle);
    frame = requestAnimationFrame(lift);
    settle = setTimeout(reveal, KEYBOARD_MOVE_MS);
  };
  const onFocusIn = () => {
    if (readKeyboardOver().over >= ACCESSORY_BAR_MAX && document.activeElement?.closest(EDITABLE) !== lifted?.field) plan();
  };
  // The scroller runs on under the keyboard, so neither WebKit nor the editor sees a new line there as hidden.
  const onInput = () => {
    if (lifted !== null) requestAnimationFrame(reveal);
  };

  const unfollow = followKeyboardViewport(() => {
    if (lifted !== null || readKeyboardOver().over >= ACCESSORY_BAR_MAX) plan();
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
