/*
 * Next runs this file on every page, before its router starts: keep it to this one listener.
 *
 * The router drops a navigation on its way at any popstate it hears, and a browser calls window's
 * popstate listeners in the order they were added. This one is first, for Imago's phone sidebar:
 * while that is open it sets the function below, to close on Back and lose nothing. Otherwise the
 * function is not there and the listener does nothing.
 */
declare global {
  interface Window {
    imagoBeforePop?: (event: PopStateEvent) => void;
  }
}

window.addEventListener('popstate', (event) => window.imagoBeforePop?.(event));

export {};
