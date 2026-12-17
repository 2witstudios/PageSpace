// @vitest-environment jsdom
// The engine's cost, measured: the real MetalEngine runs against a counting WebGL stub and fake
// rAF (60Hz) for ten simulated seconds, and the test counts the frames it renders and the times
// it repaints the world. These are the budgets in docs/imago/liquid-metal-engine.md §6.
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';

const paintWorld = vi.fn(() => true);
vi.mock('./metal-world', () => ({ paintWorld }));

type Counts = { frames: number; worldPaints: number };

let draws = 0;
let media: Record<string, boolean> = {};
let observers: ((entries: { target: Element; isIntersecting: boolean }[]) => void)[] = [];
let hidden = false;

/** A WebGL2 context that accepts every call and counts the draws. */
const fakeGl = (): WebGL2RenderingContext =>
  new Proxy({} as WebGL2RenderingContext, {
    get: (_target, key) => {
      if (key === 'drawArrays') return () => (draws += 1);
      return () => ({});
    },
  });

/** A 2D context that accepts every call; the studio reads one pixel back from it. */
const fake2d = (): CanvasRenderingContext2D =>
  new Proxy({} as CanvasRenderingContext2D, {
    get: (_target, key) => (key === 'getImageData' ? () => ({ data: [128, 128, 128, 255] }) : () => undefined),
    set: () => true,
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'setTimeout', 'clearTimeout', 'Date'] });
  vi.resetModules();
  draws = 0;
  paintWorld.mockClear();
  media = {};
  observers = [];
  hidden = false;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((kind: string) =>
    kind === 'webgl2' ? fakeGl() : fake2d()) as HTMLCanvasElement['getContext']);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 24, 24));
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  window.matchMedia = ((query: string) => ({
    matches: media[query] === true,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  window.IntersectionObserver = class {
    constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
      observers.push(callback);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

type Scenario = {
  readonly coarse?: boolean;
  readonly streaming?: boolean;
  readonly mode?: 'live' | 'still';
  /** Something the viewer does, every this many ms. */
  readonly inputEvery?: number;
  readonly before?: (canvas: HTMLCanvasElement) => void;
};

/** Ten seconds with one orb on screen; while streaming the reply mutates the DOM every 50ms. */
const run = async ({ coarse = false, streaming = false, mode = 'live', inputEvery, before }: Scenario): Promise<Counts> => {
  media = { '(pointer: coarse)': coarse };
  const store = await import('../store/store');
  const { getMetalEngine } = await import('./metal-engine');
  if (streaming) {
    const state = store.getUiState();
    store.setUiState({ ...state, resources: { ...state.resources, streamingPhase: 'speaking' } });
  }
  const engine = getMetalEngine();
  if (engine === null) throw new Error('no engine');
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  engine.register(canvas, mode, () => undefined);
  before?.(canvas);
  // Let the first registration frame and its world paint land, then count from zero.
  await vi.advanceTimersByTimeAsync(50);
  draws = 0;
  paintWorld.mockClear();
  for (let t = 0; t < 10_000; t += 50) {
    if (streaming) document.body.append(document.createTextNode('token '));
    if (inputEvery !== undefined && t % inputEvery === 0) window.dispatchEvent(new Event('pointerdown'));
    await vi.advanceTimersByTimeAsync(50);
  }
  return { frames: draws, worldPaints: paintWorld.mock.calls.length };
};

describe('MetalEngine cost over 10s at 60Hz', () => {
  test('desktop, streaming a reply', async () => {
    const counts = await run({ streaming: true });
    assert({
      given: 'a fine pointer and a reply streaming into the DOM',
      should: 'look the same as before: every frame drawn, the world repainted at most 4 times a second',
      actual: counts.frames >= 600 && counts.worldPaints <= 41,
      expected: true,
    });
  });

  test('desktop, idle with nobody touching it', async () => {
    const { frames } = await run({});
    assert({
      given: 'a live orb in the idle mood and no input for 10s',
      should: 'drop from 60fps to 20fps after 3s of quiet (about 180 + 140 frames, not 625)',
      actual: frames >= 300 && frames <= 340,
      expected: true,
    });
  });

  test('desktop, idle while the viewer works', async () => {
    const { frames } = await run({ inputEvery: 1000 });
    assert({
      given: 'input every second',
      should: 'stay at the full frame rate',
      actual: frames >= 600,
      expected: true,
    });
  });

  test('phone, idle with nobody touching it', async () => {
    const { frames } = await run({ coarse: true });
    assert({
      given: 'a coarse pointer, a live orb in the idle mood and no input for 10s',
      should: 'draw at 30fps for 2s, 15fps until 6s, then stop (about 60 + 60 frames)',
      actual: frames >= 110 && frames <= 130,
      expected: true,
    });
  });

  test('phone, streaming a reply', async () => {
    const counts = await run({ coarse: true, streaming: true });
    assert({
      given: 'a coarse pointer and a reply streaming into the DOM',
      should: 'cap at 30fps and repaint the world at most once a second',
      actual: { frames: counts.frames >= 290 && counts.frames <= 315, worldPaints: counts.worldPaints <= 11 },
      expected: { frames: true, worldPaints: true },
    });
  });

  test('phone, stopped orb wakes on touch', async () => {
    const { frames } = await run({ coarse: true, inputEvery: 9000 });
    assert({
      given: 'an orb stopped after quiet that is touched again at 9s',
      should: 'draw again at the full phone rate after the touch',
      actual: frames > 130,
      expected: true,
    });
  });

  test('hidden tab', async () => {
    const { frames, worldPaints } = await run({ before: () => (hidden = true) });
    assert({
      given: 'the document hidden',
      should: 'draw nothing and paint no world',
      actual: { frames, worldPaints },
      expected: { frames: 0, worldPaints: 0 },
    });
  });

  test('orb scrolled off-screen', async () => {
    const { frames, worldPaints } = await run({
      streaming: true,
      before: (canvas) => observers.forEach((callback) => callback([{ target: canvas, isIntersecting: false }])),
    });
    assert({
      given: 'the only orb outside the viewport while a reply streams',
      should: 'draw nothing and paint no world',
      actual: { frames, worldPaints },
      expected: { frames: 0, worldPaints: 0 },
    });
  });

  test('still orb', async () => {
    const { frames } = await run({ streaming: true, mode: 'still' });
    assert({
      given: 'a still orb (a list row) while a reply streams',
      should: 'not draw every frame',
      actual: frames,
      expected: 0,
    });
  });
});
