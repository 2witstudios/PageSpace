// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { markColorName } from '@pagespace/lib/avatars/avatar-core';
import { AGENT_ORB_COLORS, orbColorOf } from '@pagespace/lib/agents/orb-color';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { click, mount, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';
import { ORB_COLORS_PATH } from '../../metal/agent-orb/use-agent-orb-color';
import { AgentAppearanceSection } from './agent-appearance-section';

afterEach(unmountAll);

const settle = (check: () => boolean) =>
  vi.waitFor(async () => {
    await act(async () => {});
    if (!check()) throw new Error('not yet');
  });

const open = async (chosen: string | null, refuse = false) => {
  const web = fakeWeb({
    'GET /api/user/builtin-agents': () => Response.json({ agents: [] }),
    [`GET ${ORB_COLORS_PATH}`]: () => Response.json({ colors: chosen === null ? {} : { a1: chosen } }),
    'PATCH /api/pages/a1/agent-config': () =>
      refuse ? Response.json({ error: 'You cannot edit this agent' }, { status: 403 }) : Response.json({ ok: true }),
  });
  const root = mount(
    <ImagoSWRProvider client={web.client}>
      <AgentAppearanceSection agentId="a1" />
    </ImagoSWRProvider>,
  );
  const swatches = () => [...root.querySelectorAll<HTMLButtonElement>('[aria-label="Orb color"] button')];
  const swatch = (name: string) => swatches().find((button) => button.getAttribute('aria-label') === name) as HTMLButtonElement;
  const automatic = () => [...root.querySelectorAll('button')].find((button) => button.textContent?.includes('automatic')) as HTMLButtonElement;
  const orb = () => root.querySelector<HTMLElement>('[data-imago-orb="hero"]')?.dataset['orbColor'];
  const picked = () => swatches().filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.getAttribute('aria-label'));
  await settle(() => orb() !== undefined && !swatch('Red').disabled);
  return { root, web, swatches, swatch, automatic, orb, picked };
};

describe('AgentAppearanceSection', () => {
  test('an agent nobody coloured', async () => {
    const { swatches, automatic, orb, picked } = await open(null);
    assert({
      given: 'an agent without a chosen colour',
      should: 'offer every colour as its orb, never silver or slate, with none picked, on its automatic colour',
      actual: [swatches().map((button) => button.getAttribute('aria-label')), swatches().map((button) => button.querySelector('canvas')?.dataset['orbColor']), picked(), automatic().getAttribute('aria-pressed'), orb()],
      expected: [AGENT_ORB_COLORS.map(markColorName), [...AGENT_ORB_COLORS], [], 'true', orbColorOf('a1', null)],
    });
  });

  test('picking a colour, then going back', async () => {
    const { web, swatch, automatic, orb, picked } = await open(null);
    click(swatch('Teal'));
    await settle(() => web.writes().length === 1 && !swatch('Red').disabled);
    const teal = [orb(), picked()];
    click(automatic());
    await settle(() => web.writes().length === 2 && !swatch('Red').disabled);
    assert({
      given: 'Teal picked, then its automatic colour',
      should: 'save each at once and recolour the orb',
      actual: [web.writes().map(({ url, body }) => [url, body]), teal, [orb(), picked()]],
      expected: [
        [['/api/pages/a1/agent-config', { orbColor: 'teal' }], ['/api/pages/a1/agent-config', { orbColor: null }]],
        ['teal', ['Teal']],
        [orbColorOf('a1', null), []],
      ],
    });
  });

  test('colours that cannot be read', async () => {
    const web = fakeWeb({
      'GET /api/user/builtin-agents': () => Response.json({ agents: [] }),
      [`GET ${ORB_COLORS_PATH}`]: () => Response.json({ error: 'no' }, { status: 403 }),
    });
    const root = mount(<ImagoSWRProvider client={web.client}><AgentAppearanceSection agentId="a1" /></ImagoSWRProvider>);
    const automatic = () => [...root.querySelectorAll('button')].find((button) => button.textContent?.includes('automatic'));
    const loading = [automatic()?.textContent, automatic()?.getAttribute('aria-pressed')];
    await settle(() => root.querySelector('[role="alert"]') !== null);
    assert({
      given: 'a refused request for the colours',
      should: 'never claim the agent uses its automatic colour, and say why nothing can be picked',
      actual: [loading, automatic()?.textContent, root.querySelector('[role="alert"]')?.textContent],
      expected: [['Use automatic color', 'false'], 'Use automatic color', "This agent's color could not be loaded. Reload the page to change it."],
    });
  });

  test('a refused pick', async () => {
    const { root, swatch, orb, picked } = await open('pink', true);
    click(swatch('Teal'));
    await settle(() => root.querySelector('[role="alert"]') !== null);
    assert({
      given: 'the server refusing the new colour',
      should: 'put the old one back and say why',
      actual: [orb(), picked(), root.querySelector('[role="alert"]')?.textContent],
      expected: ['pink', ['Pink'], 'You cannot edit this agent'],
    });
  });
});
