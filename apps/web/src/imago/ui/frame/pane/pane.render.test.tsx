import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import { renderPane } from './pane.render';
import { useShown } from './shown';

const visible = { placement: 'inline', left: '0px', right: '40%', interactive: true } as const;
const hidden = { placement: 'hidden', left: '0px', right: '100%', interactive: false } as const;

const ShownProbe = () => h('p', null, useShown() ? 'seen' : 'not seen');

describe('renderPane()', () => {
  test('what its content knows about being seen', () => {
    const shown = (layout: typeof visible | typeof hidden) =>
      renderToString(renderPane({ layout, slot: 'chat', raised: false, content: h(ShownProbe) })).includes('<p>seen</p>');
    assert({
      given: 'the same content in an open and in a closed pane',
      should: 'tell it whether it can be seen, since it stays mounted either way',
      actual: [shown(visible), shown(hidden)],
      expected: [true, false],
    });
  });

  test('an open pane', () => {
    const html = renderToString(
      renderPane({ layout: visible, slot: 'list', raised: false, content: h('p', null, 'tree') }),
    );
    assert({
      given: 'an open pane',
      should: 'carry its width, the pane motion and its content, reachable',
      actual: [
        html.includes('left:0px;right:40%'),
        html.includes('workspace-motion'),
        html.includes('<p>tree</p>'),
        html.includes('inert'),
        html.includes('aria-hidden'),
      ],
      expected: [true, true, true, false, false],
    });
  });

  test('a closed pane', () => {
    const html = renderToString(
      renderPane({ layout: hidden, slot: 'list', raised: false, content: h('p', null, 'kept') }),
    );
    assert({
      given: 'a closed pane still holding its last content',
      should: 'be inert, hidden from assistive technology, and still show the content',
      actual: [html.includes('inert=""'), html.includes('aria-hidden="true"'), html.includes('<p>kept</p>')],
      expected: [true, true, true],
    });
  });

  test('a slot name', () => {
    const html = renderToString(
      renderPane({ layout: visible, slot: 'chat', raised: false, content: null }),
    );
    assert({
      given: 'a pane for the chat slot',
      should: 'name the slot for tests and devtools',
      actual: html.includes('data-slot="chat"'),
      expected: true,
    });
  });

  test('a closing overlay keeps the material of the painted pane', () => {
    const html = renderToString(renderPane({ layout: hidden, slot: 'list', raised: true, content: h('p', null, 'kept') }));
    assert({
      given: 'a hidden target while the previous overlay is still painted',
      should: 'keep the overlay styling separate from placement and input state',
      actual: [html.includes('data-pane-overlay=""'), html.includes('data-placement="hidden"'), html.includes('inert=""')],
      expected: [true, true, true],
    });
  });
});
