import { useAuthStore } from '@/stores/useAuthStore';
import { lastStoredUserId } from './clear-user-stores';

/**
 * Who is signed in right now, for what sends itself without a click. Null when nobody is, and when another browser tab
 * signed someone else in since: this page may still show the person before, but its requests would go out as the new one.
 */
export function currentPersonId(): string | null {
  const shown = useAuthStore.getState().user?.id ?? null;
  const stored = lastStoredUserId();
  return stored !== null && stored !== shown ? null : shown;
}
