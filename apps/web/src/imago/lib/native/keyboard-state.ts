import { keyboardInset, type VisualViewportBox } from '@/imago/ui/frame/phone/phone-toolbar-dock-model';

/** Whether an on-screen keyboard is up, and how far it covers the foot of the layout viewport. */
export type KeyboardState = { readonly open: boolean; readonly height: number };

export const CLOSED_KEYBOARD: KeyboardState = Object.freeze({ open: false, height: 0 });

/**
 * Below this, the visual viewport lost only an iPad's shortcut bar (about 55px, shown over a
 * hardware keyboard), not a keyboard. Classic's keyboardWillShow drew the same line, so a native
 * iPad with a hardware keyboard still sends on Enter (useEnterToSend).
 */
export const ACCESSORY_BAR_MAX = 100;

/**
 * The keyboard from the visual viewport, the one source Imago reads it from: iOS (Safari, and the
 * Capacitor app with Keyboard resize: None) shrinks only the visual viewport for its keyboard,
 * and Chrome on Android with interactive-widget=resizes-content shrinks the layout one with it
 * (no inset, so closed: the frame already ends at the keyboard there). The height is the inset
 * the shell's keyboard frame uses (keyboardInset), so the two can never disagree. A pinch zoom
 * shrinks the visual viewport too but is not a keyboard.
 */
export const keyboardState = (
  layoutHeight: number,
  viewport: (VisualViewportBox & { readonly scale?: number }) | null,
): KeyboardState => {
  if (viewport === null) return CLOSED_KEYBOARD;
  if (viewport.scale !== undefined && Math.abs(viewport.scale - 1) > 0.01) return CLOSED_KEYBOARD;
  const height = keyboardInset(layoutHeight, viewport);
  return height < ACCESSORY_BAR_MAX ? CLOSED_KEYBOARD : { open: true, height };
};

let current: KeyboardState = CLOSED_KEYBOARD;
const subscribers = new Set<() => void>();
let detach: (() => void) | null = null;

const measure = () => {
  const next = keyboardState(document.documentElement.clientHeight, window.visualViewport ?? null);
  if (next.open === current.open && next.height === current.height) return;
  current = next;
  subscribers.forEach((notify) => notify());
};

/**
 * Follow the keyboard (useSyncExternalStore's subscribe). One pair of visualViewport listeners
 * serves every reader, attached with the first and removed with the last.
 */
export const subscribeKeyboard = (notify: () => void): (() => void) => {
  subscribers.add(notify);
  if (detach === null && typeof window !== 'undefined' && window.visualViewport) {
    const viewport = window.visualViewport;
    viewport.addEventListener('resize', measure);
    viewport.addEventListener('scroll', measure);
    detach = () => {
      viewport.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', measure);
    };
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
  if (detach === null) return keyboardState(document.documentElement.clientHeight, window.visualViewport ?? null);
  return current;
};

/** The keyboard as last measured (useSyncExternalStore's getSnapshot: stable between changes). */
export const keyboardSnapshot = (): KeyboardState => current;

/** The server, and the first client render, see no keyboard. */
export const serverKeyboard = (): KeyboardState => CLOSED_KEYBOARD;
