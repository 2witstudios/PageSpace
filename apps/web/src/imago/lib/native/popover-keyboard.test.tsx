// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';
import { useClearOfKeyboard } from './popover-keyboard';

/** An iPhone's 956px screen with a 345px keyboard, so what is visible ends at 611. */
const SCREEN = 956;
const KEYBOARD = 345;
let placed = { top: 0, bottom: 0 };
let padding: unknown;

function Content() {
  const { collisionPadding, ref } = useClearOfKeyboard(8);
  padding = collisionPadding;
  return <div data-wrapper=""><div data-content="" ref={ref} /></div>;
}
const keyboard = (keyboardHeight: number) =>
  act(async () => void window.dispatchEvent(Object.assign(new Event(keyboardHeight === 0 ? 'keyboardWillHide' : 'keyboardWillShow'), { keyboardHeight })));

/** Radix putting the popover somewhere, which it writes on the wrapper. */
const place = async (container: HTMLElement, top: number, bottom: number) => {
  placed = { top, bottom };
  await act(async () => { container.querySelector<HTMLElement>('[data-wrapper]')!.style.transform = `translate(0px, ${top}px)`; });
};
const lift = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-content]')!.style.translate;

beforeEach(() => {
  vi.stubGlobal('visualViewport', { height: SCREEN, offsetTop: 0, scale: 1, addEventListener: () => {}, removeEventListener: () => {} });
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: SCREEN });
  vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'ios' });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, placed.top, 300, placed.bottom - placed.top));
});
afterEach(() => { unmountAll(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

test('gives Radix the keyboard as padding under the popover, only while it is up', async () => {
  mount(<Content />);
  expect(padding).toBe(8);
  await keyboard(KEYBOARD);
  expect(padding).toEqual({ top: 8, right: 8, bottom: 8 + KEYBOARD, left: 8 });
  await keyboard(0);
  expect(padding).toBe(8);
});

test('lifts a popover whose trigger the keyboard covers, and leaves one that is clear of it', async () => {
  const container = mount(<Content />);
  await place(container, 300, 800);
  expect(lift(container)).toBe('');
  await keyboard(KEYBOARD);
  expect(lift(container)).toBe('0 -197px'); // its foot from 800 to 603, 8 above the keyboard
  await place(container, 100, 500);
  expect(lift(container)).toBe('');
  await place(container, 40, 800);
  expect(lift(container)).toBe('0 -32px'); // never past the top of the screen
  await keyboard(0);
  expect(lift(container)).toBe('');
});
