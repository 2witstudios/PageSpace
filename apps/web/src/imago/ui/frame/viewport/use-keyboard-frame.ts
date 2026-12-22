'use client';

import { useLayoutEffect, useState } from 'react';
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
 * `visualViewport` as the keyboard opens, resizes, pans and closes; null with no keyboard. Every
 * tier follows it: an iPad, a landscape iPhone and Split View keep the layout viewport under their
 * keyboard just as a phone does. The same measure is published on the root (keyboardRootVars) for
 * the overlays outside the frame. This is the one place Imago reads the keyboard: nothing else
 * should add its height again.
 */
export function useKeyboardFrame(): KeyboardFrameBox | null {
  const [box, setBox] = useState<KeyboardFrameBox | null>(null);

  // Measured before paint, so the frame never shows a frame's worth under the keyboard.
  useLayoutEffect(() => {
    const viewport = window.visualViewport ?? null;
    if (viewport === null) return;
    const root = document.documentElement;
    const measure = () => {
      const layoutHeight = root.clientHeight;
      const next = keyboardFrameBox(layoutHeight, viewport);
      publish(root, keyboardRootVars(layoutHeight, next));
      setBox((was) => (sameFrameBox(was, next) ? was : next));
    };
    measure();
    viewport.addEventListener('resize', measure);
    viewport.addEventListener('scroll', measure);
    return () => {
      viewport.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', measure);
      publish(root, null);
      setBox(null);
    };
  }, []);

  return box;
}
