'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';

type Value = string | boolean;
type Controls = {
  readonly values: Readonly<Record<string, Value | undefined>>;
  readonly set: (key: string, value: Value) => void;
  /** Where each list was left, by its section and drive choice; read on mount, so never rendered from. */
  readonly scroll: Map<string, number>;
};

const SidebarControls = createContext<Controls | null>(null);

/** Section controls belong to the workspace, including when the drawer presents the sidebar. */
export function SidebarControlsProvider({ children }: { readonly children: ReactNode }) {
  const [values, setValues] = useState<Controls['values']>({});
  const [scroll] = useState(() => new Map<string, number>());
  return <SidebarControls.Provider value={{
    values,
    scroll,
    set: (key, value) => setValues(current => current[key] === value ? current : { ...current, [key]: value }),
  }}>{children}</SidebarControls.Provider>;
}

export function useScrollPositions(): Map<string, number> {
  const shared = useContext(SidebarControls);
  const [local] = useState(() => new Map<string, number>());
  return shared?.scroll ?? local;
}

type Control<T> = [T, (value: T) => void];

export function useSidebarControl(key: string | undefined, initial: string): Control<string>;
export function useSidebarControl(key: string | undefined, initial: boolean): Control<boolean>;
export function useSidebarControl(key: string | undefined, initial: Value): Control<string> | Control<boolean> {
  const shared = useContext(SidebarControls);
  const [local, setLocal] = useState(initial);
  const value = key === undefined || shared === null ? local : shared.values[key];
  const set = (next: Value) => {
    if (key === undefined || shared === null) setLocal(next);
    else shared.set(key, next);
  };
  return typeof initial === 'string'
    ? [typeof value === 'string' ? value : initial, set]
    : [typeof value === 'boolean' ? value : initial, set];
}
