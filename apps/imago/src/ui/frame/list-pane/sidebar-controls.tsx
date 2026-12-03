'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';

type Value = string | boolean;
type Controls = {
  readonly values: Readonly<Record<string, Value | undefined>>;
  readonly set: (key: string, value: Value) => void;
};

const SidebarControls = createContext<Controls | null>(null);

/** Section controls belong to the workspace, including when the drawer presents the sidebar. */
export function SidebarControlsProvider({ children }: { readonly children: ReactNode }) {
  const [values, setValues] = useState<Controls['values']>({});
  return <SidebarControls.Provider value={{
    values,
    set: (key, value) => setValues(current => current[key] === value ? current : { ...current, [key]: value }),
  }}>{children}</SidebarControls.Provider>;
}

export function useSidebarControl(key: string | undefined, initial: string): [string, (value: string) => void];
export function useSidebarControl(key: string | undefined, initial: boolean): [boolean, (value: boolean) => void];
export function useSidebarControl(key: string | undefined, initial: Value) {
  const shared = useContext(SidebarControls);
  const [local, setLocal] = useState(initial);
  if (key === undefined || shared === null) return [local, setLocal];
  return [shared.values[key] ?? initial, (value: Value) => shared.set(key, value)];
}
