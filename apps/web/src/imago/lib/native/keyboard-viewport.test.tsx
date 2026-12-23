// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useMobileKeyboard } from '@/imago/retained/hooks/useMobileKeyboard';
import { useEnterToSend } from '@/imago/retained/hooks/useEnterToSend';
import { getVisibleViewport } from '@/imago/retained/services/positioningService';
import { useKeyboardFrame } from '@/imago/ui/frame/viewport/use-keyboard-frame';
import { clipToKeyboard, KEYBOARD_MOVE_MS } from './keyboard-viewport';

/** The iPhone the app was checked on: 440 × 956, a 345px keyboard, and a visualViewport that never moves for it. */
const phone = { width: 440, height: 956 };
const size = { ...phone };
const viewport = { height: phone.height, offsetTop: 0, scale: 1, width: phone.width, listeners: [] as (() => void)[] };

const setSize = (width: number, height: number) => {
  Object.assign(size, { width, height });
  Object.assign(viewport, { width, height });
};
const inApp = (platform: 'ios' | 'android') => {
  (window as Window & { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, getPlatform: () => platform };
};
/** An event as Capacitor's native bridge fires it on window: a plain Event with the payload copied on. */
const plugin = (name: string, keyboardHeight?: number) =>
  act(() => {
    window.dispatchEvent(Object.assign(new Event(name), keyboardHeight === undefined ? {} : { keyboardHeight }));
  });
const viewportChanged = () => act(() => viewport.listeners.forEach((listener) => listener()));
const rootVar = (name: string) => document.documentElement.style.getPropertyValue(name);

beforeEach(() => {
  setSize(phone.width, phone.height);
  viewport.offsetTop = 0;
  viewport.listeners = [];
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      get height() { return viewport.height; },
      get offsetTop() { return viewport.offsetTop; },
      get scale() { return viewport.scale; },
      get width() { return viewport.width; },
      addEventListener: (_type: string, listener: () => void) => viewport.listeners.push(listener),
      removeEventListener: (_type: string, listener: () => void) => {
        viewport.listeners = viewport.listeners.filter((entry) => entry !== listener);
      },
    },
  });
  Object.defineProperty(document.documentElement, 'clientHeight', { get: () => size.height, configurable: true });
  Object.defineProperty(window, 'innerWidth', { get: () => size.width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { get: () => size.height, configurable: true });
  vi.stubGlobal('screen', phone);
});

