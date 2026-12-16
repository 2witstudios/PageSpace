import { keyboardInset, type VisualViewportBox } from '../phone/phone-toolbar-dock-model';

/** The visual viewport as the frame reads it: the dock's box, plus its pinch-zoom scale. */
export type KeyboardViewportBox = VisualViewportBox & { readonly scale?: number };

/** Where the phone frame sits while a keyboard is up: the part of the layout viewport still visible. */
export type KeyboardFrameBox = { readonly top: number; readonly height: number };

/**
 * The phone frame's box while the on-screen keyboard covers the layout viewport, or null when it
 * should just fill 100dvh.
 *
 * iOS Safari, Chrome without `interactive-widget=resizes-content`, and the Capacitor iOS app
 * (Keyboard resize: None) never shrink the layout viewport (nor 100dvh) for the keyboard: only the
 * visual viewport shrinks, and the browser may pan it down inside the layout one (offsetTop). A
 * frame left at 100dvh therefore runs on under the keyboard with its composer at the bottom. Sized
 * to the visual viewport and moved to where it was panned, the frame ends at the keyboard, so every
 * screen's foot (a composer, the end of a scroll) sits on top of it.
 *
 * A pinch zoom also shrinks the visual viewport, but it is not a keyboard: zoomed, the frame stays.
 */
export const keyboardFrameBox = (layoutHeight: number, viewport: KeyboardViewportBox | null): KeyboardFrameBox | null => {
  if (viewport === null) return null;
  if (viewport.scale !== undefined && Math.abs(viewport.scale - 1) > 0.01) return null;
  if (keyboardInset(layoutHeight, viewport) === 0) return null;
  return { top: Math.max(0, Math.round(viewport.offsetTop)), height: Math.round(viewport.height) };
};

/** Whether two frame boxes are the same, so an unchanged measure does not re-render the frame. */
export const sameFrameBox = (a: KeyboardFrameBox | null, b: KeyboardFrameBox | null): boolean =>
  a === b || (a !== null && b !== null && a.top === b.top && a.height === b.height);

/** The custom properties the root carries while a keyboard is up, by what they hold. */
export type KeyboardRootVars = {
  readonly '--visual-viewport-top': string;
  readonly '--visual-viewport-height': string;
  readonly '--keyboard-inset': string;
};

/**
 * What an overlay outside the frame (a dialog, a sheet, a picker, the palette; all `fixed` to the
 * layout viewport) needs to stay on the visible screen while a keyboard is up: where the visible
 * part starts, how tall it is, and how far up from the layout viewport's bottom the keyboard
 * reaches. Null with no keyboard, so every overlay falls back to the layout viewport.
 */
export const keyboardRootVars = (layoutHeight: number, box: KeyboardFrameBox | null): KeyboardRootVars | null =>
  box === null
    ? null
    : {
        '--visual-viewport-top': `${box.top}px`,
        '--visual-viewport-height': `${box.height}px`,
        '--keyboard-inset': `${Math.max(0, Math.round(layoutHeight - box.top - box.height))}px`,
      };
