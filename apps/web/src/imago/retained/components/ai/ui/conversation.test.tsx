// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, render } from '@testing-library/react';
import { HoldEnd } from './conversation';

const thread = vi.hoisted(() => ({
  scrollRef: { current: null as HTMLElement | null },
  state: { isAtBottom: true },
}));
vi.mock('use-stick-to-bottom', () => ({ StickToBottom: { Content: () => null }, useStickToBottomContext: () => thread }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Where a 2000px thread stands once its 500px scroller shrinks to 200px, from `scrollTop`. */
const afterShrinking = (scrollTop: number, isAtBottom: boolean): number => {
  let resize = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  let height = 500;
  const scroller = document.createElement('div');
  Object.defineProperty(scroller, 'clientHeight', { get: () => height });
  Object.defineProperty(scroller, 'scrollHeight', { value: 2000 });
  scroller.scrollTop = scrollTop;
  thread.scrollRef.current = scroller;
  thread.state.isAtBottom = isAtBottom;
  const { unmount } = render(<HoldEnd />);
  height = 200;
  resize();
  unmount();
  return scroller.scrollTop;
};

describe('HoldEnd', () => {
  test('the thread gets shorter, as when the keyboard opens', () => {
    assert({
      given: 'a reader at the end of the thread, and one who is not',
      should: 'keep the end in sight for the first and leave the second where it is',
      actual: [afterShrinking(1500, true), afterShrinking(400, false)],
      expected: [2000, 400],
    });
  });
});
