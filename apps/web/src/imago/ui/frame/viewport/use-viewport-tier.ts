'use client';

import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import { serializeTierCookie } from './served-tier';
import { tierFromMatches, tierQueries, type ViewportTier } from './viewport-tier';

const lists = (): readonly MediaQueryList[] | null =>
  typeof window === 'undefined' || typeof window.matchMedia !== 'function'
    ? null
    : tierQueries.map((query) => window.matchMedia(query));

const subscribe = (notify: () => void): (() => void) => {
  const found = lists();
  if (found === null) return () => {};
  found.forEach((list) => list.addEventListener('change', notify));
  return () => found.forEach((list) => list.removeEventListener('change', notify));
};

const snapshot = (): ViewportTier => {
  const found = lists();
  return found === null ? 'desktop' : tierFromMatches(found.map((list) => list.matches));
};

const ServedTierContext = createContext<ViewportTier>('desktop');

/** The tier the server drew this page for (servedTier). */
export const ServedTierProvider = ServedTierContext.Provider;

/**
 * The viewer's tier, following the window as it crosses a boundary. The server render and the
 * hydrating pass that must match it use the served tier; the window's own follows at once.
 */
export const useViewportTier = (): ViewportTier => {
  const served = useContext(ServedTierContext);
  return useSyncExternalStore(subscribe, snapshot, () => served);
};

/** Remembers whether the window is a phone's, for the next page load's first paint. */
export const useRememberTier = (tier: ViewportTier, hydrated: boolean): void => {
  useEffect(() => {
    if (hydrated) document.cookie = serializeTierCookie(tier);
  }, [tier, hydrated]);
};

/** Whether the viewport is a phone (under 600px). */
export const usePhone = (): boolean => useViewportTier() === 'phone';
