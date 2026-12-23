'use client';

import { useEffect, type ReactNode } from 'react';
import { withBasePath } from '@/imago/routing/base-path';
import { renderLoadingState } from '../../frame/edge-state/edge-state.render';

/** Loads a mount-relative address as a new document, so the shell around it is drawn again too. */
export function LoadInFull({ address }: { readonly address: string }): ReactNode {
  useEffect(() => { window.location.replace(withBasePath(address)); }, [address]);
  return renderLoadingState('Opening conversation…');
}
