import { useEffect } from 'react';

/** The part of the Navigation API used here; older WebViews have none. */
type EntryChange = Event & { readonly navigationType: string | null; readonly from: { readonly index: number } };
type Entries = EventTarget & { readonly currentEntry: { readonly index: number } | null };

const entries = (): Entries | undefined => (window as Window & { readonly navigation?: Entries }).navigation;

/** Long enough for a step within the page; after it, a pop is the viewer's again. */
const RETURN_MS = 1000;

/** The open sidebar's answer to a pop; whether it took it. */
let closer: (() => boolean) | null = null;
/** Running while the next pop is our own step back to where the viewer was. */
let returning: number | null = null;

const onPop = (event: PopStateEvent): void => {
  if (returning !== null) {
    event.stopImmediatePropagation();
    endReturn();
  } else if (closer?.() === true) {
    event.stopImmediatePropagation();
  }
};

/** instrumentation-client.ts calls this ahead of the router; it is there only while needed. */
const listen = (): void => {
  if (closer !== null || returning !== null) window.imagoBeforePop = onPop;
  else delete window.imagoBeforePop;
};

const endReturn = (): void => {
  if (returning !== null) window.clearTimeout(returning);
  returning = null;
  listen();
};

/**
 * While mounted, Back or Forward only calls `onBack`: the address stays, and so does a navigation
 * on its way. The router drops one at any pop it hears, so the pop is kept from it and history is
 * stepped back to where it was.
 */
export function useBackCloses(onBack: () => void): void {
  useEffect(() => {
    const navigation = entries();
    // Without the Navigation API a pop has no direction: it is taken for Back.
    let steps = 1;
    const onChange = (event: Event) => {
      const { navigationType, from } = event as EntryChange;
      steps = navigationType === 'traverse' ? from.index - (navigation?.currentEntry?.index ?? from.index) : 0;
    };
    const close = () => {
      // A link to a place on this page pops too, and goes nowhere.
      if (steps === 0) return false;
      returning = window.setTimeout(endReturn, RETURN_MS);
      window.history.go(steps);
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
