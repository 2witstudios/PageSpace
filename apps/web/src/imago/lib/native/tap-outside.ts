import { useEffect } from 'react';
import { EDITABLE } from './keyboard-viewport';
import { detectCapacitorIOS } from './native-prepaint';

/** Further than this and the finger scrolled; longer and it pressed. */
const TAP_MOVE_MAX = 10;
const TAP_MS_MAX = 500;
/** WebKit clicks what was tapped within this, or not at all. */
export const CLICK_WAIT_MS = 350;

/**
 * What belongs to the field being typed in: another field or its label, an editor or a terminal,
 * which keep their own input, a list that picks for the field, the formatting dock, and what an
 * editor draws outside itself for the text in it (`data-keeps-typing`: its selection and "/" menus).
 */
const PART_OF_TYPING = `${EDITABLE}, label, .ProseMirror, .monaco-editor, .xterm, [role="listbox"], [role="option"], [data-phone-toolbar], [data-keeps-typing]`;
/** A composer: tapping its own space or buttons is not leaving it. */
const FOOT = '[data-clears-home-indicator], [data-keyboard-foot]';

const isPartOfTyping = (target: Element, field: Element): boolean =>
  target.closest(PART_OF_TYPING) !== null || field.closest(FOOT)?.contains(target) === true;

type Tap = { readonly field: HTMLElement; readonly target: Element; readonly x: number; readonly y: number; readonly at: number };

/**
 * In the iOS app, a tap outside a text field closes the keyboard, which WebKit leaves up. The field
 * loses focus only after the tap has done its work (its click, or a moment without one), so what
 * was tapped has not moved from under the finger. A control that prevents its press keeps the field
 * focused on purpose, as formatting buttons do.
 */
export const followTapsOutside = (): (() => void) => {
  let tap: Tap | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The press comes before its touch, and a prevented one sends no mouse press after it. */
  let isPressPrevented = false;

  const forget = () => {
    clearTimeout(timer);
    tap = null;
  };
  const close = () => {
    const field = tap?.field;
    forget();
    // The tap may have moved focus itself, to another field or a dialog.
    if (field !== undefined && document.activeElement === field) field.blur();
  };

  const onTouchStart = (event: TouchEvent) => {
    forget();
    // Read once: a handler that stops the next pointerdown would leave this one's answer standing.
    const isPrevented = isPressPrevented;
    isPressPrevented = false;
    const { activeElement } = document;
    const [touch] = event.touches;
    if (isPrevented || event.touches.length !== 1 || touch === undefined || !(event.target instanceof Element)) return;
    if (!(activeElement instanceof HTMLElement) || !activeElement.matches(EDITABLE) || isPartOfTyping(event.target, activeElement)) return;
    tap = { field: activeElement, target: event.target, x: touch.clientX, y: touch.clientY, at: event.timeStamp };
  };
  const onTouchEnd = (event: TouchEvent) => {
    const [touch] = event.changedTouches;
    if (tap === null || touch === undefined) return;
    const moved = Math.hypot(touch.clientX - tap.x, touch.clientY - tap.y);
    if (moved > TAP_MOVE_MAX || event.timeStamp - tap.at > TAP_MS_MAX) return forget();
    timer = setTimeout(close, CLICK_WAIT_MS);
  };
  // Both after every handler of the page: the window is the last to hear them.
  const onPointerDown = (event: Event) => {
    isPressPrevented = event.defaultPrevented;
  };
  const onMouseDown = (event: Event) => {
    if (event.defaultPrevented) forget();
  };
  // On the way down, since a handler may stop it; the timer lets them all run first.
  const onClick = () => {
    if (tap === null) return;
    clearTimeout(timer);
    timer = setTimeout(close, 0);
  };

  const passive = { capture: true, passive: true } as const;
  document.addEventListener('touchstart', onTouchStart, passive);
  document.addEventListener('touchend', onTouchEnd, passive);
  document.addEventListener('touchcancel', forget, passive);
  window.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('mousedown', onMouseDown);
  window.addEventListener('click', onClick, true);
  return () => {
    forget();
    document.removeEventListener('touchstart', onTouchStart, true);
    document.removeEventListener('touchend', onTouchEnd, true);
    document.removeEventListener('touchcancel', forget, true);
    window.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('mousedown', onMouseDown);
    window.removeEventListener('click', onClick, true);
  };
};

export function useTapOutsideClosesKeyboard(): void {
  useEffect(() => (detectCapacitorIOS() ? followTapsOutside() : undefined), []);
}
