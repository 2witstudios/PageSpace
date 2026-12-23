'use client';

import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { followKeyboardViewport, readKeyboardViewport } from '@/imago/lib/native/keyboard-viewport';
import { keyboardFrameBox, keyboardRootVars, sameFrameBox, type KeyboardFrameBox, type KeyboardRootVars } from './keyboard-frame';

const ROOT_VARS: readonly (keyof KeyboardRootVars)[] = ['--visual-viewport-top', '--visual-viewport-height', '--keyboard-inset'];

/**
 * Marks the root while a keyboard is up (`data-keyboard`) and gives it the visible box, so the
 * overlays portalled outside the frame follow the keyboard as the frame does; clears both with
 * the keyboard down.
 */
const publish = (root: HTMLElement, vars: KeyboardRootVars | null) => {
  if (vars === null) {
    root.removeAttribute('data-keyboard');
    for (const name of ROOT_VARS) root.style.removeProperty(name);
    return;
  }
  root.setAttribute('data-keyboard', '');
  for (const name of ROOT_VARS) root.style.setProperty(name, vars[name]);
};

/**
 * The frame's box while the on-screen keyboard is up (keyboardFrameBox), followed through
 * keyboard-viewport.ts as the keyboard opens, resizes, pans and closes; null with no keyboard. Every
 * tier follows it: an iPad, a landscape iPhone and Split View keep the layout viewport under their
 * keyboard just as a phone does. The same measure is published on the root (keyboardRootVars) for
 * the overlays outside the frame. Nothing inside the frame should add the keyboard's height again.
 */
export function useKeyboardFrame(): KeyboardFrameBox | null {
  const [box, setBox] = useState<KeyboardFrameBox | null>(null);

  // Measured before paint, so the frame never shows a frame's worth under the keyboard.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const measure = () => {
      const { layoutHeight, viewport } = readKeyboardViewport();
      const next = keyboardFrameBox(layoutHeight, viewport);
      publish(root, keyboardRootVars(layoutHeight, next));
      setBox((was) => (sameFrameBox(was, next) ? was : next));
    };
    // The root's marks move the page at once; the frame must move in the same paint. Left to React's
    // own time, the composer gave up its room for the home indicator first and dipped for a frame.
    const unfollow = followKeyboardViewport(() => flushSync(measure));
    measure();
    return () => {
      unfollow();
      publish(root, null);
      setBox(null);
    };
  }, []);

  return box;
}
