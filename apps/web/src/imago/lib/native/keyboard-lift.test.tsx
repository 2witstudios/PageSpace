// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { followKeyboardLift } from './keyboard-lift';
import { KEYBOARD_MOVE_MS } from './keyboard-viewport';

/** An iPhone's 956px screen with a 345px keyboard; the app's visualViewport stays at 956px. */
const SCREEN = 956;
const viewport = { height: SCREEN, offsetTop: 0, scale: 1, listeners: [] as (() => void)[] };
let stop: (() => void) | null = null;

const fire = (name: string, keyboardHeight?: number) => {
  window.dispatchEvent(Object.assign(new Event(name), keyboardHeight === undefined ? {} : { keyboardHeight }));
};
const settle = () => void vi.advanceTimersByTime(KEYBOARD_MOVE_MS + 50);
const open = (height = 345) => {
  fire('keyboardWillShow', height);
  settle();
};
const close = () => {
  fire('keyboardWillHide');
  settle();
};

/** An element at `top`–`bottom` on the screen; a scroller's content is `content` tall. */
const place = <T extends HTMLElement>(element: T, top: number, bottom: number, content?: number): T => {
  element.getBoundingClientRect = () => new DOMRect(0, top, 440, bottom - top);
  Object.defineProperty(element, 'clientHeight', { value: bottom - top });
  if (content !== undefined) {
    element.style.overflowY = 'auto';
    Object.defineProperty(element, 'scrollHeight', { get: () => content + (parseFloat(element.style.paddingBottom) || 0) });
  }
  return element;
};
const add = <K extends keyof HTMLElementTagNameMap>(parent: Element, tag: K, marks: Record<string, string> = {}) => {
  const element = parent.appendChild(document.createElement(tag));
  for (const [name, value] of Object.entries(marks)) element.setAttribute(name, value);
  return element;
};
const frame = () => add(document.body, 'div', { 'data-tier': 'phone' });

/** A chat: its thread, and a composer that ends the screen with 34px of padding for the home indicator. */
const chat = (marks: Record<string, string> = { 'data-clears-home-indicator': '' }, foot = { bottom: SCREEN, padding: 34 }) => {
  const pane = add(frame(), 'div');
  const thread = place(add(pane, 'div'), 100, SCREEN, 3000);
  const composer = place(add(pane, 'div', marks), 792, foot.bottom);
  composer.style.paddingBottom = `${foot.padding}px`;
  const field = add(composer, 'textarea');
  return { thread, composer, field };
};

beforeEach(() => {
  // jsdom lays nothing out: a caret has no box of its own, so its line's is read.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  Object.assign(viewport, { height: SCREEN, listeners: [] });
  vi.stubGlobal('visualViewport', {
    get height() { return viewport.height; },
    offsetTop: 0,
    scale: 1,
    addEventListener: (_: string, listener: () => void) => void viewport.listeners.push(listener),
    removeEventListener: () => {},
  });
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: SCREEN });
  (window as Window & { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
  stop = followKeyboardLift();
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
  document.body.replaceChildren();
});

describe('lifting what is typed in over the iOS app’s keyboard', () => {
  test('a chat’s composer', () => {
    const { thread, composer, field } = chat();
    thread.scrollTop = 3000 - thread.clientHeight;
    const read = () => [composer.style.translate, thread.style.paddingBottom, thread.scrollTop];
    field.focus();
    open();
    const up = read();
    close();
    assert({
      given: 'a composer 34px clear of the home indicator, its thread at the end, and a 345px keyboard',
      should: 'lift it to 12px above the keyboard, give the thread the same room and keep its end, then put all back',
      actual: { up, down: read() },
      expected: { up: ['0 -323px', '323px', 3323], down: ['', '', 3000] },
    });
  });

  test('a taller keyboard', () => {
    const { thread, composer, field } = chat();
    composer.getBoundingClientRect = () => {
      const risen = parseFloat(composer.style.translate.split(' ')[1] ?? '') || 0;
      return new DOMRect(0, 792 + risen, 440, 164);
    };
    thread.scrollTop = 1500;
    field.focus();
    open();
    open(420);
    assert({
      given: 'a keyboard that grows from 345px to 420px, over a thread scrolled up',
      should: 'lift from where the composer stands without a lift, and leave the thread where it was',
      actual: [composer.style.translate, thread.style.paddingBottom, thread.scrollTop],
      expected: ['0 -398px', '398px', 1500],
    });
  });

  test('a composer above the home indicator', () => {
    const { composer, field } = chat({ 'data-keyboard-foot': '' }, { bottom: 922, padding: 16 });
    field.focus();
    open();
    assert({
      given: 'a direct message’s composer, whose pane keeps 34px under it',
      should: 'lift it by what the keyboard covers of it',
      actual: composer.style.translate,
      expected: '0 -311px',
    });
  });

  test('a reader up the thread', () => {
    const { thread, field } = chat();
    thread.scrollTop = 400;
    field.focus();
    open();
    const up = thread.scrollTop;
    close();
    assert({ given: 'a thread scrolled up', should: 'leave it where it is', actual: [up, thread.scrollTop], expected: [400, 400] });
  });

  test('a document', () => {
    const body = add(frame(), 'div', { 'data-phone-doc-body': '' });
    const dock = place(add(body, 'div', { 'data-phone-toolbar': 'editing' }), 878, SCREEN);
    dock.style.paddingBottom = '34px';
    const page = place(add(body, 'div'), 100, 878, 3000);
    const editor = add(page, 'div', { contenteditable: 'true', tabindex: '0' });
    let caret = 800;
    editor.getBoundingClientRect = () => new DOMRect(0, caret - page.scrollTop - 20, 440, 20);
    editor.focus();
    open();
    const tapped = [dock.style.translate, page.style.paddingBottom, page.scrollTop];
    caret += 200;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    vi.advanceTimersByTime(50);
    assert({
      given: 'a tap low in a document, then lines typed until the caret is 200px further down',
      should: 'put the dock on the keyboard, with its inset under it, and keep the caret 72px clear both times',
      actual: { tapped, typed: page.scrollTop },
      expected: { tapped: ['0 -311px', '311px', 261], typed: 461 },
    });
  });

  test('a form', () => {
    const page = place(add(frame(), 'div'), 100, SCREEN, 900);
    const near = place(add(page, 'input'), 200, 240);
    const low = add(page, 'input');
    low.getBoundingClientRect = () => new DOMRect(0, 860 - page.scrollTop, 440, 40);
    near.focus();
    open();
    const first = [page.style.paddingBottom, page.scrollTop];
    low.focus();
    settle();
    assert({
      given: 'a field in sight, then the next one focused under the keyboard',
      should: 'give the page room and scroll only for the second',
      actual: [first, [page.style.paddingBottom, page.scrollTop]],
      expected: [['345px', 0], ['345px', 361]],
    });
  });

  test('what it leaves alone', () => {
    const { composer, field } = chat();
    const bar = (field.focus(), open(55), composer.style.translate);
    close();
    const dialog = add(add(document.body, 'div', { role: 'dialog' }), 'input');
    dialog.focus();
    open();
    const other = composer.style.translate;
    close();
    field.focus();
    viewport.height = 611;
    open();
    assert({
      given: 'an iPad’s 55px shortcut bar, a field in a dialog, and a WebKit that shrinks visualViewport too',
      should: 'lift nothing',
      actual: [bar, other, composer.style.translate],
      expected: ['', '', ''],
    });
  });
});
