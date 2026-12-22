// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { Pane } from './pane';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let roots: Root[] = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots = [];
  vi.useRealTimers();
});

/** A real client root holding one Pane; render() swaps its props. */
const mount = () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = (open: boolean, right: string, children: ReactNode, middle?: 'sheet' | 'plain' | 'phone') =>
    act(() => {
      root.render(h(Pane, { slot: 'object', layout: { placement: open ? 'inline' : 'hidden', left: '0px', right, interactive: open }, middle, children }));
    });
  const pane = (): HTMLElement => {
    const element = container.firstElementChild;
    if (!(element instanceof HTMLElement)) throw new Error('no pane rendered');
    return element;
  };
  const finish = () => act(() => vi.advanceTimersByTime(340));
  return { render, pane, finish };
};

describe('Pane', () => {
  test('the sheet stays mounted if an exit reverses or the same host docks', () => {
    const { render, pane, finish } = mount();
    const content = h('input', { defaultValue: 'draft' });
    render(true, '0px', content, 'sheet');
    const host = pane().querySelector('input');
    render(false, '100%', content, 'plain');
    const exit = [pane().querySelector('.floating-sheet') !== null, pane().classList.contains('overflow-clip')];
    render(true, '0px', content, 'sheet');
    const reversed = [pane().querySelector('input') === host, pane().classList.contains('overflow-visible')];
    render(true, '300px', content, 'plain');
    finish();
    assert({
      given: 'a floating pane closing, reopening during its exit, then docking',
      should: 'clip the outgoing sheet, restore the outward shadow on reversal, and keep the live host when docking',
      actual: [exit, reversed, pane().querySelector('input') === host, pane().querySelector('.floating-sheet') === null],
      expected: [[true, true], [true, true], true, true],
    });
  });

  test('closing keeps the last children until the width transition ends', () => {
    const { render, pane, finish } = mount();
    render(true, '300px', h('p', null, 'tree'));
    render(false, '100%', null);
    const during = pane().innerHTML;
    const inertDuring = pane().hasAttribute('inert');
    finish();

    assert({
      given: 'an open pane closed with no children',
      should: 'keep showing its last children while it slides shut, then drop them',
      actual: [during, inertDuring, pane().getAttribute('aria-hidden'), pane().innerHTML],
      expected: ['<p>tree</p>', true, 'true', ''],
    });
  });

  test('reopening before the transition ends', () => {
    const { render, pane, finish } = mount();
    render(true, '300px', h('p', null, 'old'));
    render(false, '100%', null);
    render(true, '300px', h('p', null, 'new'));
    finish();

    assert({
      given: 'a closing pane opened again with new children before it finished',
      should: 'show the new children, reachable, and keep them after the transition',
      actual: [pane().innerHTML, pane().hasAttribute('inert'), pane().hasAttribute('aria-hidden')],
      expected: ['<p>new</p>', false, false],
    });
  });

  test('an open pane follows its children', () => {
    const { render, pane, finish } = mount();
    render(true, '260px', h('p', null, 'one'));
    render(true, '300px', h('p', null, 'two'));
    finish();

    assert({
      given: 'an open pane whose width and children change',
      should: 'show the current children and never drop them on transitionend',
      actual: pane().innerHTML,
      expected: '<p>two</p>',
    });
  });

  test('the same node across stages', () => {
    const { render, pane } = mount();
    render(true, '300px', h('p', null, 'list'));
    const before = pane();
    render(false, '100%', null);
    render(true, '260px', h('p', null, 'tree'));

    assert({
      given: 'a pane opened, closed and reopened at another width',
      should: 'stay one mounted node that only changes its bounds',
      actual: [pane() === before, pane().style.right === '260px'],
      expected: [true, true],
    });
  });

  test('after the transition a closed pane shows its current children', () => {
    const { render, pane, finish } = mount();
    render(true, '360px', h('p', null, 'document'));
    render(false, '100%', h('p', null, 'route'));
    const during = pane().innerHTML;
    finish();

    assert({
      given: 'a pane closed with new children (the route below the shell)',
      should: 'keep the last open children while closing, then show the current ones',
      actual: [during, pane().innerHTML],
      expected: ['<p>document</p>', '<p>route</p>'],
    });
  });

  test('a pane that starts closed', () => {
    const { render, pane } = mount();
    render(false, '100%', h('p', null, 'route'));
    render(false, '100%', h('p', null, 'next route'));

    assert({
      given: 'a pane that was never open',
      should: 'hold nothing back and show its current children, out of reach',
      actual: [pane().innerHTML, pane().hasAttribute('inert')],
      expected: ['<p>next route</p>', true],
    });
  });

  test('the route stays mounted through a close', () => {
    const { render, pane, finish } = mount();
    const route = h('p', null, 'route');
    render(true, '360px', route);
    const node = pane().firstElementChild;
    render(false, '100%', route);
    finish();

    assert({
      given: 'the same children element kept across open, close and transitionend',
      should: 'keep the same DOM node mounted, never dropping and remounting it',
      actual: pane().firstElementChild === node && node !== null,
      expected: true,
    });
  });

  test('reduced motion', () => {
    // jsdom has no transitions; what reduced motion changes is the duration,
    // so the stylesheet must keep transitionend firing (a real browser proof
    // is recorded in the handoff).
    const css = readFileSync(join(__dirname, '../../../../app/(imago)/globals.css'), 'utf8');
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    const { render, pane, finish } = mount();
    render(true, '300px', h('p', null, 'tree'));
    render(false, '100%', null);
    finish();

    assert({
      given: 'prefers-reduced-motion and a pane closing',
      should: 'cut transitions to 0.01ms (not 0s, which never fires transitionend) and drop the content when it ends',
      actual: [
        block.includes('transition-duration: 0.01ms !important'),
        /transition-duration:\s*0s/.test(block),
        pane().innerHTML,
      ],
      expected: [true, false, ''],
    });
  });

});
