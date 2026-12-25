import { useEffect } from 'react';

/** The part of the Navigation API used here; older WebViews have none. */
type EntryChange = Event & { readonly navigationType: string | null; readonly from: { readonly index: number } };
type Entries = EventTarget & { readonly currentEntry: { readonly index: number } | null };

const entries = (): Entries | undefined => (window as Window & { readonly navigation?: Entries }).navigation;

declare global {
  interface Window {
    /** Called at a pop before the router hears it (apps/web/instrumentation-client.ts). */
    imagoBeforePop?: (event: PopStateEvent) => void;
  }
}

/** Long enough for a step within the page; after it, a pop is the viewer's again. */
const RETURN_MS = 1000;

/** Our own step back to where the viewer was, on its way. */
type Return = {
  /** The entry to end on; undefined without the Navigation API, where the next pop is taken for it. */
  readonly home: number | undefined;
  readonly step: number;
  /** The entry before the next pop. */
  readonly at: number | undefined;
  readonly timer: number;
};

/** The open sidebar's answer to a pop; whether it took it. */
let closer: (() => boolean) | null = null;
let returning: Return | null = null;

const indexNow = (): number | undefined => entries()?.currentEntry?.index;

const onPop = (event: PopStateEvent): void => {
  if (returning !== null) {
    event.stopImmediatePropagation();
    const { home, step, at } = returning;
    const now = indexNow();
    if (home === undefined || now === undefined || at === undefined || now === home) return endReturn();
    // Another Back landed first: our step is still to come, and will fall short by as much.
    if (now - at === step) stepBy(home - now, home);
    else returning = { ...returning, at: now };
  } else if (closer?.() === true) {
    event.stopImmediatePropagation();
  }
};

/** instrumentation-client.ts calls this ahead of the router; it is there only while needed. */
const listen = (): void => {
  if (closer !== null || returning !== null) window.imagoBeforePop = onPop;
  else delete window.imagoBeforePop;
};

/** A page opened meanwhile dropped the entry our step was for: it lands nowhere. */
const onOpened = (event: Event): void => {
  if ((event as EntryChange).navigationType === 'push') endReturn();
};

const endReturn = (): void => {
  if (returning !== null) window.clearTimeout(returning.timer);
  returning = null;
  entries()?.removeEventListener('currententrychange', onOpened);
  listen();
};

const stepBy = (step: number, home: number | undefined): void => {
  if (returning !== null) window.clearTimeout(returning.timer);
  returning = { home, step, at: indexNow(), timer: window.setTimeout(endReturn, RETURN_MS) };
  entries()?.addEventListener('currententrychange', onOpened);
  window.history.go(step);
};

/**
 * While mounted, Back or Forward only calls `onBack`: the address stays, and so does a navigation
 * on its way. The router drops one at any pop it hears, so the pop is kept from it and history is
 * stepped back to where it was.
 */
export function useBackCloses(onBack: () => void): void {
  useEffect(() => {
    const navigation = entries();
    // Without the Navigation API a pop has no direction: it is taken for Back, so there a Forward
    // moves the address one entry on, unseen by the router.
    let steps = 1;
    const onChange = (event: Event) => {
      const { navigationType, from } = event as EntryChange;
      steps = navigationType === 'traverse' ? from.index - (navigation?.currentEntry?.index ?? from.index) : 0;
    };
    const close = () => {
      // A link to a place on this page pops too, and goes nowhere.
      if (steps === 0) return false;
      const now = indexNow();
      stepBy(steps, now === undefined ? undefined : now + steps);
      onBack();
      return true;
    };
    closer = close;
    listen();
    navigation?.addEventListener('currententrychange', onChange);
    return () => {
      navigation?.removeEventListener('currententrychange', onChange);
      if (closer === close) closer = null;
      listen();
    };
  }, [onBack]);
}
