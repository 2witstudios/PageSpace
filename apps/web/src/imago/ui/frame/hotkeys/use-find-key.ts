import { useEffect, useRef } from 'react';
import { firesHotkey } from './hotkeys';

/**
 * Find in Page (⌘F, or what /account/hotkeys says). `onFind` opens the screen's own find and says
 * whether it did: when it did not, as on a screen that never calls this, the key goes on to the
 * browser's find. Monaco keeps the key for its own.
 */
export function useFindKey(onFind: () => boolean): void {
  const latest = useRef(onFind);
  latest.current = onFind;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!firesHotkey('editing.find', event)) return;
      if (document.activeElement?.closest('.monaco-editor')) return;
      if (latest.current()) event.preventDefault();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
}
