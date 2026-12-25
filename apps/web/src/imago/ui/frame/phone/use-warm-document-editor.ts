'use client';

import { useEffect } from 'react';
import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';

/** Long enough for the first screen's own requests to have gone out. */
const SETTLE_MS = 2500;
/** Safari has no requestIdleCallback: there, a timer that fires on time means nothing else is running. */
const CHECK_MS = 250;
const LATE_MS = 50;

type Connection = { readonly saveData?: boolean; readonly effectiveType?: string };

/** Whether this connection should fetch only what was asked for. Safari never says, so it reads as no. */
export const savesData = (connection: Connection | undefined): boolean =>
  connection?.saveData === true || /[23]g$/.test(connection?.effectiveType ?? '');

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

const chatIsLoading = (): boolean =>
  Object.values(useConversationMessagesStore.getState().byConversationId).some((entry) => entry.loadStatus === 'loading');

/** Runs once no chat is waiting for its messages. Returns the way to call it off. */
export const whenNoChatLoads = (run: () => void): (() => void) => {
  if (!chatIsLoading()) {
    run();
    return () => {};
  }
  const stop = useConversationMessagesStore.subscribe(() => {
    if (chatIsLoading()) return;
    stop();
    run();
  });
  return stop;
};

/** What a document page needs before its text can be read: its view, and the editor that draws the text. */
const loadDocumentPage = (): void => {
  void Promise.all([
    import('@/imago/retained/components/layout/middle-content/page-views/document/DocumentView'),
    import('@/imago/retained/components/editors/RichEditor'),
  ]).catch(() => { /* Only a head start: the page asks for them again when it opens. */ });
};

/**
 * Fetches a document page's code once the first screen has settled, no chat is loading and the
 * browser is idle, so the first page opened need not wait for it. Never on a connection that is
 * saving data, nor on 2G or 3G.
 */
export const useWarmDocumentEditor = (enabled: boolean, load: () => void = loadDocumentPage): void => {
  useEffect(() => {
    if (!enabled || savesData((navigator as Navigator & { connection?: Connection }).connection)) return;
    let callOff = (): void => {};
    const timer = window.setTimeout(() => {
      const stop = whenNoChatLoads(() => { callOff = whenIdle(load); });
      if (chatIsLoading()) callOff = stop;
    }, SETTLE_MS);
    return () => { window.clearTimeout(timer); callOff(); };
  }, [enabled, load]);
};
