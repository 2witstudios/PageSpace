// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, render } from '@testing-library/react';
import { HoldEnd } from './conversation';

const thread = vi.hoisted(() => ({ scrollRef: { current: null as HTMLElement | null } }));
vi.mock('use-stick-to-bottom', () => ({ StickToBottom: { Content: () => null }, useStickToBottomContext: () => thread }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A 2000px thread read from `scrollTop` in a scroller that becomes each of `heights` in turn, clamped as a browser clamps. */
const positions = (scrollTop: number, heights: readonly number[]): number[] => {
  let resize = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  let height = 500;
  let top = scrollTop;
  const scroller = document.createElement('div');
  const clamp = (value: number) => Math.min(value, 2000 - height);
  Object.defineProperty(scroller, 'clientHeight', { get: () => height });
  Object.defineProperty(scroller, 'scrollHeight', { value: 2000 });
  Object.defineProperty(scroller, 'scrollTop', { get: () => top, set: (value: number) => { top = clamp(value); } });
  thread.scrollRef.current = scroller;
  const { unmount } = render(<HoldEnd />);
  const seen = heights.map((next) => {
    height = next;
    top = clamp(top);
    scroller.dispatchEvent(new Event('scroll'));
    // The box moves on before the observer hears of it, as it does while the keyboard slides.
    height -= 10;
    resize();
    scroller.dispatchEvent(new Event('scroll'));
    return top;
  });
  unmount();
  return seen;
};

describe('HoldEnd', () => {
  test('the thread changes height, as the keyboard opens and closes', () => {
    assert({
      given: 'a reader at the end of the thread and one who is not, through a keyboard opening, closing and opening again',
      should: 'keep the end in sight for the first and leave the second where it is',
      actual: [positions(1500, [534, 200, 500, 200]), positions(400, [534, 200, 500, 200])],
      expected: [[1476, 1810, 1510, 1810], [400, 400, 400, 400]],
    });
  });
});
