// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { mount, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';

const deployment = vi.hoisted(() => ({ onPrem: false }));
vi.mock('@/imago/retained/lib/deployment-mode', () => ({ isOnPrem: () => deployment.onPrem }));

import { useCanClaimAgents } from './use-can-claim-agents';

function Probe() {
  return <p>{String(useCanClaimAgents())}</p>;
}

const answer = async (accountType: string, onPrem: boolean, doorOpen = true): Promise<string | null> => {
  deployment.onPrem = onPrem;
  const web = fakeWeb({
    'GET /api/auth/me': () => Response.json({ id: 'u1', accountType }),
    'GET /api/account/agents': () => (doorOpen ? Response.json({ agents: [] }) : new Response(null, { status: 404 })),
  });
  const root = mount(<ImagoSWRProvider client={web.client}><Probe /></ImagoSWRProvider>);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  return root.textContent;
};

afterEach(unmountAll);

describe('useCanClaimAgents()', () => {
  test.each([
    ['a person on cloud', 'human', false, true, 'true'],
    ['an AI agent’s own account', 'agent', false, true, 'false'],
    ['a person on-prem with agent accounts on', 'human', true, true, 'true'],
    ['a person on-prem with agent accounts off', 'human', true, false, 'false'],
  ] as const)('%s', async (given, accountType, onPrem, doorOpen, expected) => {
    assert({ given, should: `answer ${expected}`, actual: await answer(accountType, onPrem, doorOpen), expected });
  });
});
