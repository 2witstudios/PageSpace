// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { afterEach, beforeEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { chatPaths } from '../../../chat/chat-api/chat-api';
import { RECENTS } from '../../../files/recents/recents';
import { createInitialState } from '../../../store/state';
import { setUiState } from '../../../store/store';
import { mount, unmountAll } from '../../../test-support/dom';
import { fakeRealtime } from '../../../test-support/fake-realtime';
import { fakeWeb, type FakeRoute } from '../../../test-support/fake-web';
import { useRecent, type Recent } from './use-recent';

const at = '2026-10-12T10:00:00.000Z';

const setup = async (overrides: Record<string, FakeRoute> = {}) => {
  const web = fakeWeb({
    [`GET ${RECENTS}`]: () => Response.json({ recents: [{ id: 'plan', title: 'Plan', type: 'DOCUMENT', driveId: 'd1', driveName: 'D', viewedAt: at }] }),
    [`GET ${chatPaths.builtinAgents}`]: () => Response.json({ agents: [{ key: 'imago', title: 'Imago', pageId: 'imago-1' }] }),
    [`GET ${chatPaths.conversations('imago-1', 0)}`]: () =>
      Response.json({ conversations: [{ id: 'c1', title: 'Q3 launch', updatedAt: at }], pagination: { hasMore: false } }),
    ...overrides,
  });
  const seen: Recent[] = [];
  function Probe() {
    seen.push(useRecent(null));
    return null;
  }
  mount(h(RealtimeProvider, { client: fakeRealtime().client, children: h(ImagoSWRProvider, { client: web.client, children: h(Probe) }) }));
  const settle = () => act(async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((done) => setTimeout(done, 0)); });
  const first = seen[0]?.ready;
  await settle();
  return { web, first, settle, last: () => seen.at(-1) };
};

beforeEach(() => setUiState(createInitialState()));
afterEach(unmountAll);

describe('useRecent()', () => {
  test('one source failing holds nothing up', async () => {
    // The DM list is not in the fake's table, so asking for it fails.
    const { first, last } = await setup();
    assert({
      given: 'pages and chats answering, and DMs failing',
      should: 'wait for every source, then list what answered, with the chat Imago shows',
      actual: [first, last()?.ready, last()?.items.map((item) => item.key).sort(), last()?.chatId],
      expected: [false, true, ['chat:c1', 'page:plan'], 'c1'],
    });
  });

  test('refresh() asks the server what is still there', async () => {
    const { web, settle, last } = await setup();
    web.routes[`GET ${RECENTS}`] = () => Response.json({ recents: [] });
    act(() => last()?.refresh());
    await settle();
    assert({
      given: 'the viewer losing access to the page they opened last',
      should: 'drop it at the next answer',
      actual: last()?.items.map((item) => item.key),
      expected: ['chat:c1'],
    });
  });
});
