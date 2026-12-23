import { detectCapacitorIOS } from './native-prepaint';

/** The part of the layout viewport the viewer can see: visualViewport's own shape, or one cut to the keyboard. */
export type KeyboardViewportBox = { readonly height: number; readonly offsetTop: number; readonly scale?: number };

/**
 * Below this, only an iPad's shortcut bar is up (about 55px, shown over a hardware keyboard), not a
 * keyboard. Classic's keyboardWillShow drew the same line.
 */
export const ACCESSORY_BAR_MAX = 100;

/** How long the frame takes to follow iOS's keyboard, a little past its own 250ms (v3.css data-keyboard-moving). */
export const KEYBOARD_MOVE_MS = 300;

/**
 * The visible box once the app's keyboard covers `covered` px of the layout viewport's foot. The
 * two sources describe one keyboard, so the visible part ends at whichever is higher: a WebKit
 * that also shrinks visualViewport is never counted twice.
 */
export const clipToKeyboard = (
  layoutHeight: number,
  viewport: KeyboardViewportBox | null,
  covered: number,
): KeyboardViewportBox | null => {
  if (covered < ACCESSORY_BAR_MAX) return viewport;
  const top = viewport?.offsetTop ?? 0;
  const bottom = Math.min(viewport === null ? layoutHeight : top + viewport.height, layoutHeight - covered);
  return { height: Math.max(0, bottom - top), offsetTop: top, scale: viewport?.scale };
};

/** What the iOS app's keyboard covers, as its plugin last said; 0 with none up, and always 0 elsewhere. */
let covered = 0;
let shown = false;
const followers = new Set<() => void>();
let detach: (() => void) | null = null;
let settle: ReturnType<typeof setTimeout> | undefined;

const tell = () => followers.forEach((follower) => follower());

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** Kept clear between the caret and the keyboard: the formatting dock (44px) and a line's breath. */
const REVEAL_MARGIN = 72;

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

/**
 * Scrolls what the viewer is typing in up from under the keyboard. Safari pans to it by itself; in
 * the app nothing does, because the plugin has taken the web view off the keyboard's notifications.
 */
const revealTyping = () => {
  const field = document.activeElement?.closest(EDITABLE);
  // Monaco scrolls its own lines, and its field is not where its caret is.
  if (covered < ACCESSORY_BAR_MAX || field == null || field.closest('.monaco-editor') !== null) return;
  for (let box = field.parentElement; box !== null; box = box.parentElement) {
    if (box.scrollHeight <= box.clientHeight || !/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
    const { bottom, top } = typingRect(field);
    const edges = box.getBoundingClientRect();
    const { layoutHeight } = readKeyboardViewport();
    const hidden = bottom + REVEAL_MARGIN - Math.min(edges.bottom, layoutHeight - covered);
    // A field taller than what is left keeps its top in sight.
    if (hidden > 0) box.scrollTop += Math.min(hidden, Math.max(0, top - edges.top));
    return;
  }
};

/** Marks the root while the keyboard slides, so the frame slides with it and jumps for nothing else (a rotation). */
const markMoving = () => {
  const root = document.documentElement;
  root.setAttribute('data-keyboard-moving', '');
  clearTimeout(settle);
  settle = setTimeout(() => {
    root.removeAttribute('data-keyboard-moving');
    revealTyping();
  }, KEYBOARD_MOVE_MS);
};

const cover = (height: number) => {
  if (height === covered) return;
  covered = height;
  markMoving();
  tell();
};

const heightOf = (event: Event): number | null => {
  const height = (event as Event & { readonly keyboardHeight?: unknown }).keyboardHeight;
  return typeof height === 'number' && Number.isFinite(height) ? Math.max(0, height) : null;
};

/** The app fills the screen (not an iPad's Split View or Stage Manager), whichever way WebKit reports `screen`. */
const fillsScreen = (): boolean =>
  Math.max(window.innerWidth, window.innerHeight) >= Math.max(screen.width, screen.height) &&
  Math.min(window.innerWidth, window.innerHeight) >= Math.min(screen.width, screen.height);

const onWillShow = (event: Event) => {
  const height = heightOf(event);
  if (height === null) return;
  shown = true;
  cover(height);
};

/**
 * On an iPad the plugin repeats its first keyboardWillShow height until the keyboard hides, so a
 * rotation or a taller keyboard reads stale; keyboardDidShow carries the real one. That one is
 * measured on the screen, not the window, so it counts only when the app fills the screen.
 */
const onDidShow = (event: Event) => {
  const height = heightOf(event);
  if (height === null || !shown || !fillsScreen()) return;
  cover(height);
};

const onWillHide = () => {
  shown = false;
  cover(0);
};

/** Back from the background: a keyboard that went away meanwhile may have said nothing, but no field has focus. */
const onVisible = () => {
  if (document.visibilityState === 'visible' && document.activeElement?.closest(EDITABLE) == null) onWillHide();
};

/**
 * The iOS app hears its keyboard from @capacitor/keyboard's window events. The plugin (resize:
 * None) takes the web view off the system's keyboard notifications, so visualViewport never
 * shrinks there. The native side fires these on `window` itself: no import, so every released app
 * has them.
 *
 * Only iOS. Android's plugin has no `resize` option and shrinks the web view itself
 * (resizeOnFullScreen), so its layout viewport already ends at the keyboard and its events would
 * count it a second time.
 */
const attach = (): (() => void) => {
  const viewport = window.visualViewport ?? null;
  viewport?.addEventListener('resize', tell);
  viewport?.addEventListener('scroll', tell);
  const app = detectCapacitorIOS();
  if (app) {
    window.addEventListener('resize', tell);
    window.addEventListener('keyboardWillShow', onWillShow);
    window.addEventListener('keyboardDidShow', onDidShow);
    window.addEventListener('keyboardWillHide', onWillHide);
    document.addEventListener('visibilitychange', onVisible);
  }
  return () => {
    viewport?.removeEventListener('resize', tell);
    viewport?.removeEventListener('scroll', tell);
    if (!app) return;
    window.removeEventListener('resize', tell);
    window.removeEventListener('keyboardWillShow', onWillShow);
    window.removeEventListener('keyboardDidShow', onDidShow);
    window.removeEventListener('keyboardWillHide', onWillHide);
    document.removeEventListener('visibilitychange', onVisible);
    clearTimeout(settle);
    document.documentElement.removeAttribute('data-keyboard-moving');
    covered = 0;
    shown = false;
  };
};

/**
 * Calls `follower` whenever the visible box may have changed. One set of listeners serves every
 * reader, attached with the first and removed with the last.
 */
export const followKeyboardViewport = (follower: () => void): (() => void) => {
  followers.add(follower);
  detach ??= attach();
  return () => {
    followers.delete(follower);
    if (followers.size > 0 || detach === null) return;
    detach();
    detach = null;
  };
};

export type KeyboardViewport = { readonly layoutHeight: number; readonly viewport: KeyboardViewportBox | null };

/**
 * The one source of the on-screen keyboard in Imago: the layout viewport's height, and the box of
 * it left visible. Every reader (the shell's frame, the toolbar dock, the keyboard state, the
 * pickers) takes both from here, never from visualViewport or the plugin itself.
 */
export const readKeyboardViewport = (): KeyboardViewport => {
  const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
  return { layoutHeight, viewport: clipToKeyboard(layoutHeight, window.visualViewport ?? null, covered) };
};
