// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import '@/imago/ui/test-support/dom';
import { isWindowDragArea, macRefusesWindowDrags, moveWindowWithPointer, usePageMovesWindow } from './window-move';

const FRAME = `
  <div data-desktop-frame data-page-moves-window>
    <div id="strip" data-desktop-drag>
      <button id="back" disabled></button>
      <div data-tab-path="/d1"><a role="tab" href="#"><span id="title">Ops</span></a></div>
      <div id="gap" data-desktop-drag></div>
    </div>
    <div data-columns><header><span id="chat-gap" data-desktop-mac-drag></span></header><p id="pane">Text</p></div>
  </div>
  <div data-desktop-frame data-tier="phone"><div id="phone" data-desktop-drag></div></div>
  <div id="browser" data-desktop-drag></div>`;

const at = (id: string): HTMLElement => document.getElementById(id)!;

type Point = { readonly x: number; readonly y: number };
const pointer = (type: string, id: string, { x, y }: Point, init: MouseEventInit & { pointerId?: number } = {}) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, screenX: x, screenY: y, buttons: 1, ...init });
  Object.assign(event, { pointerId: init.pointerId ?? 1, isPrimary: true });
  at(id).dispatchEvent(event);
  return event;
};

let moves: [number, number][];

beforeEach(() => {
  document.body.innerHTML = FRAME;
  moves = [];
  vi.spyOn(window, 'moveTo').mockImplementation(((x: number, y: number) => void moves.push([x, y])) as typeof window.moveTo);
  vi.spyOn(window, 'screenX', 'get').mockReturnValue(100);
  vi.spyOn(window, 'screenY', 'get').mockReturnValue(50);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as { electron?: unknown }).electron;
  document.body.innerHTML = '';
});

describe('macRefusesWindowDrags()', () => {
  test('macOS 27.2 and every later version', () => {
    const versions = ['15.7.1', '26.4.0', '27.1.0', '27.2.0', '27.2.1', '27.10', '28.0.0', ''];
    assert({
      given: 'macOS versions either side of 27.2, one with no version, and Windows',
      should: 'say yes from 27.2 on, on macOS only',
      actual: [
        versions.filter((platformVersion) => macRefusesWindowDrags({ platform: 'macOS', platformVersion })),
        macRefusesWindowDrags({ platform: 'Windows', platformVersion: '27.2.1' }),
      ],
      expected: [['27.2.0', '27.2.1', '27.10', '28.0.0'], false],
    });
  });
});

describe('isWindowDragArea()', () => {
  test('empty desktop chrome only', () => {
    const ids = ['strip', 'gap', 'chat-gap', 'back', 'title', 'pane', 'phone', 'browser'];
    assert({
      given: 'the strip, its controls, a pane, the phone frame and a page outside the desktop frame',
      should: 'count only the marked chrome with no control under the pointer',
      actual: ids.filter((id) => isWindowDragArea(at(id))),
      expected: ['strip', 'gap', 'chat-gap'],
    });
  });
});

describe('moveWindowWithPointer()', () => {
  test('the window follows the pointer from the press until the release', () => {
    const stop = moveWindowWithPointer(window);
    pointer('pointerdown', 'gap', { x: 500, y: 60 });
    pointer('pointermove', 'gap', { x: 501, y: 61 });
    pointer('pointermove', 'gap', { x: 520, y: 70 });
    pointer('pointermove', 'gap', { x: 300, y: 90 });
    pointer('pointerup', 'gap', { x: 300, y: 90 });
    pointer('pointermove', 'gap', { x: 700, y: 90 });
    stop();
    assert({
      given: 'a press on the empty strip of a window at 100,50, a wobble, two moves and the release',
      should: 'ignore the wobble, then place the window by the whole distance from the press',
      actual: moves,
      expected: [[120, 60], [-100, 80]],
    });
  });

  test('presses that are not a window drag', () => {
    const stop = moveWindowWithPointer(window);
    for (const id of ['title', 'back', 'pane']) {
      pointer('pointerdown', id, { x: 500, y: 60 });
      pointer('pointermove', id, { x: 560, y: 90 });
      pointer('pointerup', id, { x: 560, y: 90 });
    }
    pointer('pointerdown', 'gap', { x: 500, y: 60 }, { button: 2, buttons: 2 });
    pointer('pointermove', 'gap', { x: 560, y: 90 }, { buttons: 2 });
    // The release was lost: the next move arrives with no button held.
    pointer('pointerdown', 'gap', { x: 500, y: 60 });
    pointer('pointermove', 'gap', { x: 560, y: 90 }, { buttons: 0 });
    pointer('pointermove', 'gap', { x: 580, y: 90 });
    stop();
    pointer('pointerdown', 'gap', { x: 500, y: 60 });
    pointer('pointermove', 'gap', { x: 560, y: 90 });
    assert({
      given: 'a tab, a disabled button, a pane, the right button, a lost release, and a press after cleanup',
      should: 'leave the window where it is',
      actual: moves,
      expected: [],
    });
  });

  test('a double-click on the chrome zooms the window, and a press there takes no focus', () => {
    const toggleMaximize = vi.fn(() => Promise.resolve());
    (window as { electron?: unknown }).electron = { window: { toggleMaximize } };
    const stop = moveWindowWithPointer(window);
    const pressed = ['gap', 'title'].map((id) => pointer('mousedown', id, { x: 1, y: 1 }).defaultPrevented);
    pointer('dblclick', 'gap', { x: 1, y: 1 });
    pointer('dblclick', 'title', { x: 1, y: 1 });
    stop();
    assert({
      given: 'a press and a double-click on the empty strip and on a tab',
      should: 'zoom once, for the strip, and cancel only the strip’s press',
      actual: [toggleMaximize.mock.calls.length, pressed],
      expected: [1, [true, false]],
    });
  });
});

describe('usePageMovesWindow()', () => {
  function Marked({ desktop }: { readonly desktop: boolean }) {
    return <p data-moves={usePageMovesWindow(desktop) ? 'page' : 'system'} />;
  }
  const answer = async (desktop: boolean, platformVersion: string | null) => {
    vi.stubGlobal('navigator', {
      userAgentData: platformVersion === null ? undefined : { getHighEntropyValues: async () => ({ platform: 'macOS', platformVersion }) },
    });
    const box = document.createElement('div');
    let root: Root | undefined;
    await act(async () => {
      root = createRoot(box);
      root.render(<Marked desktop={desktop} />);
    });
    const moved = box.querySelector('p')?.getAttribute('data-moves');
    await act(async () => root?.unmount());
    return moved;
  };

  test('only in the desktop app on a macOS that refuses window drags', async () => {
    assert({
      given: 'the desktop app on 27.2.1, on 27.1 and with no version hint, and a browser on 27.2.1',
      should: 'move the window from the page only for the first',
      actual: [await answer(true, '27.2.1'), await answer(true, '27.1.0'), await answer(true, null), await answer(false, '27.2.1')],
      expected: ['page', 'system', 'system', 'system'],
    });
  });
});
