'use client';

import { useEffect, type ReactNode } from 'react';
import { imagoAddress } from '@pagespace/lib/imago/imago-routes';
import { renderLoadingState } from '../../frame/edge-state/edge-state.render';

/** Loads one of Imago's own paths as a new document, so the shell around it is drawn again too. */
export function LoadInFull({ address }: { readonly address: string }): ReactNode {
  useEffect(() => { window.location.replace(imagoAddress(address)); }, [address]);
  return renderLoadingState('Opening conversation…');
}
