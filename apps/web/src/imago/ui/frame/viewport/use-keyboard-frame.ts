'use client';

import { useLayoutEffect, useState } from 'react';
import { followKeyboardLift } from '@/imago/lib/native/keyboard-lift';
import { followKeyboardViewport, readKeyboardViewport } from '@/imago/lib/native/keyboard-viewport';
import { keyboardFrameBox, keyboardRootVars, sameFrameBox, type KeyboardFrameBox, type KeyboardRootVars } from './keyboard-frame';

const ROOT_VARS: readonly (keyof KeyboardRootVars)[] = ['--visual-viewport-top', '--visual-viewport-height', '--keyboard-inset'];

/**
 * Marks the root while a keyboard is up and gives it the visible box, so the overlays portalled
 * outside the frame follow the keyboard; clears both with the keyboard down. `data-keyboard` says
 * the frame ends at the keyboard too, `data-keyboard-over` that the keyboard lies over it (the app).
 */
const publish = (root: HTMLElement, vars: KeyboardRootVars | null, over = false) => {
  root.toggleAttribute('data-keyboard', vars !== null && !over);
  root.toggleAttribute('data-keyboard-over', vars !== null && over);
  for (const name of ROOT_VARS) {
    if (vars === null) root.style.removeProperty(name);
    else root.style.setProperty(name, vars[name]);
  }
};

/**
 * The frame's box while the on-screen keyboard shrinks visualViewport (keyboardFrameBox), followed
 * as the keyboard opens, resizes, pans and closes; null with no keyboard. Every tier follows it: an
 * iPad, a landscape iPhone and Split View keep the layout viewport under their keyboard just as a
 * phone does. Nothing inside the frame should add the keyboard's height again.
 *
 * In the iOS app visualViewport never shrinks, so the frame keeps its size and what is typed in is
 * lifted instead (keyboard-lift.ts). Either way the visible box is published on the root
 * (keyboardRootVars) for the overlays outside the frame.
 */
export function useKeyboardFrame(): KeyboardFrameBox | null {
  const [box, setBox] = useState<KeyboardFrameBox | null>(null);

  // Measured before paint, so the frame never shows a frame's worth under the keyboard.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const measure = () => {
      const { layoutHeight, viewport, browserViewport } = readKeyboardViewport();
      const next = keyboardFrameBox(layoutHeight, browserViewport);
      const visible = keyboardFrameBox(layoutHeight, viewport);
      publish(root, keyboardRootVars(layoutHeight, visible), !sameFrameBox(next, visible));
      setBox((was) => (sameFrameBox(was, next) ? was : next));
    };
    const unfollow = followKeyboardViewport(measure);
    const unlift = followKeyboardLift();
    measure();
    return () => {
      unlift();
      unfollow();
      publish(root, null);
      setBox(null);
    };
  }, []);

  return box;
}
