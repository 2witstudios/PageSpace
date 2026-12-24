'use client';

import { createContext, useContext, type ReactNode } from 'react';

const ShownContext = createContext(true);

/** Whether the surface can be seen. A closed pane or a covered view stays mounted, so being mounted does not say. */
export const useShown = (): boolean => useContext(ShownContext);

/** Marks what is inside as seen or not; inside a surface that is not seen, nothing is. */
export function Shown({ when, children }: { readonly when: boolean; readonly children: ReactNode }) {
  const outer = useShown();
  return <ShownContext.Provider value={outer && when}>{children}</ShownContext.Provider>;
}
