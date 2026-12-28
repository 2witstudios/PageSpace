import { useCallback, useEffect, useRef } from 'react';
import { useEditingStore } from '@/stores/useEditingStore';

/**
 * A refresh that waits while a document or form is being edited, then runs once when editing
 * ends (as usePageTree does). SWR drops a refresh made while `isPaused` instead of keeping it.
 *
 * `isPaused` must read the live editing state, not a value from the last render: the held
 * refresh runs from the store's own notification, before React renders again. If it also waits
 * for something the store does not announce, ask for the refresh again when that ends.
 */
export function useDeferredRefresh(refresh: () => void, isPaused: () => boolean): () => void {
  const pendingRef = useRef(false);
  const isPausedRef = useRef(isPaused);
  isPausedRef.current = isPaused;

  useEffect(() => useEditingStore.subscribe(() => {
    if (!pendingRef.current || isPausedRef.current()) return;
    pendingRef.current = false;
    refresh();
  }), [refresh]);

  return useCallback(() => {
    if (isPausedRef.current()) {
      pendingRef.current = true;
      return;
    }
    pendingRef.current = false;
    refresh();
  }, [refresh]);
}
