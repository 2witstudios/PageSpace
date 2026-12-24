// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { fakeWeb } from '../../test-support/fake-web';
import { mount, unmountAll } from '../../test-support/dom';
import type { MetalMood } from '../metal-mood';
import { ORB_COLORS_PATH } from './use-agent-orb-color';

/** The mood each canvas was last given; null follows Imago's own chat. */
const moods = new Map<HTMLCanvasElement, MetalMood | null>();
vi.mock('../metal-engine', () => ({
  getMetalEngine: () => ({
    register: () => () => {},
    setMood: (canvas: HTMLCanvasElement, mood: MetalMood | null) => void moods.set(canvas, mood),
  }),
}));

const { AgentOrb } = await import('./agent-orb');

afterEach(() => {
  unmountAll();
  moods.clear();
});

const moodsOf = async (agentId: string) => {
  const web = fakeWeb({
    'GET /api/user/builtin-agents': () => Response.json({ agents: [{ key: 'imago', title: 'Imago', pageId: 'p-imago' }] }),
    [`GET ${ORB_COLORS_PATH}`]: () => Response.json({ colors: { a1: 'pink' } }),
  });
  const root = mount(
    <ImagoSWRProvider client={web.client}>
      <AgentOrb agentId={agentId} size="glyph" live phase="thinking" />
      <AgentOrb agentId={agentId} size="glyph" live />
    </ImagoSWRProvider>,
  );
  const orbs = () => [...root.querySelectorAll('canvas')];
  // Until its colour is known an orb is idle; then Imago's lets go of its mood, and another agent's is coloured.
  const known = (orb: HTMLCanvasElement) => (agentId === 'p-imago' ? moods.get(orb) === null : orb.dataset['orbColor'] === 'pink');
  await vi.waitFor(async () => {
    await act(async () => {});
    const last = orbs().at(-1);
    if (last === undefined || !known(last)) throw new Error('not yet');
  });
  return orbs().map((orb) => moods.get(orb));
};

describe('AgentOrb mood', () => {
  test("Imago's own page", async () => {
    assert({
      given: 'Imago thinking where the surface knows its turn (a session pane), and Imago elsewhere',
      should: "think in the first, and follow Imago's own chat in the second",
      actual: await moodsOf('p-imago'),
      expected: ['thinking', null],
    });
  });

  test('any other agent', async () => {
    assert({
      given: 'another agent, with and without a turn under way',
      should: "think, then idle, and never follow Imago's chat",
      actual: await moodsOf('a1'),
      expected: ['thinking', 'idle'],
    });
  });
});
