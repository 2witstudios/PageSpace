/**
 * The CSS the desktop shell injects into every page. Kept free of Electron imports so the
 * selectors can be unit-tested.
 *
 * Imago marks its shell root with `data-desktop-frame` when it runs under Electron. That
 * root uses explicit drag regions and a 44px macOS spine inset, so the
 * hiddenInset traffic lights (16,16) sit above the drive tile.
 */

export const DESKTOP_FRAME_ATTRIBUTE = 'data-desktop-frame';
export const DESKTOP_DRAG_ATTRIBUTE = 'data-desktop-drag';

const FRAME = `[${DESKTOP_FRAME_ATTRIBUTE}]`;
const WIDE_FRAME = `${FRAME}:not([data-tier="phone"])`;
const DRAG = `[${DESKTOP_DRAG_ATTRIBUTE}]`;

export const CLASSIC_CHROME_SELECTOR = [
  'header:not(aside *):not([class*="sidebar"]):not([class*="breadcrumb"])',
  'nav:not(aside *):not([class*="sidebar"]):not([class*="breadcrumb"])',
  '[role="banner"]:not(aside *):not([class*="sidebar"]):not([class*="breadcrumb"])',
  '.navbar:not([class*="sidebar"]):not([class*="breadcrumb"])',
  '.header:not([class*="sidebar"]):not([class*="breadcrumb"])',
].map((selector) => `${selector}:not(${FRAME} *)`).join(',\n    ');

/** Classic's generic chrome and macOS traffic-light padding. Imago marks its own chrome. */
function genericChromeCss(isMacOS: boolean): string {
  const dragRule = `
    ${CLASSIC_CHROME_SELECTOR} {
      -webkit-app-region: drag;
    }
  `;
  if (!isMacOS) return dragRule;
  const paddingRule = `
    ${CLASSIC_CHROME_SELECTOR} {
      padding-left: 80px !important;
    }
  `;
  return dragRule + paddingRule;
}

/** Imago's own frame: the spine inset, and drag regions on its empty chrome. */
function imagoFrameCss(isMacOS: boolean): string {
  const macChrome = isMacOS
    ? `
    ${WIDE_FRAME} nav[aria-label="Sections"] {
      padding-top: 44px !important;
    }

    ${WIDE_FRAME} [data-desktop-mac-drag] {
      align-self: stretch;
      -webkit-app-region: drag;
    }
  `
    : '';
  return `${macChrome}
    ${WIDE_FRAME} ${DRAG} {
      -webkit-app-region: drag;
    }

    ${FRAME} [role="tab"],
    ${FRAME} [role="tab"] *,
    ${FRAME} [data-tab-path],
    ${FRAME} [data-tab-path] * {
      -webkit-app-region: no-drag;
    }
  `;
}

export function buildDesktopCss(isMacOS: boolean): string {
  return `
    ${genericChromeCss(isMacOS)}

    header a, header button, header input, header select, header textarea,
    nav a, nav button, nav input, nav select, nav textarea,
    [role="banner"] a, [role="banner"] button, [role="banner"] input,
    .navbar a, .navbar button, .navbar input, .navbar select,
    .header a, .header button, .header input, .header select {
      -webkit-app-region: no-drag;
    }

    [role="menu"], [role="dialog"], [role="listbox"],
    .dropdown, .menu, .popover, .modal {
      -webkit-app-region: no-drag;
    }

    button, a, input, select, textarea, [role="button"] {
      -webkit-app-region: no-drag;
    }

    ${imagoFrameCss(isMacOS)}
  `;
}
