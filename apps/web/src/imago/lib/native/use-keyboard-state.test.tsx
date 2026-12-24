// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { useMobileKeyboard, getKeyboardHeight, isKeyboardOpen } from '@/imago/retained/hooks/useMobileKeyboard';
import { useEnterToSend } from '@/imago/retained/hooks/useEnterToSend';

/** iOS Safari's model: only the visual viewport shrinks. The app's is keyboard-viewport.test.tsx. */
const viewport = { height: 1024, offsetTop: 0, scale: 1, listeners: [] as (() => void)[] };
const setKeyboard = (covered: number) =>
  act(() => {
    viewport.height = 1024 - covered;
    viewport.listeners.forEach((listener) => listener());
  });

beforeEach(() => {
  viewport.height = 1024;
  viewport.offsetTop = 0;
  viewport.scale = 1;
  viewport.listeners = [];
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      get height() {
        return viewport.height;
      },
      get offsetTop() {
        return viewport.offsetTop;
      },
      get scale() {
        return viewport.scale;
      },
      addEventListener: (_type: string, listener: () => void) => viewport.listeners.push(listener),
      removeEventListener: (_type: string, listener: () => void) => {
        viewport.listeners = viewport.listeners.filter((entry) => entry !== listener);
      },
    },
  });
  Object.defineProperty(document.documentElement, 'clientHeight', { value: 1024, configurable: true });
});

afterEach(() => {
  cleanup();
  // @ts-expect-error jsdom has no visualViewport of its own
  delete window.visualViewport;
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
  vi.unstubAllGlobals();
});

describe('the retained keyboard readers in Imago', () => {
  test('useMobileKeyboard follows the on-screen keyboard', () => {
    const { result } = renderHook(() => useMobileKeyboard());
    const closed = [result.current.isOpen, result.current.height];
    setKeyboard(320);
    const open = [result.current.isOpen, result.current.height, isKeyboardOpen(), getKeyboardHeight()];
    setKeyboard(0);
    assert({
      given: 'iOS’s keyboard opening over 320px and closing again (Imago never mounts classic’s Capacitor Keyboard listener)',
      should: 'read open at 320px from visualViewport, then closed, in the hook and the synchronous readers',
      actual: [closed, open, [result.current.isOpen, result.current.height]],
      expected: [[false, 0], [true, 320, true, 320], [false, 0]],
    });
  });

  test('scrollInputIntoView moves an input clear of the open keyboard', () => {
    const { result } = renderHook(() => useMobileKeyboard());
    const input = document.createElement('input');
    input.scrollIntoView = vi.fn();
    act(() => result.current.scrollInputIntoView(input));
    const whileClosed = vi.mocked(input.scrollIntoView).mock.calls.length;
    setKeyboard(320);
    act(() => result.current.scrollInputIntoView(input));
    assert({
      given: 'an input with the keyboard down, then up',
      should: 'scroll it into view only while the keyboard covers part of the screen',
      actual: [whileClosed, vi.mocked(input.scrollIntoView).mock.calls],
      expected: [0, [[{ behavior: 'smooth', block: 'center' }]]],
    });
  });

  test('no listener stays on visualViewport once nothing reads it', () => {
    const view = render(<Probe />);
    const mounted = viewport.listeners.length > 0;
    view.unmount();
    assert({
      given: 'the last reader unmounting',
      should: 'leave visualViewport with no listeners',
      actual: [mounted, viewport.listeners.length],
      expected: [true, 0],
    });
  });

  test('Enter on the native iPad’s on-screen keyboard inserts a newline', () => {
    vi.stubGlobal('screen', { width: 1024, height: 1366 });
    (window as Window & { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    const { result } = renderHook(() => useEnterToSend());
    const external = result.current;
    act(() => {
      window.dispatchEvent(Object.assign(new Event('keyboardWillShow'), { keyboardHeight: 360 }));
    });
    assert({
      given: 'the iOS app on an iPad, first with only a hardware keyboard, then with the 360px on-screen keyboard up',
      should: 'send on Enter with the hardware keyboard and insert a newline with the on-screen one',
      actual: [external, result.current],
      expected: [true, false],
    });
  });
});

function Probe() {
  useMobileKeyboard();
  return null;
}
