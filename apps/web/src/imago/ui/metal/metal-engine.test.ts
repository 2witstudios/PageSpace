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
/** Calls the WebGL stub answers differently, by method name. */
let glOverrides: Record<string, (...args: unknown[]) => unknown> = {};
/** Whether the browser offers WebGL2 at all. */
let webgl2 = true;
/** Orb canvases whose 2D context the browser refuses. */
let no2d = new WeakSet<HTMLCanvasElement>();
/** Each copy from the shared canvas into an orb: drawImage's source y and height. */
let copies: { sy: number; sh: number }[] = [];

/** A WebGL2 context that accepts every call and counts the draws. */
const fakeGl = (): WebGL2RenderingContext =>
  new Proxy({} as WebGL2RenderingContext, {
    get: (_target, key) => {
      if (key === 'drawArrays') return () => (draws += 1);
      if (typeof key === 'string' && key in glOverrides) return glOverrides[key];
      return () => ({});
    },
  });

/** A 2D context that accepts every call; the studio reads one pixel back from it. */
const fake2d = (): CanvasRenderingContext2D =>
  new Proxy({} as CanvasRenderingContext2D, {
    get: (_target, key) => {
      if (key === 'getImageData') return () => ({ data: [128, 128, 128, 255] });
      if (key === 'drawImage') return (_src: unknown, _sx: number, sy: number, _sw: number, sh: number) => copies.push({ sy, sh });
      return () => undefined;
    },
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
  glOverrides = {};
  webgl2 = true;
  no2d = new WeakSet();
  copies = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
    if (kind === 'webgl2') {
      return webgl2 ? fakeGl() : null;
    }
    return no2d.has(this) ? null : fake2d();
  } as HTMLCanvasElement['getContext']);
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

/** The engine's shared WebGL canvas: the one that asked for a webgl2 context. */
const sharedCanvas = (): HTMLCanvasElement => {
  const spy = vi.mocked(HTMLCanvasElement.prototype.getContext);
  return spy.mock.contexts[spy.mock.calls.findIndex(([kind]) => kind === 'webgl2')] as HTMLCanvasElement;
};

/** A fresh engine with nothing registered yet. */
const startEngine = async () => {
  const { getMetalEngine } = await import('./metal-engine');
  return getMetalEngine();
};

/** Registers an orb on a fresh canvas in the page and lets its first frame land. */
const mount = async (mode: 'live' | 'still', prepare?: (canvas: HTMLCanvasElement) => void) => {
  const engine = await startEngine();
  if (engine === null) throw new Error('no engine');
  const canvas = document.createElement('canvas');
  prepare?.(canvas);
  document.body.append(canvas);
  const onLost = vi.fn();
  const unregister = engine.register(canvas, mode, onLost);
  await vi.advanceTimersByTimeAsync(50);
  return { engine, canvas, onLost, unregister };
};

/** The frames drawn over the next `ms`. */
const framesOver = async (ms: number): Promise<number> => {
  const before = draws;
  await vi.advanceTimersByTimeAsync(ms);
  return draws - before;
};

describe('getMetalEngine() without a usable GPU', () => {
  test('no WebGL2', async () => {
    webgl2 = false;
    assert({
      given: 'a browser that offers no WebGL2 context',
      should: 'give no engine, so orbs fall back to their static look',
      actual: await startEngine(),
      expected: null,
    });
  });

  test('no shader object', async () => {
    glOverrides = { createShader: () => null };
    assert({
      given: 'a context that cannot create a shader',
      should: 'give no engine',
      actual: await startEngine(),
      expected: null,
    });
  });

  test('a shader that does not compile', async () => {
    glOverrides = { getShaderParameter: () => false, getShaderInfoLog: () => null };
    assert({
      given: 'a fragment shader the driver rejects',
      should: 'give no engine',
      actual: await startEngine(),
      expected: null,
    });
  });

  test('a program that does not link', async () => {
    glOverrides = { getProgramParameter: () => false, getProgramInfoLog: () => null };
    assert({
      given: 'shaders that compile but do not link',
      should: 'give no engine',
      actual: await startEngine(),
      expected: null,
    });
  });

  test('the same engine twice', async () => {
    const first = await startEngine();
    const second = await startEngine();
    assert({
      given: 'two orbs asking for the engine',
      should: 'share the one engine and its one WebGL context',
      actual: first !== null && first === second,
      expected: true,
    });
  });
});

