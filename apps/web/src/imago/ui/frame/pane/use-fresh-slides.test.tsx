// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ResizeHandle } from '../pane-resize/resize-handle';
import { releaseSlides, useFreshSlides } from './use-fresh-slides';

/** jsdom runs no transitions: these stand in for the browser's, already part-way when first seen. */
class Slide {
  playState = 'running';
  currentTime = 270;
  effect: KeyframeEffect;
  constructor(target: Element) {
    this.effect = Object.assign(new KeyframeEffect(target, null), { target });
  }
  pause() { this.playState = 'paused'; }
  play() { this.playState = 'running'; }
}

const state = ({ playState, currentTime }: Slide) => `${playState} at ${currentTime}`;

let frames: Map<number, () => void>;
let running: Slide[];
let root: Root;
let container: HTMLElement;

const paint = () => {
  const due = [...frames.values()];
  frames.clear();
  for (const frame of due) frame();
};

const Probe = ({ layout }: { readonly layout: string }) => {
  const ref = useRef<HTMLDivElement>(null);
  useFreshSlides(ref, layout);
  return (
    <div ref={ref}>
      <div className="workspace-motion" data-slot="object"><div className="floating-sheet" /></div>
      <ResizeHandle column="left" width={300} edge="300px" max={480} onResize={() => {}} />
      <p />
    </div>
  );
};
const draw = (layout: string) => act(() => root.render(<Probe layout={layout} />));
const start = (selector: string) => {
  const slide = new Slide(container.querySelector(selector)!);
  running.push(slide);
  return slide;
};

beforeEach(() => {
  frames = new Map();
  running = [];
  let id = 0;
  vi.stubGlobal('KeyframeEffect', class {});
  vi.stubGlobal('requestAnimationFrame', (frame: () => void) => { frames.set(id += 1, frame); return id; });
  vi.stubGlobal('cancelAnimationFrame', (at: number) => frames.delete(at));
  Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => running });
  container = document.createElement('div');
  root = createRoot(container);
  draw('closed');
  paint();
  paint();
});

afterEach(() => {
  act(() => root.unmount());
  Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

describe('useFreshSlides', () => {
  test('a new layout on a slow device', () => {
    draw('open');
    const [pane, sheet] = [start('.workspace-motion'), start('.floating-sheet')];
    paint();
    const first = [pane, sheet].map(state);
    paint();
    assert({
      given: 'slides already most of the way through at the first paint',
      should: 'show their first frame, then run together from there',
      actual: { first, second: [pane, sheet].map(state) },
      expected: { first: ['paused at 0', 'paused at 0'], second: ['running at 0', 'running at 0'] },
    });
  });

  test('another layout while a slide is under way', () => {
    draw('open');
    const pane = start('.workspace-motion');
    paint();
    paint();
    pane.currentTime = 160;
    draw('narrow');
    const sheet = start('.floating-sheet');
    paint();
    assert({
      given: 'one slide half done and one just started',
      should: 'hold only the new one',
      actual: [state(pane), state(sheet)],
      expected: ['running at 160', 'paused at 0'],
    });
  });

  test('a layout replaced while its slides are held', () => {
    draw('open');
    const pane = start('.workspace-motion');
    paint();
    draw('closed');
    assert({ given: 'a second tap in the same frame', should: 'leave nothing held', actual: state(pane), expected: 'running at 0' });
  });

  test('a resize that starts while slides are held', () => {
    draw('open');
    const sheet = start('.floating-sheet');
    paint();
    releaseSlides();
    const released = state(sheet);
    sheet.pause();
    paint();
    assert({
      given: 'the slides let go early, then stopped by the resize',
      should: 'leave them to the resize',
      actual: { released, after: state(sheet) },
      expected: { released: 'running at 0', after: 'paused at 0' },
    });
  });

  test('the divider pressed while slides are held', () => {
    HTMLElement.prototype.setPointerCapture = () => {};
    const divider = (type: string) => act(() => {
      container.querySelector('[role="separator"]')?.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));
    });
    draw('open');
    const sheet = start('.floating-sheet');
    paint();
    divider('pointerdown');
    paint();
    const during = state(sheet);
    divider('pointerup');
    assert({
      given: 'a drag begun in the one frame of the hold',
      should: 'keep the sheet still until the drag ends, then let it go on',
      actual: { during, after: state(sheet) },
      expected: { during: 'paused at 0', after: 'running at 0' },
    });
  });

  test('a slide something else holds', () => {
    draw('open');
    const pane = start('.workspace-motion');
    pane.pause();
    paint();
    paint();
    assert({ given: 'a slide paused before its first frame', should: 'leave it as it is', actual: state(pane), expected: 'paused at 270' });
  });

  test('the frame going away', () => {
    draw('open');
    const pane = start('.workspace-motion');
    paint();
    act(() => root.unmount());
    root = createRoot(container);
    assert({ given: 'an unmount while slides are held', should: 'let them go', actual: state(pane), expected: 'running at 0' });
  });

  test('other motion in the frame', () => {
    draw('open');
    const other = start('p');
    paint();
    assert({ given: 'an animation that is not a pane’s', should: 'leave it be', actual: state(other), expected: 'running at 270' });
  });

  test('the same layout drawn again', () => {
    draw('open');
    paint();
    paint();
    draw('open');
    assert({ given: 'no change of layout', should: 'ask for no frame', actual: frames.size, expected: 0 });
  });
});
