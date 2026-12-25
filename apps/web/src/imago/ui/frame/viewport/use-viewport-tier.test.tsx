// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { ServedTierProvider, usePhone, useRememberTier, useViewportTier } from './use-viewport-tier';

type Listener = () => void;
const listeners = new Set<Listener>();
let width = 1400;

const install = () => {
  window.matchMedia = ((query: string) => {
    const max = Number(/max-width: ([\d.]+)px/.exec(query)?.[1]);
    return {
      get matches() {
        return width <= max;
      },
      media: query,
      addEventListener: (_type: string, listener: Listener) => listeners.add(listener),
      removeEventListener: (_type: string, listener: Listener) => listeners.delete(listener),
    } as unknown as MediaQueryList;
  }) as typeof window.matchMedia;
};

function Probe() {
  return h('p', null, `${useViewportTier()} ${usePhone()}`);
}

afterEach(() => {
  unmountAll();
  // @ts-expect-error jsdom has no matchMedia by default
  delete window.matchMedia;
  listeners.clear();
  width = 1400;
});

describe('useViewportTier()', () => {
  test('without matchMedia the tier is desktop', () => {
    const view = mount(h(Probe));
    assert({ given: 'no matchMedia', should: 'be desktop and not a phone', actual: view.textContent, expected: 'desktop false' });
  });

  test('it follows the window across a boundary', () => {
    install();
    const view = mount(h(Probe));
    const before = view.textContent;
    width = 390;
    act(() => listeners.forEach((listener) => listener()));
    const after = view.textContent;
    unmountAll();
    assert({
      given: 'a window resized from 1400 to 390',
      should: 'move from desktop to phone and release its listeners',
      actual: [before, after, listeners.size],
      expected: ['desktop false', 'phone true', 0],
    });
  });

  test('the served frame and the window', async () => {
    install();
    width = 1400;
    const tree = h(ServedTierProvider, { value: 'phone' }, h(Probe));
    const container = document.createElement('div');
    container.innerHTML = renderToString(tree);
    const served = container.textContent;
    const errors: unknown[] = [];
    const root = await act(async () => hydrateRoot(container, tree, { onRecoverableError: (error) => errors.push(error) }));
    const hydrated = container.textContent;
    act(() => root.unmount());
    assert({
      given: 'a page served for a phone, opened in a 1400px window',
      should: 'draw the phone on the server, hydrate it as served, then follow the window',
      actual: [served, hydrated, errors.length],
      expected: ['phone true', 'desktop false', 0],
    });
  });
});

describe('useRememberTier()', () => {
  test('the next page load', () => {
    const remembered = () => /imago-tier=(\w+)/.exec(document.cookie)?.[1];
    function Remember({ hydrated }: { hydrated: boolean }) {
      useRememberTier(useViewportTier(), hydrated);
      return null;
    }
    install();
    width = 390;
    mount(h(Remember, { hydrated: false }));
    const before = remembered();
    mount(h(Remember, { hydrated: true }));
    const upright = remembered();
    width = 844;
    act(() => listeners.forEach((listener) => listener()));
    assert({
      given: 'a phone before and after hydration, then turned on its side past the phone boundary',
      should: 'remember only a measured window, and follow it when it turns',
      actual: [before, upright, remembered()],
      expected: [undefined, 'phone', 'desktop'],
    });
  });
});