describe('MetalEngine.register()', () => {
  test('a canvas with no 2D context', async () => {
    const { onLost } = await mount('live', (canvas) => no2d.add(canvas));
    assert({
      given: 'an orb canvas the browser gives no 2D context',
      should: 'report the orb lost at once and draw nothing for it',
      actual: { lost: onLost.mock.calls, frames: draws },
      expected: { lost: [[true]], frames: 0 },
    });
  });

  test('unregistering', async () => {
    const { unregister } = await mount('live');
    unregister();
    assert({
      given: 'a live orb that unmounts',
      should: 'stop drawing it',
      actual: await framesOver(1000),
      expected: 0,
    });
  });

  test('a large orb', async () => {
    await mount('still', (canvas) => vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 400)));
    assert({
      given: 'an orb larger than the shared canvas (300 x 150 by default)',
      should: 'grow the shared canvas to fit and copy the whole orb out of it',
      actual: { shared: [sharedCanvas().width, sharedCanvas().height], copy: copies.at(-1) },
      expected: { shared: [400, 400], copy: { sy: 0, sh: 400 } },
    });
  });

  test('an orb with no size yet', async () => {
    let rect = new DOMRect(0, 0, 0, 0);
    const { canvas } = await mount('still', (c) => vi.spyOn(c, 'getBoundingClientRect').mockImplementation(() => rect));
    const whileCollapsed = draws;
    rect = new DOMRect(0, 0, 24, 24);
    window.dispatchEvent(new Event('resize'));
    const onceSized = await framesOver(200);
    assert({
      given: 'a still orb in a collapsed container that later gets a size',
      should: 'draw nothing while it has no size and draw it once it does',
      actual: { whileCollapsed, onceSized: onceSized >= 1, size: [canvas.width, canvas.height] },
      expected: { whileCollapsed: 0, onceSized: true, size: [24, 24] },
    });
  });
});

describe('MetalEngine with a lost WebGL context', () => {
  test('lost, then restored', async () => {
    const { onLost } = await mount('live');
    sharedCanvas().dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    const whileLost = await framesOver(1000);
    const late = vi.fn();
    const engine = await import('./metal-engine').then((m) => m.getMetalEngine());
    const lateCanvas = document.createElement('canvas');
    document.body.append(lateCanvas);
    engine?.register(lateCanvas, 'live', late);
    sharedCanvas().dispatchEvent(new Event('webglcontextrestored'));
    const restored = await framesOver(1000);
    assert({
      given: 'the GPU dropping the shared context and later restoring it',
      should: 'mark every orb lost (including one mounted meanwhile), draw nothing while lost, then draw again',
      actual: { first: onLost.mock.calls, late: late.mock.calls, whileLost, restored: restored > 0 },
      expected: { first: [[true], [false]], late: [[true], [false]], whileLost: 0, restored: true },
    });
  });
});

