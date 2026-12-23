import { getUiState } from '@/imago/ui/store/store';

/**
 * Asks, later, whether the viewer is still where they are now: at the same address, and not
 * having closed the phone drawer they pressed in, which stays mounted while it slides away.
 */
export function stillHere(): () => boolean {
  const address = window.location.href;
  const inDrawer = getUiState().resources.phoneDrawerOpen;
  return () => window.location.href === address && (!inDrawer || getUiState().resources.phoneDrawerOpen);
}
