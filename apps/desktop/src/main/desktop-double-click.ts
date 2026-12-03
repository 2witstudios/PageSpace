import { CLASSIC_CHROME_SELECTOR, DESKTOP_FRAME_ATTRIBUTE } from './desktop-css';

/** Imago's explicit drag regions rely on the native window's hit testing. */
export const desktopDoubleClickScript = `
  (function() {
    if (window.__pagespaceDoubleClickHandlerInstalled) return;
    window.__pagespaceDoubleClickHandlerInstalled = true;

    document.addEventListener('dblclick', function(event) {
      const target = event.target;
      if (!(target instanceof Element) || target.closest('[${DESKTOP_FRAME_ATTRIBUTE}]')) return;
      if (target.closest('a, button, input, select, textarea, [role="button"]')) return;
      if (target.closest(${JSON.stringify(CLASSIC_CHROME_SELECTOR)})) window.electron?.window?.toggleMaximize();
    });
  })();
`;
