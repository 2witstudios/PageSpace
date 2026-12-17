'use client';

import { useLayoutEffect, useState } from 'react';
import { keyboardFrameBox, sameFrameBox, type KeyboardFrameBox } from './phone-keyboard-frame';

/**
 * The phone frame's box while the on-screen keyboard is up (keyboardFrameBox), followed through
 * `visualViewport` as the keyboard opens, resizes, pans and closes; null with no keyboard, and
 * always null when `enabled` is false (above a phone).
 */
export function usePhoneKeyboardFrame(enabled: boolean): KeyboardFrameBox | null {
  const [box, setBox] = useState<KeyboardFrameBox | null>(null);

  // Measured before paint, so the frame never shows a frame's worth under the keyboard.
  useLayoutEffect(() => {
    const viewport = enabled ? (window.visualViewport ?? null) : null;
    if (viewport === null) return;
    const measure = () => {
      const next = keyboardFrameBox(document.documentElement.clientHeight, viewport);
      setBox((was) => (sameFrameBox(was, next) ? was : next));
    };
    measure();
    viewport.addEventListener('resize', measure);
    viewport.addEventListener('scroll', measure);
    return () => {
      viewport.removeEventListener('resize', measure);
      viewport.removeEventListener('scroll', measure);
      setBox(null);
    };
  }, [enabled]);

  return enabled ? box : null;
}
