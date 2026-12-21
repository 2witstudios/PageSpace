// jsdom has no PointerEvent, so testing-library's pointer events arrive as plain Events without a
// pointerType. Importing this (in a jsdom test) installs a MouseEvent that carries one.

type PointerInit = MouseEventInit & { readonly pointerType?: string; readonly pointerId?: number };

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class PointerEventShim extends MouseEvent {
    readonly pointerType: string;
    readonly pointerId: number;
    constructor(type: string, init: PointerInit = {}) {
      super(type, init);
      this.pointerType = init.pointerType ?? 'mouse';
      this.pointerId = init.pointerId ?? 1;
    }
  }
  (window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventShim;
}

export {};
