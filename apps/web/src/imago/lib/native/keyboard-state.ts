import { useSyncExternalStore } from 'react';
import { keyboardInset } from '@/imago/ui/frame/phone/phone-toolbar-dock-model';
import { ACCESSORY_BAR_MAX, followKeyboardViewport, readKeyboardOver, readKeyboardViewport, type KeyboardViewportBox } from './keyboard-viewport';

/** Whether an on-screen keyboard is up, and how far it covers the foot of the layout viewport. */
export type KeyboardState = { readonly open: boolean; readonly height: number };

export const CLOSED_KEYBOARD: KeyboardState = Object.freeze({ open: false, height: 0 });

/**
 * The keyboard from the visible box (keyboard-viewport.ts): in the iOS app that box is cut to the
 * keyboard the plugin reports; elsewhere it is visualViewport, which iOS Safari shrinks for its
 * keyboard. Chrome on Android (interactive-widget=resizes-content) and the Android app shrink the
 * layout viewport with it (no inset, so closed: the frame already ends at the keyboard there). The
 * height is the inset the shell's keyboard frame uses (keyboardInset), so the two can never
 * disagree. Under ACCESSORY_BAR_MAX it is an iPad's shortcut bar, so a native iPad with a hardware
 * keyboard still sends on Enter (useEnterToSend). A pinch zoom shrinks the visual viewport too but
 * is not a keyboard.
 */
export const keyboardState = (
  layoutHeight: number,
  viewport: KeyboardViewportBox | null,
): KeyboardState => {
  if (viewport === null) return CLOSED_KEYBOARD;
  if (viewport.scale !== undefined && Math.abs(viewport.scale - 1) > 0.01) return CLOSED_KEYBOARD;
  const height = keyboardInset(layoutHeight, viewport);
  return height < ACCESSORY_BAR_MAX ? CLOSED_KEYBOARD : { open: true, height };
};

let current: KeyboardState = CLOSED_KEYBOARD;
const subscribers = new Set<() => void>();
let detach: (() => void) | null = null;

const readState = (): KeyboardState => {
  const { layoutHeight, viewport } = readKeyboardViewport();
  return keyboardState(layoutHeight, viewport);
};

const measure = () => {
  const next = readState();
  if (next.open === current.open && next.height === current.height) return;
  current = next;
  subscribers.forEach((notify) => notify());
};

/** Follow the keyboard (useSyncExternalStore's subscribe). */
export const subscribeKeyboard = (notify: () => void): (() => void) => {
  subscribers.add(notify);
  if (detach === null) {
    detach = followKeyboardViewport(measure);
    measure();
  }
  return () => {
    subscribers.delete(notify);
    if (subscribers.size > 0 || detach === null) return;
    detach();
    detach = null;
    current = CLOSED_KEYBOARD;
  };
};

/** The keyboard now: measured on demand while nothing subscribes, so a one-off read is still true. */
export const readKeyboard = (): KeyboardState => {
  if (typeof window === 'undefined') return CLOSED_KEYBOARD;
  return detach === null ? readState() : current;
};

/** The keyboard as last measured (useSyncExternalStore's getSnapshot: stable between changes). */
export const keyboardSnapshot = (): KeyboardState => current;

/**
 * How far the iOS app's keyboard lies over what the browser calls visible; 0 in a browser. A
 * popover with a field gives it as collision padding, since Radix knows only the browser's part.
 */
export const useKeyboardOver = (): number =>
  useSyncExternalStore(followKeyboardViewport, () => readKeyboardOver().over, () => 0);

/** The server, and the first client render, see no keyboard. */
export const serverKeyboard = (): KeyboardState => CLOSED_KEYBOARD;
