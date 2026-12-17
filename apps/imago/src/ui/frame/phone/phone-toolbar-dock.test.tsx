// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { afterEach, beforeEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { isEditingTarget, isToolbarLayer, keyboardInset } from './phone-toolbar-dock-model';
import { PhoneToolbarDock, phoneToolbarDockClass } from './phone-toolbar-dock';

/** A window of the given width: matchMedia answers the tier queries from it. */
const setWidth = (width: number) => {
  window.matchMedia = ((query: string) => ({
    matches: width <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1]),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
};

/** iOS Safari with its keyboard up: an 844px layout viewport, a 500px visual one. */
const viewport = { height: 500, offsetTop: 0, listeners: [] as (() => void)[] };
const visualViewport = {
  get height() {
    return viewport.height;
  },
  get offsetTop() {
    return viewport.offsetTop;
  },
  addEventListener: (_type: string, listener: () => void) => viewport.listeners.push(listener),
  removeEventListener: () => {},
};

/** The phone page body as the shell marks it: the dock over the strip, then the editor. */
const page = () =>
  mount(
    h(
      'div',
      { 'data-phone-doc-body': '' },
      h(PhoneToolbarDock, {
        idle: h('span', { 'data-save': '' }, 'Saved'),
        children: h('div', { role: 'toolbar', 'aria-label': 'Formatting' }, h('button', { type: 'button' }, 'Bold'), h('span', null, 'Saved')),
      }),
      h('div', { contentEditable: 'true', suppressContentEditableWarning: true, tabIndex: 0, 'data-editor': '' }, 'text'),
      h('input', { 'aria-label': 'Title' }),
    ),
  );

const dockOf = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-phone-toolbar]');

beforeEach(() => {
  viewport.height = 500;
  viewport.offsetTop = 0;
  viewport.listeners = [];
  Object.defineProperty(window, 'visualViewport', { value: visualViewport, configurable: true });
  Object.defineProperty(document.documentElement, 'clientHeight', { value: 844, configurable: true });
});

afterEach(() => {
  unmountAll();
  // @ts-expect-error the jsdom default has no matchMedia
  delete window.matchMedia;
});

describe('keyboardInset()', () => {
  test('the keyboard over the layout viewport', () => {
    assert({
      given: 'an 844px layout viewport, a 500px visual one scrolled 0 and 40px, none, and one taller than the layout',
      should: 'sit the dock 344px up, 304px when the page scrolled, and 0 without a keyboard or a visual viewport',
      actual: [
        keyboardInset(844, { height: 500, offsetTop: 0 }),
        keyboardInset(844, { height: 500, offsetTop: 40 }),
        keyboardInset(844, null),
        keyboardInset(844, { height: 900, offsetTop: 0 }),
      ],
      expected: [344, 304, 0, 0],
    });
  });
});

describe('isEditingTarget() and isToolbarLayer()', () => {
  test('the editor, the toolbar and everything else', () => {
    setWidth(390);
    const root = page();
    const body = root.querySelector('[data-phone-doc-body]');
    const dock = dockOf(root);
    const listbox = document.createElement('div');
    listbox.setAttribute('role', 'listbox');
    assert({
      given: 'the editor, a toolbar button, the title field and nothing',
      should: 'count only the editor and the toolbar as editing',
      actual: [
        isEditingTarget(root.querySelector('[data-editor]'), body, dock),
        isEditingTarget(root.querySelector('button'), body, dock),
        isEditingTarget(root.querySelector('input'), body, dock),
        isEditingTarget(null, body, dock),
        isToolbarLayer(listbox),
        isToolbarLayer(root.querySelector('input')),
      ],
      expected: [true, true, false, false, true, false],
    });
  });
});

