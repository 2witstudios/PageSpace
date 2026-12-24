export interface Position {
  top?: number;
  left: number;
  width?: number;
  bottom?: number;
}

export interface TextareaPositionParams {
  element: HTMLTextAreaElement | HTMLInputElement;
  textBeforeCursor: string;
  preferredWidth?: number;
  /** Where to position the popup relative to the input: 'top' (above) or 'bottom' (below) */
  placement?: 'top' | 'bottom';
}

export interface RichlinePositionParams {
  element: HTMLElement;
  preferredWidth?: number;
}

export interface InlinePositionParams {
  element: HTMLElement;
  preferredWidth?: number;
}

/**
 * Get the effective viewport height, accounting for iOS keyboard.
 * Uses Visual Viewport API when available (modern browsers, iOS Safari).
 */
export function getViewportHeight(): number {
  return window.visualViewport?.height ?? window.innerHeight;
}

/**
 * The part of the screen the viewer can see, in layout-viewport coordinates: the ones
 * getBoundingClientRect reports and `position: fixed` is placed in.
 *
 * iOS Safari and the Capacitor iOS app never shrink the layout viewport for the on-screen
 * keyboard; only the visual viewport shrinks, and Safari may pan it down inside the layout one
 * (offsetTop). So the visible part runs from `top` to `top + height`, and a fixed `bottom` is
 * measured from `layoutHeight`, not from the visual viewport. visualViewport is the one source of
 * truth for the keyboard: nothing here adds a keyboard height on top of it.
 */
export interface VisibleViewport {
  readonly top: number;
  readonly height: number;
  readonly width: number;
  readonly layoutHeight: number;
}

export function getVisibleViewport(): VisibleViewport {
  const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
  const viewport = window.visualViewport;
  return viewport
    ? { top: viewport.offsetTop, height: viewport.height, width: viewport.width, layoutHeight }
    : { top: 0, height: window.innerHeight, width: window.innerWidth, layoutHeight };
}

/**
 * How tall a picker placed at `position` may grow and stay on the visible screen, 8px clear of its
 * edge: above its anchor, up to the top of what is visible; below it, down to the keyboard.
 */
export function pickerMaxHeight(position: Position, visible: VisibleViewport): number {
  const room =
    position.bottom !== undefined
      ? visible.layoutHeight - position.bottom - visible.top - 8
      : visible.top + visible.height - (position.top ?? 0) - 8;
  return Math.max(0, room);
}

export const positioningService = {
  calculateTextareaPosition: (
    params: TextareaPositionParams
  ): Position => {
    const { element, placement = 'top' } = params;
    const rect = element.getBoundingClientRect();

    if (placement === 'bottom') {
      // Position below the input (dropdown style for centered input)
      return {
        top: rect.bottom + 8,
        left: rect.left,
        width: rect.width,
      };
    }

    // Position above the input (default, for docked input at bottom of screen). A fixed `bottom`
    // is measured from the layout viewport's bottom, which the keyboard does not move.
    return {
      bottom: getVisibleViewport().layoutHeight - rect.top + 8,
      left: rect.left,
      width: rect.width,
    };
  },

  calculateRichlinePosition: (
    params: RichlinePositionParams
  ): Position => {
    const { element } = params;
    const rect = element.getBoundingClientRect();
    
    // Position above the richline editor with 8px gap
    const popupHeight = 240; // Max height for ~6 items
    
    return {
      top: rect.top - popupHeight - 8,
      left: rect.left,
      width: rect.width, // Use element width instead of preferredWidth
    };
  },

  calculateInlinePosition: (
    params: InlinePositionParams
  ): Position => {
    // Use browser's selection API for precise cursor positioning
    const selection = window.getSelection();
    const visible = getVisibleViewport();
    const viewportWidth = visible.width;

    if (!selection || selection.rangeCount === 0) {
      // Fallback to element positioning if no selection
      const { element } = params;
      const rect = element.getBoundingClientRect();
      return {
        top: rect.top + 30,
        left: rect.left + 20,
        width: 240,
      };
    }

    // Get exact cursor position from browser
    const range = selection.getRangeAt(0);
    const cursorRect = range.getBoundingClientRect();

    // Calculate popup dimensions
    const popupWidth = 240;
    const popupHeight = 240;
    const gap = 6;

    // Primary position: Below cursor
    let top = cursorRect.bottom + gap;
    let left = cursorRect.left;

    // Handle vertical overflow - position above if not enough space below. The visible screen
    // ends at the keyboard (visualViewport), which may be panned down inside the layout viewport.
    const visibleBottom = visible.top + visible.height;
    if (top + popupHeight > visibleBottom - 20) {
      top = cursorRect.top - popupHeight - gap;
    }

    // Handle horizontal overflow
    if (left + popupWidth > viewportWidth - 20) {
      left = viewportWidth - popupWidth - 20;
    }

    // Ensure popup doesn't go off edges
    left = Math.max(20, left);
    top = Math.max(visible.top + 20, top);

    return {
      top,
      left,
      width: popupWidth,
    };
  },
};
