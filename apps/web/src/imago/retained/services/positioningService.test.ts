// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getVisibleViewport, pickerMaxHeight, positioningService } from './positioningService';

/**
 * iOS Safari's model: the on-screen keyboard never shrinks the layout viewport, which
 * `position: fixed` and getBoundingClientRect are measured in. Only the visual viewport shrinks,
 * and Safari may pan it down inside the layout one (offsetTop). In the iOS app neither shrinks:
 * lib/native/keyboard-viewport.test.tsx.
 */
const LAYOUT_HEIGHT = 844;
const viewport = { height: LAYOUT_HEIGHT, offsetTop: 0, width: 390 };

const anchor = (rect: { top: number; bottom: number; left: number; width: number }): HTMLTextAreaElement => {
  const element = document.createElement('textarea');
  element.getBoundingClientRect = () => ({ ...rect, right: rect.left + rect.width, height: rect.bottom - rect.top, x: rect.left, y: rect.top, toJSON: () => rect }) as DOMRect;
  return element;
};

beforeEach(() => {
  viewport.height = LAYOUT_HEIGHT;
  viewport.offsetTop = 0;
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      get height() { return viewport.height; },
      get offsetTop() { return viewport.offsetTop; },
      get width() { return viewport.width; },
    },
  });
  Object.defineProperty(document.documentElement, 'clientHeight', { value: LAYOUT_HEIGHT, configurable: true });
});

afterEach(() => {
  // @ts-expect-error jsdom has no visualViewport of its own
  delete window.visualViewport;
});

describe('positioningService.calculateTextareaPosition (an @mention or /command picker above a composer)', () => {
  it('measures `bottom` from the layout viewport, so the picker sits on the composer with the keyboard up', () => {
    viewport.height = 500; // the keyboard covers the bottom 344px
    const composer = anchor({ top: 440, bottom: 492, left: 12, width: 366 });
    const position = positioningService.calculateTextareaPosition({ element: composer, textBeforeCursor: '@' });
    // The picker's bottom edge, in layout coordinates: 8px above the composer, not under the keyboard.
    expect(LAYOUT_HEIGHT - (position.bottom ?? 0)).toBe(432);
    expect(position).toEqual({ bottom: 412, left: 12, width: 366 });
  });

  it('follows a visual viewport Safari panned down (offsetTop)', () => {
    viewport.height = 500;
    viewport.offsetTop = 40;
    const composer = anchor({ top: 480, bottom: 532, left: 12, width: 366 });
    const position = positioningService.calculateTextareaPosition({ element: composer, textBeforeCursor: '@' });
    expect(LAYOUT_HEIGHT - (position.bottom ?? 0)).toBe(472);
  });

  it('keeps its place with the keyboard down', () => {
    const composer = anchor({ top: 760, bottom: 812, left: 12, width: 366 });
    const position = positioningService.calculateTextareaPosition({ element: composer, textBeforeCursor: '@' });
    expect(position).toEqual({ bottom: 92, left: 12, width: 366 });
  });

  it('opens below a centred input when asked to', () => {
    const input = anchor({ top: 300, bottom: 340, left: 20, width: 300 });
    const position = positioningService.calculateTextareaPosition({ element: input, textBeforeCursor: '@', placement: 'bottom' });
    expect(position).toEqual({ top: 348, left: 20, width: 300 });
  });
});

describe('pickerMaxHeight()', () => {
  it('above the anchor: the visible space between the top of the screen and the picker', () => {
    viewport.height = 500;
    expect(pickerMaxHeight({ bottom: 412, left: 0 }, getVisibleViewport())).toBe(424);
    viewport.offsetTop = 40;
    expect(pickerMaxHeight({ bottom: 372, left: 0 }, getVisibleViewport())).toBe(424);
  });

  it('below the anchor: the visible space down to the keyboard, never under it', () => {
    viewport.height = 500;
    expect(pickerMaxHeight({ top: 348, left: 0 }, getVisibleViewport())).toBe(144);
    viewport.offsetTop = 40;
    expect(pickerMaxHeight({ top: 348, left: 0 }, getVisibleViewport())).toBe(184);
  });

  it('never goes negative', () => {
    viewport.height = 300;
    expect(pickerMaxHeight({ top: 400, left: 0 }, getVisibleViewport())).toBe(0);
  });
});

describe('positioningService.calculateInlinePosition (a picker at the caret in a rich editor)', () => {
  const caretAt = (top: number) => {
    const range = { getBoundingClientRect: () => ({ top, bottom: top + 20, left: 40, right: 41 }) };
    window.getSelection = () => ({ rangeCount: 1, getRangeAt: () => range }) as unknown as Selection;
  };

  it('flips above the caret when the keyboard leaves no room below it', () => {
    viewport.height = 500;
    caretAt(400);
    const position = positioningService.calculateInlinePosition({ element: document.createElement('div') });
    expect(position.top).toBe(400 - 240 - 6);
  });

  it('keeps below the caret when the visible screen has room', () => {
    caretAt(400);
    const position = positioningService.calculateInlinePosition({ element: document.createElement('div') });
    expect(position.top).toBe(426);
  });

  it('stays inside a visual viewport panned down', () => {
    viewport.height = 500;
    viewport.offsetTop = 300;
    caretAt(320);
    const position = positioningService.calculateInlinePosition({ element: document.createElement('div') });
    expect(position.top).toBe(346);
  });
});