afterEach(() => {
  cleanup();
  // @ts-expect-error jsdom has no visualViewport of its own
  delete window.visualViewport;
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('clipToKeyboard()', () => {
  test('one keyboard, told twice', () => {
    assert({
      given: 'a 956px screen and a 345px keyboard: visualViewport unmoved, already shrunk by it, panned 40px, and absent',
      should: 'end the visible part at the keyboard each time, never taking it off twice',
      actual: [
        clipToKeyboard(956, { height: 956, offsetTop: 0 }, 345),
        clipToKeyboard(956, { height: 611, offsetTop: 0 }, 345),
        clipToKeyboard(956, { height: 611, offsetTop: 40 }, 345),
        clipToKeyboard(956, null, 345),
      ].map((box) => [box?.offsetTop, box?.height]),
      expected: [[0, 611], [0, 611], [40, 571], [0, 611]],
    });
  });

  test('an iPad’s shortcut bar', () => {
    assert({
      given: 'the 55px bar an iPad shows over a hardware keyboard, and no keyboard',
      should: 'leave the visible box as it is',
      actual: [clipToKeyboard(1366, { height: 1366, offsetTop: 0 }, 55)?.height, clipToKeyboard(1366, null, 0)],
      expected: [1366, null],
    });
  });
});

describe('the keyboard in the iOS app', () => {
  test('every reader follows the plugin', () => {
    inApp('ios');
    const { result } = renderHook(() => ({ frame: useKeyboardFrame(), keyboard: useMobileKeyboard() }));
    const read = () => [
      result.current.frame,
      result.current.keyboard.isOpen,
      result.current.keyboard.height,
      getVisibleViewport().height,
      rootVar('--keyboard-inset'),
      rootVar('--visual-viewport-height'),
      document.documentElement.hasAttribute('data-keyboard'),
    ];
    const before = read();
    plugin('keyboardWillShow', 345);
    const open = read();
    plugin('keyboardDidShow', 345);
    plugin('keyboardWillHide');
    assert({
      given: 'keyboardWillShow at 345px and keyboardWillHide, with visualViewport still at 956px',
      should: 'size the frame, the keyboard state, the pickers’ visible screen and the overlays’ root values to the 611px left, then let go',
      actual: { before, open, after: read() },
      expected: {
        before: [null, false, 0, 956, '', '', false],
        open: [{ top: 0, height: 611 }, true, 345, 611, '345px', '611px', true],
        after: [null, false, 0, 956, '', '', false],
      },
    });
  });

  test('the frame and the root’s marks in one paint', () => {
    inApp('ios');
    const { result } = renderHook(() => useKeyboardFrame());
    // Fired outside act, as the native bridge does: whatever React puts off has not happened yet.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    window.dispatchEvent(Object.assign(new Event('keyboardWillShow'), { keyboardHeight: 345 }));
    const actual = [document.documentElement.hasAttribute('data-keyboard'), result.current];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    assert({
      given: 'the keyboard starting to open',
      should: 'have resized the frame by the time the event returns, as the root’s marks are',
      actual,
      expected: [true, { top: 0, height: 611 }],
    });
  });

  test('the keyboard changes height', () => {
    inApp('ios');
    const { result } = renderHook(() => useKeyboardFrame());
    const heights = [345, 301, 345].map((height) => {
      plugin('keyboardWillShow', height);
      return result.current?.height;
    });
    assert({
      given: 'the suggestions bar going and coming back while the keyboard is up',
      should: 'follow each height',
      actual: heights,
      expected: [611, 655, 611],
    });
  });

  test('visualViewport shrinking too', () => {
    inApp('ios');
    const { result } = renderHook(() => useKeyboardFrame());
    plugin('keyboardWillShow', 345);
    viewport.height = 611;
    viewportChanged();
    assert({
      given: 'a WebKit that also takes the 345px keyboard off visualViewport',
      should: 'count the keyboard once',
      actual: result.current,
      expected: { top: 0, height: 611 },
    });
  });

  test('rotation', () => {
    inApp('ios');
    const { result } = renderHook(() => useKeyboardFrame());
    plugin('keyboardWillShow', 345);
    setSize(phone.height, phone.width);
    viewportChanged();
    plugin('keyboardWillShow', 219);
    const landscape = result.current;
    plugin('keyboardWillHide');
    setSize(phone.width, phone.height);
    viewportChanged();
    assert({
      given: 'the phone turned on its side with the keyboard up, then the keyboard dismissed and the phone turned back',
      should: 'fit the 221px left in landscape, then fill the screen',
      actual: [landscape, result.current],
      expected: [{ top: 0, height: 221 }, null],
    });
  });

  test('an iPad repeating a stale height', () => {
    inApp('ios');
    vi.stubGlobal('screen', { width: 1024, height: 1366 });
    setSize(1024, 1366);
    const { result } = renderHook(() => useKeyboardFrame());
    plugin('keyboardWillShow', 399);
    setSize(1366, 1024);
    viewportChanged();
    plugin('keyboardWillShow', 399);
    plugin('keyboardDidShow', 498);
    const full = result.current;
    // Split View: the plugin works out how much of this window is covered; the screen's height is not that.
    setSize(678, 900);
    viewportChanged();
    plugin('keyboardWillShow', 380);
    plugin('keyboardDidShow', 498);
    assert({
      given: 'the iPad plugin’s cached keyboardWillShow height after a rotation, then the app in a smaller window',
      should: 'take keyboardDidShow’s true height when the app fills the screen, and keep the window’s own when it does not',
      actual: [full, result.current],
      expected: [{ top: 0, height: 526 }, { top: 0, height: 520 }],
    });
  });

  test('back from the background', () => {
    inApp('ios');
    const { result } = renderHook(() => useKeyboardFrame());
    const field = document.body.appendChild(document.createElement('textarea'));
    field.focus();
    plugin('keyboardWillShow', 345);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    const typing = result.current;
    field.blur();
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    assert({
      given: 'the app coming back with its field still focused, then with no field focused and no keyboardWillHide heard',
      should: 'keep the keyboard for the first and drop it for the second',
      actual: [typing, result.current],
      expected: [{ top: 0, height: 611 }, null],
    });
  });

  test('a late keyboardDidShow', () => {
    inApp('ios');
    const { result } = renderHook(() => useKeyboardFrame());
    plugin('keyboardWillShow', 345);
    plugin('keyboardWillHide');
    plugin('keyboardDidShow', 345);
    assert({
      given: 'a keyboard dismissed before it finished opening',
      should: 'stay closed',
      actual: result.current,
      expected: null,
    });
  });

  test('sliding with the keyboard', () => {
    vi.useFakeTimers();
    inApp('ios');
    renderHook(() => useKeyboardFrame());
    const moving = () => document.documentElement.hasAttribute('data-keyboard-moving');
    const still = moving();
    plugin('keyboardWillShow', 345);
    const sliding = moving();
    act(() => void vi.advanceTimersByTime(KEYBOARD_MOVE_MS));
    const settled = moving();
    viewportChanged();
    assert({
      given: 'the keyboard starting to open, its slide ending, and a later resize',
      should: 'mark the root only while the keyboard moves',
      actual: [still, sliding, settled, moving()],
      expected: [false, true, false, false],
    });
  });

  test('a caret under the keyboard', () => {
    vi.useFakeTimers();
    inApp('ios');
    renderHook(() => useKeyboardFrame());
    /** A field in a scroller that ends at the keyboard, its foot at `bottom`. */
    const reveal = (bottom: number, height = 40, monaco = false) => {
      const box = document.body.appendChild(document.createElement('div'));
      box.style.overflowY = 'auto';
      Object.defineProperty(box, 'scrollHeight', { value: 3000 });
      Object.defineProperty(box, 'clientHeight', { value: 511 });
      box.getBoundingClientRect = () => new DOMRect(0, 100, 440, 511);
      const holder = box.appendChild(document.createElement('div'));
      if (monaco) holder.className = 'monaco-editor';
      const field = holder.appendChild(document.createElement('textarea'));
      field.getBoundingClientRect = () => new DOMRect(0, bottom - height, 440, height);
      field.focus();
      plugin('keyboardWillShow', 345);
      act(() => void vi.advanceTimersByTime(KEYBOARD_MOVE_MS));
      plugin('keyboardWillHide');
      act(() => void vi.advanceTimersByTime(KEYBOARD_MOVE_MS));
      return box.scrollTop;
    };
    assert({
      given: 'the keyboard’s top at 611px, and a field ending at 800px, at 300px, one 660px tall, and one of Monaco’s',
      should: 'scroll the first 72px clear of it, leave the second, stop at the third’s top, and leave Monaco to itself',
      actual: [reveal(800), reveal(300), reveal(800, 660), reveal(800, 40, true)],
      expected: [261, 0, 40, 0],
    });
  });

  test('Enter', () => {
    inApp('ios');
    vi.stubGlobal('screen', { width: 1024, height: 1366 });
    setSize(1024, 1366);
    const { result } = renderHook(() => useEnterToSend());
    const none = result.current;
    plugin('keyboardWillShow', 55);
    const bar = result.current;
    plugin('keyboardWillShow', 399);
    assert({
      given: 'an iPad with a hardware keyboard, its 55px shortcut bar, then the on-screen keyboard',
      should: 'send on Enter for the first two and make a new line for the last',
      actual: [none, bar, result.current],
      expected: [true, true, false],
    });
  });
});

describe('the keyboard anywhere else', () => {
  test('the Android app', () => {
    inApp('android');
    const { result } = renderHook(() => useKeyboardFrame());
    setSize(412, 560);
    viewportChanged();
    plugin('keyboardWillShow', 340);
    assert({
      given: 'Android’s plugin shrinking the web view for the keyboard and also reporting its height',
      should: 'leave the frame filling the web view, which already ends at the keyboard',
      actual: result.current,
      expected: null,
    });
  });

  test('Safari', () => {
    const { result } = renderHook(() => useKeyboardFrame());
    viewport.height = 611;
    viewportChanged();
    assert({
      given: 'visualViewport shrinking to 611px in a browser',
      should: 'fit the frame to it, with nothing marked as sliding',
      actual: [result.current, document.documentElement.hasAttribute('data-keyboard-moving')],
      expected: [{ top: 0, height: 611 }, false],
    });
  });
});
