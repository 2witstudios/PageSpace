import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import { renderPane } from './pane.render';

const visible = { placement: 'inline', left: '0px', right: '40%', interactive: true } as const;
const hidden = { placement: 'hidden', left: '0px', right: '100%', interactive: false } as const;

describe('renderPane()', () => {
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
