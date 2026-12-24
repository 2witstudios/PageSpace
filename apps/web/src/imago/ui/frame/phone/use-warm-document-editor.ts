'use client';

import { useEffect } from 'react';

/** Long enough for the first screen's own requests to have gone out. */
const SETTLE_MS = 2500;
/** Safari has no requestIdleCallback: there, a timer that fires on time means nothing else is running. */
const CHECK_MS = 250;
const LATE_MS = 50;

type Connection = { readonly saveData?: boolean; readonly effectiveType?: string };

/** Whether this connection should fetch only what was asked for. Safari never says, so it reads as no. */
export const savesData = (connection: Connection | undefined): boolean =>
  connection?.saveData === true || /2g$/.test(connection?.effectiveType ?? '');

/** Runs once when the browser is idle. Returns the way to call it off. */
export const whenIdle = (run: () => void): (() => void) => {
  if (typeof window.requestIdleCallback === 'function') {
    const idle = window.requestIdleCallback(run);
    return () => window.cancelIdleCallback(idle);
  }
  let timer: number;
  const check = (): void => {
    const asked = performance.now();
    timer = window.setTimeout(() => {
      if (performance.now() - asked - CHECK_MS < LATE_MS) run();
      else check();
    }, CHECK_MS);
  };
  check();
  return () => window.clearTimeout(timer);
};

/** What a document page loads on demand, one after the other: its view, then the editor inside it. */
const loadDocumentEditor = (): void => {
  void Promise.all([
    import('@/imago/retained/components/layout/middle-content/page-views/document/DocumentView'),
    import('@/imago/retained/components/editors/RichEditor'),
  ]).catch(() => { /* Only a head start: the page asks for them again when it opens. */ });
};

/**
 * Fetches the document editor's code once the first screen has settled and the browser is idle, so
 * the first page opened does not wait for it. Never on a connection that is saving data.
 */
export const useWarmDocumentEditor = (enabled: boolean, load: () => void = loadDocumentEditor): void => {
  useEffect(() => {
    if (!enabled || savesData((navigator as Navigator & { connection?: Connection }).connection)) return;
    let callOff = (): void => {};
    const timer = window.setTimeout(() => { callOff = whenIdle(load); }, SETTLE_MS);
    return () => {
      window.clearTimeout(timer);
      callOff();
    };
  }, [enabled, load]);
};
