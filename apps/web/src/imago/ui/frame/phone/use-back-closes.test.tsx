// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';
// First, as Next runs it: before the router listens.
import '../../../../../instrumentation-client';
import { useBackCloses } from './use-back-closes';

// apps/web/instrumentation-client.ts sets it up beside the listener; under vitest it is the server's build.
vi.mock('@sentry/nextjs', () => ({
  init: vi.fn(), breadcrumbsIntegration: vi.fn(), makeFetchTransport: vi.fn(), captureRouterTransitionStart: vi.fn(),
}));

/** The browser's part: which entry is current, and the pop a step makes. */
const browser = { index: 5, steps: [] as number[] };
const navigation = Object.defineProperty(new EventTarget(), 'currentEntry', { get: () => ({ index: browser.index }) });

const pop = () => act(() => { window.dispatchEvent(new PopStateEvent('popstate', { state: {} })); });
const travel = (by: number, announced = true) => {
  const from = { index: browser.index };
  browser.index += by;
  if (announced) navigation.dispatchEvent(Object.assign(new Event('currententrychange'), { navigationType: 'traverse', from }));
  pop();
};

/** Next's router: a listener on window, there before the drawer's. */
const router = vi.fn();
const closed = vi.fn();

const Probe = () => {
  useBackCloses(closed);
  return null;
};

beforeEach(() => {
  browser.index = 5;
  browser.steps = [];
  Object.defineProperty(window, 'navigation', { configurable: true, value: navigation });
  vi.spyOn(window.history, 'go').mockImplementation((by = 0) => { browser.steps.push(by); });
  window.addEventListener('popstate', router);
});

afterEach(() => {
  // Our own step, if one is still owed.
  travel(browser.steps.at(-1) ?? 0);
  unmountAll();
  window.removeEventListener('popstate', router);
  Reflect.deleteProperty(window, 'navigation');
  vi.restoreAllMocks();
  router.mockClear();
  closed.mockClear();
});

describe('useBackCloses', () => {
  for (const { name, by } of [{ name: 'Back', by: -1 }, { name: 'Forward', by: 1 }, { name: 'a Back of two', by: -2 }]) {
    test(`${name} with the sidebar open`, () => {
      mount(<Probe />);
      travel(by);
      assert({
        given: `${name} with the sidebar open`,
        should: 'close it, return to the same entry and leave the router out of it',
        actual: { closed: closed.mock.calls.length, steps: browser.steps, router: router.mock.calls.length },
        expected: { closed: 1, steps: [-by], router: 0 },
      });
    });
  }

  test('the step back to where it was', () => {
    mount(<Probe />);
    travel(-1);
    travel(1);
    const ours = { closed: closed.mock.calls.length, steps: [...browser.steps], router: router.mock.calls.length };
    travel(-1);
    assert({
      given: 'our own step returning, then another Back',
      should: 'say nothing of the first and close on the second',
      actual: { ours, then: closed.mock.calls.length },
      expected: { ours: { closed: 1, steps: [1], router: 0 }, then: 2 },
    });
  });

  test('a second Back before our own step lands', () => {
    mount(<Probe />);
    travel(-1);
    travel(-1);
    travel(browser.steps[0] ?? 0);
    travel(browser.steps[1] ?? 0);
    assert({
      given: 'two quick Backs, then our steps landing',
      should: 'end where it was, closed once, the router told nothing',
      actual: { at: browser.index, steps: browser.steps, closed: closed.mock.calls.length, router: router.mock.calls.length },
      expected: { at: 5, steps: [1, 1], closed: 1, router: 0 },
    });
    browser.steps = [];
  });

  test('a page opening before our own step lands', () => {
    mount(<Probe />);
    travel(-1);
    unmountAll();
    navigation.dispatchEvent(Object.assign(new Event('currententrychange'), { navigationType: 'push', from: { index: 4 } }));
    travel(-1);
    assert({
      given: 'the tapped page opening over the entry we were returning to, then a Back',
      should: 'leave that Back to the router',
      actual: router.mock.calls.length,
      expected: 1,
    });
    browser.steps = [];
  });

  test('our step landing after the sidebar has gone', () => {
    const root = mount(<Probe />);
    travel(-1);
    unmountAll();
    travel(1);
    const ours = router.mock.calls.length;
    travel(-1);
    assert({
      given: `the sidebar unmounted (${root.childElementCount} nodes) before the step returns, then a Back`,
      should: 'keep only our step from the router',
      actual: { ours, then: router.mock.calls.length },
      expected: { ours: 0, then: 1 },
    });
    browser.steps = [];
  });

  test('without the Navigation API', () => {
    Reflect.deleteProperty(window, 'navigation');
    mount(<Probe />);
    travel(-1, false);
    assert({ given: 'a pop with no direction', should: 'take it for Back', actual: browser.steps, expected: [1] });
  });

  test('a link to a place on this page', () => {
    mount(<Probe />);
    navigation.dispatchEvent(Object.assign(new Event('currententrychange'), { navigationType: 'push', from: { index: 4 } }));
    pop();
    assert({
      given: 'the pop a hash link makes',
      should: 'leave it to the router',
      actual: { closed: closed.mock.calls.length, steps: browser.steps, router: router.mock.calls.length },
      expected: { closed: 0, steps: [], router: 1 },
    });
  });

  test('with no sidebar', () => {
    travel(-1);
    assert({
      given: 'Back with no sidebar open',
      should: 'leave it to the router',
      actual: { closed: closed.mock.calls.length, steps: browser.steps, router: router.mock.calls.length },
      expected: { closed: 0, steps: [], router: 1 },
    });
  });

  test('what it leaves on the window', () => {
    const before = 'imagoBeforePop' in window;
    mount(<Probe />);
    const open = 'imagoBeforePop' in window;
    travel(-1);
    unmountAll();
    const stepping = 'imagoBeforePop' in window;
    travel(1);
    assert({
      given: 'the sidebar opened, closed by Back and gone, then our step landing',
      should: 'be there only from the opening to the landing',
      actual: { before, open, stepping, after: 'imagoBeforePop' in window },
      expected: { before: false, open: true, stepping: true, after: false },
    });
    browser.steps = [];
  });
});
