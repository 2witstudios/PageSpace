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

/** Its place in the layout, which a lift does not change; jsdom has no offsetParent, so it counts from the screen. */
const layOut = (element: HTMLElement, top: number, bottom: number) => {
  Object.defineProperty(element, 'offsetTop', { configurable: true, value: top });
  Object.defineProperty(element, 'offsetHeight', { configurable: true, value: bottom - top });
};

/** An element at `top`–`bottom` on the screen; a scroller's content is `content` tall. */
const place = <T extends HTMLElement>(element: T, top: number, bottom: number, content?: number): T => {
  element.getBoundingClientRect = () => new DOMRect(0, top, 440, bottom - top);
  Object.defineProperty(element, 'clientHeight', { value: bottom - top });
  layOut(element, top, bottom);
  if (content !== undefined) {
    element.style.overflowY = 'auto';
    Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => content + (parseFloat(element.style.paddingBottom) || 0) });
  }
  return element;
};
const add = <K extends keyof HTMLElementTagNameMap>(parent: Element, tag: K, marks: Record<string, string> = {}) => {
  const element = parent.appendChild(document.createElement(tag));
  for (const [name, value] of Object.entries(marks)) element.setAttribute(name, value);
  return element;
};
const room = (composer: HTMLElement) => composer.parentElement?.style.getPropertyValue('--keyboard-room');
const frame = () => add(document.body, 'div', { 'data-tier': 'phone' });

