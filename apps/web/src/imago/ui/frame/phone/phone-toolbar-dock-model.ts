/** The part of the visual viewport the dock reads: how tall it is, and how far the page scrolled it. */
export type VisualViewportBox = { readonly height: number; readonly offsetTop: number };

/**
 * How far the on-screen keyboard covers the layout viewport's bottom: a fixed element sits that
 * far up to stay on top of it. iOS Safari never shrinks the layout viewport for its keyboard, only
 * the visual one, and may scroll the visual one down inside it (offsetTop). No visual viewport
 * (an old browser) or no keyboard is 0.
 */
export const keyboardInset = (layoutHeight: number, viewport: VisualViewportBox | null): number =>
  viewport === null ? 0 : Math.max(0, Math.round(layoutHeight - viewport.height - viewport.offsetTop));

/** Where text is edited inside a page body: the rich editor's contenteditable, or Monaco. */
const EDITABLE = '[contenteditable]:not([contenteditable="false"]), .monaco-editor';

/**
 * Whether focus on `target` means the page is being edited: it is in the page body's editor, or on
 * the toolbar itself (a font menu's trigger).
 */
export const isEditingTarget = (target: EventTarget | null, body: Element | null, dock: Element | null): boolean => {
  if (!(target instanceof Element)) return false;
  if (dock?.contains(target) === true) return true;
  return body?.contains(target) === true && target.closest(EDITABLE) !== null;
};

/** A toolbar menu's own layer (Radix's poppers, listboxes, menus): focus there keeps the toolbar up. */
export const isToolbarLayer = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('[data-radix-popper-content-wrapper], [role="listbox"], [role="menu"]') !== null;
