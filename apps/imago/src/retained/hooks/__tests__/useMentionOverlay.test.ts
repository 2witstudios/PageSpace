// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useMentionOverlay } from '../useMentionOverlay';

afterEach(() => {
  document.querySelector('[data-test-textarea]')?.remove();
  vi.unstubAllGlobals();
});

describe('useMentionOverlay', () => {
  it('tracks the textarea viewport on mount, scroll, text and class changes, and resize', () => {
    let text = 'hello';
    let classes = 'main';
    let hasTokens = false;
    let width = 300;
    let height = 36;
    let fractionalWidth = 0.25;
    let fractionalHeight = 0.5;
    let scrollbarWidth = 0;
    let scrollbarHeight = 0;
    let scale = 1;
    const textarea = document.createElement('textarea');
    textarea.dataset.testTextarea = '';
    document.body.append(textarea);
    const overlay = document.createElement('div');
    textarea.style.padding = '8px 10px';
    const sizeTextarea = () => {
      textarea.style.width = `${width + fractionalWidth + scrollbarWidth}px`;
      textarea.style.height = `${height + fractionalHeight + scrollbarHeight}px`;
    };
    sizeTextarea();
    Object.defineProperties(textarea, {
      clientWidth: { get: () => width },
      clientHeight: { get: () => height },
      offsetWidth: { get: () => width + scrollbarWidth },
      offsetHeight: { get: () => height + scrollbarHeight },
      getBoundingClientRect: {
        value: () => new DOMRect(
          0, 0,
          (width + fractionalWidth + scrollbarWidth) * scale,
          (height + fractionalHeight + scrollbarHeight) * scale
        ),
      },
    });
    const textareaRef = { current: textarea };
    let onResize: (contentRect: DOMRectReadOnly) => void = () => {};
    const notifyResize = () =>
      act(() => onResize(new DOMRect(10, 8, width + fractionalWidth - 20, height + fractionalHeight - 16)));
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: (entries: Pick<ResizeObserverEntry, 'contentRect'>[]) => void) {
        onResize = (contentRect) => callback([{ contentRect }]);
      }
      observe = vi.fn();
      disconnect = disconnect;
    });

    const { result, rerender, unmount } = renderHook(() => {
      const result = useMentionOverlay(textareaRef, hasTokens, text, classes);
      result.overlayRef.current = hasTokens ? overlay : null;
      return result;
    });
    const expectViewport = () => {
      expect(overlay.style.width).toBe(`${width + fractionalWidth}px`);
      expect(overlay.style.height).toBe(`${height + fractionalHeight}px`);
      expect(overlay.scrollTop).toBe(textarea.scrollTop);
      expect(overlay.scrollLeft).toBe(textarea.scrollLeft);
    };

    expect(result.current.overlayRef.current).toBeNull();
    textarea.scrollTop = 20;
    textarea.scrollLeft = -5;
    hasTokens = true;
    rerender();
    expectViewport();

    textarea.scrollTop = 50;
    textarea.scrollLeft = -15;
    act(result.current.handleScroll);
    expectViewport();

    text += '\n';
    height = 192;
    textarea.scrollTop = 100;
    textarea.scrollLeft = -25;
    sizeTextarea();
    rerender();
    notifyResize();
    expectViewport();

    classes = 'sidebar';
    width = 290;
    sizeTextarea();
    rerender();
    notifyResize();
    expectViewport();

    width = 280;
    height = 180;
    fractionalWidth = -0.25;
    fractionalHeight = 0;
    scrollbarWidth = 17;
    scrollbarHeight = 17;
    scale = 0.8;
    sizeTextarea();
    textarea.scrollTop = 80;
    textarea.scrollLeft = -20;
    notifyResize();
    expectViewport();

    // A text change with no resize keeps the precise observer measurement.
    textarea.style.width = '296.7px';
    text += 'continued';
    rerender();
    expectViewport();

    textarea.scrollTop += 1;
    act(result.current.handleScroll);
    expectViewport();

    unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});
