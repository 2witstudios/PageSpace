// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { paintWorld } from './metal-world';

const nativeClientRects = Range.prototype.getClientRects;

afterEach(() => {
  vi.restoreAllMocks();
  Range.prototype.getClientRects = nativeClientRects;
  document.body.innerHTML = '';
});

/** A canvas whose 2D context accepts every call and counts the bars it fills. */
const countingCanvas = (): { canvas: HTMLCanvasElement; bars: () => number } => {
  let bars = 0;
  const ctx = new Proxy({} as CanvasRenderingContext2D, {
    get: (_target, key) => (key === 'fillRect' ? () => (bars += 1) : () => undefined),
    set: () => true,
  });
  const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
  return { canvas, bars: () => bars };
};

/**
 * A phone-like shell: two columns side by side, one in the viewport and one parked to its right
 * (as the phone tier parks the panes it isn't showing), each with `lines` lines of text.
 */
const shell = (lines: number): { onScreen: HTMLElement; offScreen: HTMLElement } => {
  const column = (left: number, slot: string) => {
    const root = document.createElement('div');
    root.dataset['slot'] = slot;
    for (let i = 0; i < lines; i += 1) {
      const p = document.createElement('p');
      p.textContent = `line ${i}`;
      root.append(p);
    }
    document.body.append(root);
    const rect = new DOMRect(left, 0, window.innerWidth, window.innerHeight);
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(rect);
    for (const p of root.children) vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 0, 200, 20));
    return root;
  };
  const onScreen = column(0, 'list');
  const offScreen = column(window.innerWidth + 50, 'object');
  // jsdom has no Range#getClientRects: each text node's line box sits where its column does.
  Range.prototype.getClientRects = function (this: Range) {
    const host = this.startContainer.parentElement;
    const left = host?.closest('[data-slot="object"]') === null ? 0 : window.innerWidth + 50;
    return [new DOMRect(left, 0, 200, 20)] as unknown as DOMRectList;
  };
  return { onScreen, offScreen };
};

describe('paintWorld()', () => {
  test('no 2D canvas', () => {
    assert({
      given: 'a document whose canvases have no 2D context (jsdom has none)',
      should: 'paint nothing and say so, so the engine keeps its last world',
      actual: paintWorld(document.createElement('canvas'), document),
      expected: false,
    });
  });

  test('surfaces in the viewport', () => {
    const fills: { style: unknown; rect: number[] }[] = [];
    let fillStyle: unknown = null;
    let rect: number[] = [];
    const ctx = new Proxy({} as CanvasRenderingContext2D, {
      get: (_target, key) => {
        if (key === 'roundRect') return (...args: number[]) => (rect = args);
        if (key === 'fill') return () => fills.push({ style: fillStyle, rect });
        return () => undefined;
      },
      set: (_target, key, value) => {
        if (key === 'fillStyle') fillStyle = value;
        return true;
      },
    });
    const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
    const surface = (slot: string, background: string, box: DOMRect) => {
      const el = document.createElement('div');
      el.dataset['slot'] = slot;
      el.style.backgroundColor = background;
      el.style.borderTopLeftRadius = '12px';
      document.body.append(el);
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(box);
    };
    surface('rail', 'rgb(10, 20, 30)', new DOMRect(0, 0, 60, 400));
    surface('list', 'transparent', new DOMRect(60, 0, 200, 400));
    surface('object', 'rgb(40, 50, 60)', new DOMRect(window.innerWidth + 50, 0, 200, 400));
    paintWorld(canvas, document);
    assert({
      given: 'an opaque slot in view, a transparent one, and an opaque one parked off-screen',
      should: 'fill only the visible opaque surface, in its colour, with its corner radius',
      actual: fills,
      expected: [{ style: 'rgb(10, 20, 30)', rect: [0, 0, 60, 400, 12] }],
    });
  });

  test('a column parked off-screen', () => {
    const { offScreen } = shell(40);
    const styled = vi.spyOn(window, 'getComputedStyle');
    const { canvas } = countingCanvas();
    paintWorld(canvas, document);
    const readOffScreen = styled.mock.calls.filter(([el]) => offScreen.contains(el)).length;
    assert({
      given: 'a column wholly outside the viewport',
      should: 'not read the style of any of its text',
      actual: readOffScreen,
      expected: 0,
    });
  });

  test('text in the viewport', () => {
    shell(40);
    const styled = vi.spyOn(window, 'getComputedStyle');
    const { canvas, bars } = countingCanvas();
    paintWorld(canvas, document);
    assert({
      given: 'a column of 40 lines in the viewport and one parked beside it',
      should: 'paint one bar per visible line (plus the page fill), reading each line host’s style at most once',
      actual: { bars: bars(), styleReads: styled.mock.calls.length <= 40 + 1 + 2 },
      expected: { bars: 41, styleReads: true },
    });
  });
});
