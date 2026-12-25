'use client';

import type { ReactNode } from 'react';
import { useHydrated } from '../shell/use-hydrated';
import type { ServedTier } from './served-tier';
import { ServedTierProvider, useRememberTier, useViewportTier } from './use-viewport-tier';

export type FirstPaintProps = {
  /** The frame the server draws (servedTier). */
  readonly tier: ServedTier;
  readonly children: ReactNode;
};

/** Keeps what only the window can say, for the next visit's first paint. */
function RememberTier(): null {
  useRememberTier(useViewportTier(), useHydrated());
  return null;
}

/** The frame the shell's first paint is drawn for, before the window can be measured. */
export function FirstPaint({ tier, children }: FirstPaintProps) {
  return (
    <ServedTierProvider value={tier}>
      {children}
      <RememberTier />
    </ServedTierProvider>
  );
}
