'use client';

import type { ReactNode } from 'react';
import { useWarmDocumentEditor } from '../phone/use-warm-document-editor';
import { useHydrated } from '../shell/use-hydrated';
import type { ServedTier } from './served-tier';
import { ServedTierProvider, useRememberTier, useViewportTier } from './use-viewport-tier';

export type FirstPaintProps = {
  /** The frame the server draws (servedTier). */
  readonly tier: ServedTier;
  readonly children: ReactNode;
};

/** Keeps what only the window can say, for the next visit's first paint, and gets ready what a phone opens next. */
function AfterHydration(): null {
  const tier = useViewportTier();
  const hydrated = useHydrated();
  useRememberTier(tier, hydrated);
  useWarmDocumentEditor(hydrated && tier === 'phone');
  return null;
}

/** The frame the shell's first paint is drawn for, before the window can be measured. */
export function FirstPaint({ tier, children }: FirstPaintProps) {
  return (
    <ServedTierProvider value={tier}>
      {children}
      <AfterHydration />
    </ServedTierProvider>
  );
}
