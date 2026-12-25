'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';
import useSWR from 'swr';
import { stageFor } from '../stage/stage';
import { DRIVES, drivesFrom, listedScope } from './drives';
import { scopeDriveOf } from './section-scope';
import { useRouteAddress } from './use-section-scope';

/** The viewer's drive choice, null for All drives; undefined outside the shell, where there is none to keep. */
const BrowsingScopeContext = createContext<string | null | undefined>(undefined);
const LastDriveContext = createContext<string | null>(null);

export const BrowsingScope = BrowsingScopeContext.Provider;

export const useBrowsingScope = (): string | null | undefined => useContext(BrowsingScopeContext);

/** The drive last chosen since the app was opened, for going back to it from All drives; null before one is. */
export const useLastDrive = (): string | null => useContext(LastDriveContext);

/** Reads the drive choice from the address for every link and router below it. */
export function BrowsingScopeProvider({ children }: { readonly children: ReactNode }) {
  const { data } = useSWR<unknown>(DRIVES);
  const scope = scopeDriveOf(listedScope(stageFor(useRouteAddress()), drivesFrom(data, null)));
  const [last, setLast] = useState(scope);
  if (scope !== null && scope !== last) setLast(scope);
  return <BrowsingScope value={scope}><LastDriveContext.Provider value={last}>{children}</LastDriveContext.Provider></BrowsingScope>;
}