describe('MetalEngine reacting to the page', () => {
  test('reduced motion', async () => {
    media = { '(prefers-reduced-motion: reduce)': true };
    await mount('live');
    assert({
      given: 'a viewer who prefers reduced motion',
      should: 'draw a live orb once and then hold it still',
      actual: await framesOver(2000),
      expected: 0,
    });
  });

  test('a still orb hovered', async () => {
    const { canvas } = await mount('still');
    canvas.parentElement?.dispatchEvent(new Event('pointerenter'));
    const hovered = await framesOver(1000);
    const settled = (await framesOver(1000), await framesOver(1000));
    assert({
      given: 'the pointer entering a still orb',
      should: 'come alive at the full rate for a moment and then settle',
      actual: { hovered: hovered >= 55, settled },
      expected: { hovered: true, settled: 0 },
    });
  });

  test('a still orb pressed', async () => {
    const { canvas } = await mount('still');
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 40, clientY: 40 }));
    canvas.dispatchEvent(new Event('pointerdown'));
    assert({
      given: 'a press on a still orb with the pointer over it',
      should: 'animate it',
      actual: (await framesOver(1000)) >= 55,
      expected: true,
    });
  });

  test('a theme change', async () => {
    await mount('still', (canvas) => (canvas.dataset['orbSurface'] = 'dark'));
    const before = await framesOver(500);
    document.documentElement.setAttribute('data-theme', 'dark');
    const after = await framesOver(500);
    document.documentElement.removeAttribute('data-theme');
    assert({
      given: 'a still orb on a dark surface when the theme changes',
      should: 'redraw it in the new studio',
      actual: { before, after: after >= 1 },
      expected: { before: 0, after: true },
    });
  });

  test('scrolled back into view', async () => {
    const { canvas } = await mount('live');
    observers.forEach((callback) => callback([{ target: canvas, isIntersecting: false }]));
    const away = await framesOver(500);
    observers.forEach((callback) => callback([{ target: document.body, isIntersecting: true }, { target: canvas, isIntersecting: true }]));
    const back = await framesOver(500);
    assert({
      given: 'a live orb scrolled out and back into the viewport (among other observed nodes)',
      should: 'draw nothing while away and resume when back',
      actual: { away, back: back > 0 },
      expected: { away: 0, back: true },
    });
  });

  test('the tab shown again', async () => {
    await mount('live');
    hidden = true;
    await vi.advanceTimersByTimeAsync(5000);
    const whileHidden = await framesOver(1000);
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    const shown = await framesOver(1000);
    assert({
      given: 'a hidden tab that becomes visible after a quiet spell',
      should: 'resume at the full rate, as after any input',
      actual: { whileHidden, shown: shown >= 55 },
      expected: { whileHidden: 0, shown: true },
    });
  });

  test('typing to Imago', async () => {
    const chat = document.createElement('div');
    chat.dataset['imagoChat'] = '';
    const composer = document.createElement('textarea');
    const button = document.createElement('button');
    chat.append(composer, button);
    const outside = document.createElement('input');
    document.body.append(chat, outside);
    vi.spyOn(composer, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 400, 300, 40));
    await mount('live');
    await vi.advanceTimersByTimeAsync(5000);
    const quiet = await framesOver(1000);
    outside.focus();
    button.focus();
    const elsewhere = await framesOver(1000);
    composer.focus();
    const listening = await framesOver(1000);
    composer.blur();
    await vi.advanceTimersByTimeAsync(5000);
    const afterBlur = await framesOver(1000);
    assert({
      given: 'a live orb gone quiet, then focus moving outside the chat, to a chat button, to the composer, and away',
      should: 'stay idle until the composer is focused, listen at the full rate, and go quiet again after',
      actual: { quiet: quiet <= 25, elsewhere: elsewhere <= 25, listening: listening >= 55, afterBlur: afterBlur <= 25 },
      expected: { quiet: true, elsewhere: true, listening: true, afterBlur: true },
    });
  });

  test('scrolling after a quiet spell', async () => {
    await mount('live');
    await vi.advanceTimersByTimeAsync(5000);
    const quiet = await framesOver(1000);
    window.dispatchEvent(new Event('scroll'));
    const scrolled = await framesOver(1000);
    assert({
      given: 'a live orb gone quiet when the viewer scrolls',
      should: 'treat the scroll as input and return to the full rate',
      actual: { quiet: quiet <= 25, scrolled: scrolled >= 55 },
      expected: { quiet: true, scrolled: true },
    });
  });

  test('the pointer leaving the page', async () => {
    await mount('live');
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 20, clientY: 20 }));
    document.dispatchEvent(new Event('pointerleave'));
    assert({
      given: 'the pointer moving and then leaving the page',
      should: 'keep drawing at the full rate (the move was input)',
      actual: (await framesOver(1000)) >= 55,
      expected: true,
    });
  });

  test('another agent thinking', async () => {
    const { engine, canvas } = await mount('live');
    await vi.advanceTimersByTimeAsync(5000);
    const quiet = await framesOver(1000);
    engine.setMood(canvas, 'thinking');
    await vi.advanceTimersByTimeAsync(5000);
    const thinking = await framesOver(1000);
    engine.setMood(canvas, 'idle');
    await vi.advanceTimersByTimeAsync(5000);
    const after = await framesOver(1000);
    assert({
      given: 'a live orb gone quiet, then given a thinking mood of its own, then an idle one',
      should: 'keep the full rate while its agent thinks and go quiet again after',
      actual: { quiet: quiet <= 25, thinking: thinking >= 55, after: after <= 25 },
      expected: { quiet: true, thinking: true, after: true },
    });
  });
});
