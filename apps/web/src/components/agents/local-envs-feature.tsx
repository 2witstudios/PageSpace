'use client';

import { createContext, useContext, type ReactNode } from 'react';

const LocalEnvsEnabledContext = createContext(false);

export function LocalEnvsFeature({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return <LocalEnvsEnabledContext.Provider value={enabled}>{children}</LocalEnvsEnabledContext.Provider>;
}

export function useLocalEnvsEnabled() {
  return useContext(LocalEnvsEnabledContext);
}
