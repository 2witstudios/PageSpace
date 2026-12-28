'use client';

import { useEffect, useRef } from 'react';
import { firesHotkey, isRichTextTarget } from './hotkeys';

/**
 * Classic's Toggle Sidebar (⌘B, Ctrl-B off Apple, or its /account/hotkeys binding) on a hardware
 * keyboard. Unlike classic it leaves the key to a rich-text editor, where ⌘B is bold, and to a field
 * that already used it (the message composer's bold).
 */
export function useSidebarHotkey(toggle: () => void): void {
  const latest = useRef(toggle);
  useEffect(() => {
    latest.current = toggle;
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isRichTextTarget(event.target)) return;
      if (!firesHotkey('navigation.toggle-sidebar', event)) return;
      event.preventDefault();
      latest.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
