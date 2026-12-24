// @vitest-environment jsdom
import { act, useState } from 'react';
import { SWRConfig } from 'swr';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { orbColorOf } from '@pagespace/lib/agents/orb-color';
import { fakeRealtime } from '../../test-support/fake-realtime';
import { fakeWeb, type FakeRoute } from '../../test-support/fake-web';
import { mount, unmountAll } from '../../test-support/dom';
import { AgentOrb } from './agent-orb';
import { AgentOrbColorSync, ORB_COLORS_PATH } from './use-agent-orb-color';

afterEach(unmountAll);

const COLORS = `GET ${ORB_COLORS_PATH}`;
const BUILTINS = 'GET /api/user/builtin-agents';
const imago: FakeRoute = () => Response.json({ agents: [{ key: 'imago', title: 'Imago', pageId: 'p-imago' }] });

const show = (routes: Record<string, FakeRoute>) => {
  const web = fakeWeb({ [BUILTINS]: imago, ...routes });
  const realtime = fakeRealtime();
  const root = mount(
    <ImagoSWRProvider client={web.client}>
      <RealtimeProvider client={realtime.client}>
        <AgentOrbColorSync />
        <AgentOrb agentId="p-imago" size="row" />
        <AgentOrb agentId="a1" size="row" />
        <AgentOrb agentId="a2" size="row" />
      </RealtimeProvider>
    </ImagoSWRProvider>,
  );
  /** Each orb's colour, once it is drawn (jsdom has no WebGL2, so drawn means the still ball). */
  const orbs = () =>
    [...root.querySelectorAll('canvas')].map((orb) => (orb.classList.contains('orb-chrome') ? (orb.dataset['orbColor'] ?? 'silver') : 'pending'));
  return { web, realtime, orbs };
};

const settle = (check: () => boolean) =>
  vi.waitFor(async () => {
    await act(async () => {});
    if (!check()) throw new Error('not yet');
  });

describe('AgentOrb', () => {
  test('colours', async () => {
    const { web, orbs } = show({ [COLORS]: () => Response.json({ colors: { a1: 'pink', 'p-imago': 'red' } }) });
    const before = orbs();
    await settle(() => !orbs().includes('pending'));
    assert({
      given: 'Imago, an agent with a chosen colour and one without',
      should: 'draw nothing until the colours are known, then silver, the choice and the automatic colour, from one request',
      actual: [before, orbs(), web.count(COLORS)],
      expected: [['pending', 'pending', 'pending'], ['silver', 'pink', orbColorOf('a2', null)], 1],
    });
  });

  test('colours that cannot be read', async () => {
    const { orbs } = show({ [COLORS]: () => Response.json({ error: 'no' }, { status: 403 }) });
    await settle(() => !orbs().includes('pending'));
    assert({
      given: 'a refused request for the colours',
      should: 'still draw every agent, in its automatic colour',
      actual: orbs(),
      expected: ['silver', orbColorOf('a1', null), orbColorOf('a2', null)],
    });
  });

  test('orbs that mount later', async () => {
    const web = fakeWeb({ [BUILTINS]: imago, [COLORS]: () => Response.json({ colors: { a1: 'pink' } }) });
    let more: () => void = () => {};
    function Orbs() {
      const [count, setCount] = useState(1);
      more = () => setCount((n) => n + 1);
      return <>{Array.from({ length: count }, (_, i) => <AgentOrb key={i} agentId="a1" size="row" />)}</>;
    }
    // No deduping: SWR would otherwise hide a second request for its first two seconds.
    const root = mount(
      <ImagoSWRProvider client={web.client}>
        <SWRConfig value={{ dedupingInterval: 0 }}><Orbs /></SWRConfig>
      </ImagoSWRProvider>,
    );
    const colors = () => [...root.querySelectorAll('canvas')].map((orb) => orb.dataset['orbColor']);
    await settle(() => colors()[0] === 'pink');
    act(() => more());
    await settle(() => colors().length === 2 && colors()[1] === 'pink');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert({
      given: 'an orb that mounts after the colours were read',
      should: 'use them without asking again',
      actual: [colors(), web.count(COLORS)],
      expected: [['pink', 'pink'], 1],
    });
  });

  test.each(['page:created', 'page:restored'])('an agent that arrives with a colour: %s', async (event) => {
    let colors: Record<string, string> = {};
    const { realtime, orbs } = show({ [COLORS]: () => Response.json({ colors }) });
    await settle(() => !orbs().includes('pending'));
    colors = { a1: orbColorOf('a1', null) === 'teal' ? 'pink' : 'teal' };
    realtime.emit(event, { pageId: 'a1' });
    await settle(() => orbs()[1] === colors['a1']);
    assert({ given: 'a copied or restored agent', should: 'draw its chosen colour', actual: orbs()[1], expected: colors['a1'] });
  });

  test('a colour picked elsewhere', async () => {
    let color = 'pink';
    const { web, realtime, orbs } = show({ [COLORS]: () => Response.json({ colors: { a1: color } }) });
    await settle(() => orbs()[1] === 'pink');
    color = 'teal';
    realtime.emit('page:updated', { pageId: 'a1' });
    realtime.emit('page:updated', { pageId: 'a1' });
    await settle(() => orbs()[1] === 'teal');
    assert({
      given: 'someone else picking a new colour, heard as a burst of page updates',
      should: 'read the colours again once and redraw the orb',
      actual: [orbs()[1], web.count(COLORS)],
      expected: ['teal', 2],
    });
  });
});
