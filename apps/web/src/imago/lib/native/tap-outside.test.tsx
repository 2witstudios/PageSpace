// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { CLICK_WAIT_MS, useTapOutsideClosesKeyboard } from './tap-outside';

const native = vi.hoisted(() => ({ ios: true }));
vi.mock('./native-prepaint', () => ({ detectCapacitorIOS: () => native.ios }));

const at = (id: string) => document.getElementById(id) as HTMLElement;
const touch = (type: string, target: Element, x: number) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const point = { clientX: x, clientY: 0 };
  Object.assign(event, { touches: type === 'touchstart' ? [point] : [], changedTouches: [point] });
  target.dispatchEvent(event);
};
/** What WebKit sends for a tap; a click only where something listens for one. */
const tap = (target: Element, { clicks = true, moved = 0 } = {}) => {
  const isPressed = target.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
  touch('touchstart', target, 0);
  touch('touchend', target, moved);
  if (!clicks) return;
  for (const type of isPressed ? ['mousedown', 'click'] : ['click']) target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
};
const isTyping = (id = 'field') => document.activeElement === at(id);

beforeEach(() => {
  vi.useFakeTimers();
  native.ios = true;
  document.body.innerHTML = `
    <main id="space"><p id="text">text</p><button id="button">Go</button><a id="link" href="#x">Link</a></main>
    <label id="label" for="field">Name</label><input id="field"><input id="other">
    <div id="options" role="listbox"><div id="option" role="option">Ada</div></div>
    <div data-phone-toolbar="editing"><span id="dock"></span></div>
    <div data-keyboard-foot=""><span id="foot">+</span><textarea id="composer"></textarea></div>`;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('a tap outside the field being typed in, in the iOS app', () => {
  beforeEach(() => {
    renderHook(() => useTapOutsideClosesKeyboard());
    at('field').focus();
  });

  it('closes the keyboard on plain text, which gets no click', () => {
    tap(at('text'), { clicks: false });
    expect(isTyping()).toBe(true);
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(false);
  });

  it.each(['button', 'link'])('lets a %s do its work first, with the keyboard still up', (id) => {
    const seen: boolean[] = [];
    at(id).addEventListener('click', (event) => { event.stopPropagation(); seen.push(isTyping()); });
    tap(at(id));
    vi.advanceTimersByTime(0);
    expect(seen).toEqual([true]);
    expect(isTyping()).toBe(false);
  });

  it.each(['field', 'other', 'label', 'option'])('keeps it for a tap on the %s', (id) => {
    tap(at(id));
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(true);
  });

  it('keeps it for a scroll and a long press', () => {
    tap(at('text'), { clicks: false, moved: 40 });
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(true);
    const now = vi.spyOn(Event.prototype, 'timeStamp', 'get').mockReturnValueOnce(0).mockReturnValue(900);
    tap(at('text'), { clicks: false });
    now.mockRestore();
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(true);
  });

  it('a prevented press counts for its own tap only, though a handler hides the next one from the window', () => {
    const prevent = (event: Event) => event.preventDefault();
    at('button').addEventListener('pointerdown', prevent);
    tap(at('button'));
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(true);
    at('text').addEventListener('pointerdown', (event) => event.stopPropagation());
    tap(at('text'), { clicks: false });
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(false);
  });

  it.each(['mousedown', 'pointerdown'])('keeps it for a control that prevents its %s to keep the field', (press) => {
    at('button').addEventListener(press, (event) => event.preventDefault());
    tap(at('button'));
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(true);
    tap(at('text'), { clicks: false });
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(false);
  });

  it('keeps it for a gap in the formatting dock, which gets no click', () => {
    tap(at('dock'), { clicks: false });
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping()).toBe(true);
  });

  it('leaves the focus a tap moved to another field', () => {
    at('button').addEventListener('click', () => at('other').focus());
    tap(at('button'));
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping('other')).toBe(true);
  });

  it('keeps it for a tap in the composer’s own bar, not for one in the thread', () => {
    at('composer').focus();
    tap(at('foot'));
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping('composer')).toBe(true);
    tap(at('text'), { clicks: false });
    vi.advanceTimersByTime(CLICK_WAIT_MS);
    expect(isTyping('composer')).toBe(false);
  });
});

it('does nothing outside the iOS app', () => {
  native.ios = false;
  renderHook(() => useTapOutsideClosesKeyboard());
  at('field').focus();
  tap(at('text'));
  vi.advanceTimersByTime(CLICK_WAIT_MS);
  expect(isTyping()).toBe(true);
});