/** A chat: its thread, and a composer that ends the screen with 34px of padding for the home indicator. */
const chat = (marks: Record<string, string> = { 'data-clears-home-indicator': '' }, foot = { bottom: SCREEN, padding: 34 }) => {
  const pane = add(frame(), 'div');
  const thread = place(add(pane, 'div'), 100, SCREEN, 3000);
  const composer = add(pane, 'div', marks);
  // It moves with its lift, as the browser's own measure does.
  composer.getBoundingClientRect = () =>
    new DOMRect(0, 792 + (parseFloat(composer.style.translate.split(' ')[1] ?? '') || 0), 440, foot.bottom - 792);
  layOut(composer, 792, foot.bottom);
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
    const read = () => [composer.style.translate, room(composer), thread.style.paddingBottom];
    field.focus();
    open();
    const up = read();
    close();
    assert({
      given: 'a composer 34px clear of the home indicator, and a 345px keyboard',
      should: 'lift it to 12px above the keyboard and give the pane’s thread the same room as content, never as padding, then put all back',
      actual: { up, down: read() },
      expected: { up: ['0 -323px', '323px', ''], down: ['', '', ''] },
    });
  });

  test('a taller keyboard', () => {
    const { composer, field } = chat();
    field.focus();
    open();
    open(420);
    assert({
      given: 'a keyboard that grows from 345px to 420px',
      should: 'lift from where the composer stands without a lift',
      actual: [composer.style.translate, room(composer)],
      expected: ['0 -398px', '398px'],
    });
  });

  test('an event while the composer slides', () => {
    const { composer, field } = chat();
    // As WebKit reports it mid-slide: the box still where the slide began, the translate already near its end.
    const boxAt = (bottom: number) => {
      composer.getBoundingClientRect = () => new DOMRect(0, bottom - 164, 440, 164);
    };
    field.focus();
    open();
    boxAt(SCREEN);
    window.dispatchEvent(new Event('resize'));
    settle();
    const rising = composer.style.translate;
    boxAt(SCREEN - 323);
    fire('keyboardWillHide');
    settle();
    open();
    assert({
      given: 'a resize as the composer slides up, then a keyboard shown again as it slides down',
      should: 'stand 12px above the keyboard both times, not hundreds of px over it or behind it',
      actual: { rising, shownAgain: composer.style.translate },
      expected: { rising: '0 -323px', shownAgain: '0 -323px' },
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

  test('a dock that comes back after the last keyboard event', () => {
    const body = add(frame(), 'div', { 'data-phone-doc-body': '' });
    const dock = place(add(body, 'div', { 'data-phone-toolbar': 'idle' }), 878, SCREEN);
    dock.style.paddingBottom = '34px';
    const page = place(add(body, 'div'), 100, 878, 3000);
    place(add(page, 'div', { contenteditable: 'true', tabindex: '0' }), 300, 320).focus();
    fire('keyboardWillShow', 345);
    vi.advanceTimersByTime(50);
    dock.setAttribute('data-phone-toolbar', 'editing');
    settle();
    assert({
      given: 'a rotation back to portrait, where the document’s dock renders after the lift measured',
      should: 'lift the dock onto the keyboard without waiting for another event',
      actual: dock.style.translate,
      expected: '0 -311px',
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

  test('a page that fills its scroller', () => {
    const body = place(add(frame(), 'div', { 'data-phone-doc-body': '' }), 100, SCREEN);
    body.style.overflowY = 'auto';
    const dock = place(add(body, 'div', { 'data-phone-toolbar': 'editing' }), 878, SCREEN);
    dock.style.paddingBottom = '34px';
    body.style.paddingBottom = '78px';
    const page = place(add(body, 'div'), 100, 878, 700);
    const editor = add(page, 'div', { contenteditable: 'true', tabindex: '0' });
    editor.getBoundingClientRect = () => new DOMRect(0, 726 - page.scrollTop, 440, 20);
    editor.focus();
    open();
    const up = [page.style.paddingBottom, page.scrollTop, body.style.paddingBottom];
    // Done: the dock takes its own padding back before the keyboard goes.
    body.style.paddingBottom = '';
    close();
    assert({
      given: 'a document short enough to have nothing to scroll, in a body the dock pads',
      should: 'pad and scroll the document’s own scroller, and leave the body to the dock',
      actual: { up, down: [page.style.paddingBottom, body.style.paddingBottom] },
      expected: { up: ['311px', 207, '78px'], down: ['', ''] },
    });
  });

  test('padding its component wrote since', () => {
    const page = place(add(frame(), 'div'), 100, SCREEN, 3000);
    page.style.paddingBottom = '78px';
    add(page, 'input').focus();
    open();
    page.style.paddingBottom = '';
    close();
    assert({ given: 'a scroller whose own padding was cleared while lifted', should: 'not bring it back', actual: page.style.paddingBottom, expected: '' });
  });

  test('a popover opened from the composer', () => {
    const { composer, field } = chat();
    field.focus();
    open();
    const search = add(add(document.body, 'div', { role: 'dialog' }), 'input');
    search.focus();
    settle();
    const over = composer.style.translate;
    open(420);
    const taller = composer.style.translate;
    close();
    assert({
      given: 'focus moving to a search field outside the frame, then a taller keyboard',
      should: 'keep the composer it hangs from lifted until the keyboard goes',
      actual: [over, taller, composer.style.translate],
      expected: ['0 -323px', '0 -398px', ''],
    });
  });

  test('a message edited in its thread', () => {
    const pane = add(frame(), 'div');
    const scroller = place(add(pane, 'div'), 100, 878, 3000);
    const thread = add(scroller, 'div', { 'data-keyboard-thread': 'gap-8' });
    const edit = add(thread, 'textarea');
    edit.getBoundingClientRect = () => new DOMRect(0, 700 - scroller.scrollTop, 440, 60);
    edit.focus();
    open();
    assert({
      given: 'a message low in the thread',
      should: 'pad the thread’s scroller, not grow the thread, and scroll the message clear',
      actual: [pane.style.getPropertyValue('--keyboard-room'), scroller.style.paddingBottom, scroller.scrollTop],
      expected: ['', '267px', 221],
    });
  });

  test('a scroller as tall as its content', () => {
    const page = place(add(frame(), 'div'), 100, SCREEN, 7000);
    const editorBox = place(add(page, 'div'), 100, 7000, 6900);
    // It has no height of its own, so padding makes it taller.
    Object.defineProperty(editorBox, 'offsetHeight', { get: () => 6900 + (parseFloat(editorBox.style.paddingBottom) || 0) });
    add(editorBox, 'input').focus();
    open();
    open(420);
    open();
    assert({
      given: 'an editor’s own scroller that grows with it, inside the page’s, through three keyboard heights',
      should: 'pad the page by the keyboard each time, and never the editor',
      actual: [page.style.paddingBottom, editorBox.style.paddingBottom],
      expected: ['345px', ''],
    });
  });

  test('replies at their end', () => {
    const { thread, composer, field } = chat({ 'data-keyboard-foot': '' }, { bottom: SCREEN, padding: 12 });
    thread.setAttribute('data-keyboard-thread', 'scroller');
    Object.defineProperty(thread, 'scrollHeight', { get: () => 3000 + (parseFloat(room(composer) ?? '') || 0) });
    thread.scrollTop = 3000 - thread.clientHeight;
    field.focus();
    open();
    const atEnd = thread.scrollTop;
    close();
    thread.scrollTop = 400;
    open();
    assert({
      given: 'a plain list of replies at its end, then scrolled up',
      should: 'show the last reply over the keyboard, and leave a reader further up alone',
      actual: [atEnd, thread.scrollTop],
      expected: [3345, 400],
    });
  });

  test('a field fixed on the screen', () => {
    const page = place(add(frame(), 'div'), 100, SCREEN, 3000);
    const cell = add(page, 'div');
    cell.style.position = 'fixed';
    add(cell, 'input').focus();
    open();
    assert({ given: 'a sheet’s cell editor', should: 'not squeeze the sheet', actual: [page.style.paddingBottom, page.scrollTop], expected: ['', 0] });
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
