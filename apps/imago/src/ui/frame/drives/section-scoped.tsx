'use client';

import type { ReactNode } from 'react';
import { useAllDrives } from './use-section-scope';

/**
 * A drive tool's middle across every drive or in the URL's drive: the route renders both and this
 * picks by the section's scope, which the pane's head switches.
 */
export function SectionScoped({ driveId, all, drive }: {
  readonly driveId: string;
  readonly all: ReactNode;
  readonly drive: ReactNode;
}): ReactNode {
  return useAllDrives(driveId) ? all : drive;
}
