// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { runPersonChange } from '@/lib/auth/session-end';
import { stageFor } from '../../frame/stage/stage';
import { createInitialState } from '../../store/state';
import { setUiState } from '../../store/store';
import { mount, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';
import { useFirstRunPerPerson, useHello } from './use-first-conversation';

beforeEach(() => setUiState(createInitialState()));
afterEach(unmountAll);

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

function Probe() {
  useFirstRunPerPerson();
  return <>{useHello(stageFor('/d1'), 'd1').shown ? 'hello' : 'chat'}</>;
}

describe('useFirstRunPerPerson()', () => {
  test('a new person signing in on a page somebody else used', async () => {
    const person = { completed: true };
    const web = fakeWeb({
      'GET /api/onboarding': () => Response.json({ needsOnboarding: false, firstConversation: { completed: person.completed, conversationId: null } }),
    });
    const container = mount(<ImagoSWRProvider client={web.client}><Probe /></ImagoSWRProvider>);
    await settle();
    const before = container.textContent;
    person.completed = false;
    act(() => runPersonChange());
    await settle();
    assert({
      given: 'the last person long done with their first run, and then a new one',
      should: 'ask again, and greet the new one',
      actual: [before, container.textContent, web.count('GET /api/onboarding')],
      expected: ['chat', 'hello', 2],
    });
  });
});
