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

/** iPhones and iPods, the app's web view included: the only phones that never say they are saving data. */
export const isIosPhone = (userAgent: string): boolean => /iPhone|iPod/.test(userAgent);

const chatHasLoaded = (): boolean =>
  Object.values(useConversationMessagesStore.getState().byConversationId).some((entry) => entry.loadStatus === 'loaded');

/** Runs once a chat's messages are there to read. Returns the way to call it off. */
export const whenChatLoaded = (run: () => void): (() => void) => {
  if (chatHasLoaded()) {
    run();
    return () => {};
  }
  const stop = useConversationMessagesStore.subscribe(() => {
    if (!chatHasLoaded()) return;
    stop();
    run();
  });
  return stop;
};

/**
 * What a document page loads on demand, one after the other: its view, then the editor inside it.
 * The editor is over 300 KB compressed, so iOS, which cannot say it is saving data, gets the view alone.
 */
const loadDocumentPage = (ios: boolean): void => {
  void Promise.all([
    import('@/imago/retained/components/layout/middle-content/page-views/document/DocumentView'),
    ...(ios ? [] : [import('@/imago/retained/components/editors/RichEditor')]),
  ]).catch(() => { /* Only a head start: the page asks for them again when it opens. */ });
};

/**
 * Fetches a document page's code once the first screen has settled and the browser is idle, so the
 * first page opened waits for less of it. Never on a connection that is saving data; on iOS, only
 * after a chat can be read.
 */
export const useWarmDocumentEditor = (enabled: boolean, load: (ios: boolean) => void = loadDocumentPage): void => {
  useEffect(() => {
    if (!enabled || savesData((navigator as Navigator & { connection?: Connection }).connection)) return;
    const ios = isIosPhone(navigator.userAgent);
    let callOff = (): void => {};
    const settle = (): void => {
      const timer = window.setTimeout(() => { callOff = whenIdle(() => load(ios)); }, SETTLE_MS);
      callOff = () => window.clearTimeout(timer);
    };
    if (ios) {
      const stop = whenChatLoaded(settle);
      return () => { stop(); callOff(); };
    }
    settle();
    return () => callOff();
  }, [enabled, load]);
};
