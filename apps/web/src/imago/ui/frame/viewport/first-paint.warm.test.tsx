// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { renderToString } from 'react-dom/server';
import { mount, unmountAll } from '../../test-support/dom';
import { FirstPaint } from './first-paint';

const warm = vi.hoisted(() => vi.fn());
vi.mock('../phone/use-warm-document-editor', () => ({ useWarmDocumentEditor: warm }));

const windowOf = (width: number) => vi.stubGlobal('matchMedia', (query: string) => ({
  matches: width >= Number(/min-width:\s*(\d+)/.exec(query)?.[1] ?? 0) && width <= Number(/max-width:\s*([\d.]+)/.exec(query)?.[1] ?? Infinity),
  addEventListener: () => {},
  removeEventListener: () => {},
}));

const lastAsked = (): unknown => warm.mock.lastCall?.[0];

afterEach(() => {
  unmountAll();
  warm.mockReset();
  vi.unstubAllGlobals();
});

describe('FirstPaint, the head start', () => {
  test('each window', () => {
    const askedAt = (width: number) => {
      windowOf(width);
      mount(<FirstPaint tier="phone"><p /></FirstPaint>);
      return lastAsked();
    };
    assert({
      given: 'a phone, a tablet and a desktop window, all served the phone frame',
      should: 'fetch the editor ahead on the phone only',
      actual: [390, 820, 1440].map(askedAt),
      expected: [true, false, false],
    });
  });

  test('before hydration', () => {
    windowOf(390);
    renderToString(<FirstPaint tier="phone"><p /></FirstPaint>);
    assert({ given: 'a phone frame that is not hydrated', should: 'not ask yet', actual: lastAsked(), expected: false });
  });
});
