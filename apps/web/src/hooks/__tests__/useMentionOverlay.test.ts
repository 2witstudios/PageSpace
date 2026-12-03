// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useMentionOverlay } from '../useMentionOverlay';

afterEach(() => vi.unstubAllGlobals());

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
    const textarea = document.createElement('textarea');
    const overlay = document.createElement('div');
    Object.defineProperties(textarea, {
      clientWidth: { get: () => width },
      clientHeight: { get: () => height },
      offsetWidth: { get: () => width + scrollbarWidth },
      offsetHeight: { get: () => height },
      getBoundingClientRect: {
        value: () => new DOMRect(0, 0, width + fractionalWidth + scrollbarWidth, height + fractionalHeight),
      },
    });
    const textareaRef = { current: textarea };
    let onResize = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) {
        onResize = callback;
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
    rerender();
    expectViewport();

    classes = 'sidebar';
    width = 290;
    rerender();
    expectViewport();

    width = 280;
    height = 180;
    fractionalWidth = -0.25;
    fractionalHeight = 0;
    scrollbarWidth = 17;
    textarea.scrollTop = 80;
    textarea.scrollLeft = -20;
    act(onResize);
    expectViewport();

    unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});
