// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { pointers } from '../../chat/chat-model/fixtures';
import { click, mount, press, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';
import { createInitialState } from '../../store/state';
import { getUiState, setUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';

const route = vi.hoisted(() => ({ path: '/d1', pushed: [] as string[], listeners: new Set<() => void>(), tier: 'desktop' }));
vi.mock('@/imago/routing/navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  const router = { push: (href: string) => { route.path = href; route.pushed.push(href); route.listeners.forEach((tell) => tell()); } };
  return {
    useRouter: () => router,
    usePathname: () => useSyncExternalStore((tell) => { route.listeners.add(tell); return () => route.listeners.delete(tell); }, () => route.path),
  };
});
vi.mock('../../frame/viewport/use-viewport-tier', () => ({ useViewportTier: () => route.tier, usePhone: () => route.tier === 'phone' }));
const { ANCHOR_WAIT, Tour } = await import('./tour');

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(300); });
const box = { top: 10, left: 20, width: 300, height: 400 };

/** The frame's real parts, as the shell marks them; `inert` is a folded pane. */
const screen = (...parts: string[]) => {
  document.body.insertAdjacentHTML('beforeend', `<div id="screen">${parts.join('')}</div>`);
};
const ALL = ['<div data-slot="rail"></div>', '<div data-slot="list"></div>', '<div data-slot="object"></div>', '<div data-slot="chat"><textarea></textarea></div>'];

beforeEach(() => {
  vi.useFakeTimers();
  setUiState(createInitialState());
  Object.assign(route, { path: '/d1', pushed: [], tier: 'desktop' });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ ...box } as DOMRect);
});
afterEach(() => { unmountAll(); document.querySelector('#screen')?.remove(); vi.useRealTimers(); vi.restoreAllMocks(); });

const show = async (request: Parameters<typeof transactions.startTour>[1] = { agent: { id: 'a1', driveId: 'd1' } }) => {
  const web = fakeWeb({
    'GET /api/user/builtin-agents': () => Response.json(pointers()),
    'GET /api/drives/d1/agents': () => Response.json({ agents: [{ id: 'p-imago', title: 'Imago' }, { id: 'a2', title: 'Chaser' }] }),
    'GET /api/drives/d1/agents?includeTools=false': () => Response.json({ agents: [{ id: 'p-imago', title: 'Imago' }, { id: 'a2', title: 'Chaser' }] }),
    'GET /api/onboarding': () => Response.json({ needsOnboarding: false, firstConversation: { completed: false, conversationId: 'c1' } }),
    'POST /api/onboarding': () => Response.json({ ok: true }),
  });
  const container = mount(<ImagoSWRProvider client={web.client}><Tour driveId="d1" homeDriveId="d1" /></ImagoSWRProvider>);
  act(() => { dispatch(transactions.startTour, request); });
  await settle();
  return { container, web };
};
const card = (container: HTMLElement) => container.querySelector<HTMLElement>('[role="dialog"]');
const stop = (container: HTMLElement) => card(container)?.dataset.tourStop;
const count = (container: HTMLElement) => /\d of \d/.exec(card(container)?.textContent ?? '')?.[0];
const outlined = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-tour-outline]')?.dataset.tourOutline;
const go = async (container: HTMLElement, name: string) => {
  click([...container.querySelectorAll('button')].find((button) => button.textContent === name)!);
  await settle();
};

describe('Tour', () => {
  test('all the way through', async () => {
    screen(...ALL);
    const { container, web } = await show();
    const seen = [];
    for (const name of ['Next', 'Next', 'Next', 'Got it']) {
      seen.push([stop(container), count(container), outlined(container), document.activeElement === card(container)]);
      await go(container, name);
    }
    assert({
      given: 'an agent to show, and every part on screen',
      should: 'stop at each in turn, outline it, and move focus to its words',
      actual: seen,
      expected: [['pages', '1 of 4', 'pages', true], ['agent', '2 of 4', 'agent', true], ['imago', '3 of 4', 'imago', true], ['places', '4 of 4', 'places', true]],
    });
    assert({
      given: 'the last stop done',
      should: 'close, stay on the agent’s page, and leave the first run open for the lessons',
      actual: [card(container), new Set(route.pushed), getUiState().resources.toured, web.count('POST /api/onboarding')],
      expected: [null, new Set(['/d1/files/a1']), true, 0],
    });
  });

  test.each(['Skip', 'Escape'])('left with %s', async (how) => {
    screen(...ALL);
    const { container, web } = await show();
    if (how === 'Skip') await go(container, 'Skip');
    else { press(card(container)!, 'Escape'); await settle(); }
    assert({
      given: `${how} at the first stop, in a first run`,
      should: 'close, and finish the first run',
      actual: [card(container), getUiState().resources.toured, web.count('POST /api/onboarding')],
      expected: [null, false, 1],
    });
    assert({ given: `the tour left with ${how}, no conversation chosen since the page loaded`, should: 'keep the first conversation open', actual: getUiState().resources.chatConversationId, expected: 'c1' });
  });

  test('skipped from a conversation they chose', async () => {
    screen(...ALL);
    dispatch(transactions.openConversation, 'c9');
    const { container } = await show();
    await go(container, 'Skip');
    assert({ given: 'another conversation open', should: 'leave it open', actual: getUiState().resources.chatConversationId, expected: 'c9' });
  });

  test('a part that is not there', async () => {
    screen(...ALL.filter((part) => !part.includes('list')), '<div data-slot="list" inert></div>');
    const { container } = await show();
    const before = [stop(container), outlined(container)];
    await act(async () => { await vi.advanceTimersByTimeAsync(ANCHOR_WAIT + 300); });
    assert({
      given: 'the page list folded away for good',
      should: 'wait for it, then drop its stop and go on',
      actual: [before, [stop(container), count(container)]],
      expected: [['pages', undefined], ['agent', '1 of 3']],
    });
  });

  test('Show me around, with no agent named', async () => {
    screen(...ALL);
    const { container } = await show({});
    await go(container, 'Next');
    assert({ given: 'a drive with an agent besides Imago', should: 'show that one', actual: [stop(container), route.path], expected: ['agent', '/d1/files/a2'] });
  });

  test('on a phone', async () => {
    route.tier = 'phone';
    screen('<div data-slot="list"></div>', '<div data-slot="object"></div>', '<a data-tour="ask"></a>', '<button data-phone-drawer-opener></button>');
    const { container } = await show();
    const seen = [];
    for (const name of ['Next', 'Next', 'Next', 'Got it']) {
      seen.push([stop(container), route.path, outlined(container)]);
      await go(container, name);
    }
    assert({
      given: 'one screen at a time',
      should: 'open the screen each stop is about, and end back in the chat',
      actual: [seen, route.path],
      expected: [[['pages', '/d1/files', 'pages'], ['agent', '/d1/files/a1', 'agent'], ['imago', '/d1/files', 'imago'], ['places', '/d1/files', 'places']], '/d1'],
    });
  });
});