describe('PhoneToolbarDock', () => {
  test('above a phone the toolbar is as it was', () => {
    setWidth(1440);
    const root = page();
    assert({
      given: 'a desktop window',
      should: 'mount the toolbar with no dock around it',
      actual: [dockOf(root), root.querySelector('[role="toolbar"]')?.parentElement?.hasAttribute('data-phone-doc-body')],
      expected: [null, true],
    });
  });

  test('hidden until the editor has focus', () => {
    setWidth(390);
    const root = page();
    assert({
      given: 'a phone page nobody is editing',
      should: 'keep the toolbar out of the layout',
      actual: [dockOf(root)?.getAttribute('data-phone-toolbar'), dockOf(root)?.className],
      expected: ['idle', 'hidden'],
    });
  });

  test('focused: docked over the keyboard; unfocused: hidden again', () => {
    setWidth(390);
    const root = page();
    act(() => root.querySelector<HTMLElement>('[data-editor]')?.focus());
    const editing = [dockOf(root)?.getAttribute('data-phone-toolbar'), dockOf(root)?.className.includes('fixed'), dockOf(root)?.style.bottom];
    viewport.height = 560;
    act(() => viewport.listeners.forEach((listener) => listener()));
    const resized = dockOf(root)?.style.bottom;
    act(() => root.querySelector<HTMLElement>('[data-editor]')?.blur());
    assert({
      given: 'the editor focused with iOS Safari’s keyboard up, the keyboard resized, then the editor blurred',
      should: 'dock the toolbar 344px up over the keyboard, follow it to 284px, then hide it',
      actual: [editing, resized, dockOf(root)?.getAttribute('data-phone-toolbar')],
      expected: [['editing', true, '344px'], '284px', 'idle'],
    });
  });

  test('a press on a tool keeps the editor focused; the title field is not editing', () => {
    setWidth(390);
    const root = page();
    act(() => root.querySelector<HTMLElement>('[data-editor]')?.focus());
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      root.querySelector('button')?.dispatchEvent(press);
    });
    act(() => root.querySelector<HTMLElement>('input')?.focus());
    assert({
      given: 'a tool pressed while editing, then the title field focused',
      should: 'stop the press from taking focus off the editor, and hide the toolbar for the title',
      actual: [press.defaultPrevented, dockOf(root)?.getAttribute('data-phone-toolbar')],
      expected: [true, 'idle'],
    });
  });

  test('the page body gives up only the space the strip covers', () => {
    setWidth(390);
    const root = page();
    const body = root.querySelector<HTMLElement>('[data-phone-doc-body]');
    const dock = dockOf(root);
    if (dock !== null) Object.defineProperty(dock, 'offsetHeight', { value: 44, configurable: true });
    act(() => root.querySelector<HTMLElement>('[data-editor]')?.focus());
    const editing = body?.style.paddingBottom;
    act(() => root.querySelector<HTMLElement>('[data-editor]')?.blur());
    assert({
      given: 'a 44px strip docked over iOS Safari\u2019s 344px keyboard, then the editor blurred',
      should: 'pad the body by the strip alone (the phone frame already stops at the keyboard), then drop the padding',
      actual: [editing, body?.style.paddingBottom],
      expected: ['44px', ''],
    });
  });

  test('the save state stays up while the strip is hidden', () => {
    setWidth(390);
    const root = page();
    const idle = root.querySelector('[data-phone-toolbar-idle]')?.textContent;
    act(() => root.querySelector<HTMLElement>('[data-editor]')?.focus());
    assert({
      given: 'a phone page nobody is editing, then the editor focused',
      should: 'show Saved over the page while the strip is hidden, and leave it to the strip while editing',
      actual: [idle, root.querySelector('[data-phone-toolbar-idle]')],
      expected: ['Saved', null],
    });
  });

  test('a new edit never starts at the last edit\u2019s offset', async () => {
    setWidth(390);
    const root = page();
    const editor = root.querySelector<HTMLElement>('[data-editor]');
    act(() => editor?.focus());
    act(() => editor?.blur());
    // A hardware keyboard this time: the visual viewport is the whole layout viewport.
    viewport.height = 844;
    // Every style the dock took on the way, each mutation's previous value as it was written.
    const styles: string[] = [];
    const dock = dockOf(root);
    const observer = new MutationObserver((records) => records.forEach((record) => styles.push(record.oldValue ?? '')));
    if (dock !== null) observer.observe(dock, { attributes: true, attributeFilter: ['style'], attributeOldValue: true });
    act(() => editor?.focus());
    await act(() => Promise.resolve());
    observer.disconnect();
    assert({
      given: 'an edit over a 344px keyboard ended, then a new edit with no on-screen keyboard',
      should: 'never paint the dock at the old 344px on the way',
      actual: [styles.some((style) => style.includes('344px')), dock?.style.bottom],
      expected: [false, ''],
    });
  });

  test('no keyboard up clears the home indicator', () => {
    assert({
      given: 'the dock editing with and without the on-screen keyboard, and idle',
      should: 'pad by the safe area only with no keyboard under it',
      actual: [phoneToolbarDockClass(true, false).includes('phone-safe-bottom'), phoneToolbarDockClass(true, true).includes('phone-safe-bottom'), phoneToolbarDockClass(false, false)],
      expected: [true, false, 'hidden'],
    });
  });
});
