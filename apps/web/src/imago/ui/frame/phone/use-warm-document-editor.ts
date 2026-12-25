'use client';

import { useEffect } from 'react';
import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';

/** Long enough for the first screen's own requests to have gone out. */
const SETTLE_MS = 2500;
/** How much longer to wait for a chat to turn up: its conversation list can be slow to arrive. */
const NO_CHAT_MS = 10_000;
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

/** Whether a chat is waiting for its messages, or has not started to: its conversation is not known yet. */
const chatPhase = (): 'none' | 'loading' | 'settled' => {
  const entries = Object.values(useConversationMessagesStore.getState().byConversationId);
  if (entries.length === 0) return 'none';
  return entries.some((entry) => entry.loadStatus === 'loading') ? 'loading' : 'settled';
};

/**
 * Runs once the first chat has its messages. A new chat has none to load, so with no chat in
 * sight it waits NO_CHAT_MS and no longer. Returns the way to call it off.
 */
export const whenChatSettled = (run: () => void): (() => void) => {
  let waited = false;
  let done = false;
  const callOff = (): void => {
    done = true;
    window.clearTimeout(timer);
    stop();
  };
  const look = (): void => {
    const phase = chatPhase();
    if (done || phase === 'loading' || (phase === 'none' && !waited)) return;
    callOff();
    run();
  };
  const timer = window.setTimeout(() => { waited = true; look(); }, NO_CHAT_MS);
  const stop = useConversationMessagesStore.subscribe(look);
  look();
  return callOff;
};

/** What a document page needs before its text can be read: its view, and the editor that draws the text. */
const loadDocumentPage = (): void => {
  void Promise.all([
    import('@/imago/retained/components/layout/middle-content/page-views/document/DocumentView'),
    import('@/imago/retained/components/editors/RichEditor'),
  ]).catch(() => { /* Only a head start: the page asks for them again when it opens. */ });
};

/**
 * Fetches a document page's code once the first screen and its chat have settled and the
 * browser is idle, so the first page opened need not wait for it. Never on a connection that is
 * saving data, nor on 2G or 3G.
 */
export const useWarmDocumentEditor = (enabled: boolean, load: () => void = loadDocumentPage): void => {
  useEffect(() => {
    if (!enabled || savesData((navigator as Navigator & { connection?: Connection }).connection)) return;
    let callOff = (): void => {};
    const timer = window.setTimeout(() => {
      let settled = false;
      const stop = whenChatSettled(() => { settled = true; callOff = whenIdle(load); });
      if (!settled) callOff = stop;
    }, SETTLE_MS);
    return () => { window.clearTimeout(timer); callOff(); };
  }, [enabled, load]);
};
