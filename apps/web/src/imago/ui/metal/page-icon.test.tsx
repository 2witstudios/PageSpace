import { renderToString } from 'react-dom/server';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { renderIcon } from '../components/icon/icon.render';
import { imagoOrbClass } from './imago-orb/imago-orb-class';
import { agentIdOf, renderPageIcon } from './page-icon';

describe('renderPageIcon()', () => {
  test('a page', () => {
    assert({
      given: 'any page but an agent’s',
      should: 'draw its type icon',
      actual: renderToString(renderPageIcon({ icon: 'bot', size: 15 })),
      expected: renderToString(renderIcon({ name: 'bot', size: 15 })),
    });
  });

  test('an agent’s page', () => {
    assert({
      given: 'an agent page',
      should: 'draw the agent’s orb at glyph size instead',
      actual: renderToString(renderPageIcon({ icon: 'bot', size: 15, agentId: 'a1' })),
      expected: `<canvas class="${imagoOrbClass('glyph', false)}" data-imago-orb="glyph" aria-hidden="true"></canvas>`,
    });
  });
});

describe('agentIdOf()', () => {
  test('agent pages only', () => {
    assert({
      given: 'an agent page and a document',
      should: 'name the agent, and nothing for the document',
      actual: [agentIdOf({ id: 'a1', type: 'AI_CHAT' }), agentIdOf({ id: 'p1', type: 'DOCUMENT' })],
      expected: ['a1', undefined],
    });
  });
});
