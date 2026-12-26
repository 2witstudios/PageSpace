// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '@/imago/ui/test-support/dom';
import { ApiRequestError } from '@/lib/auth/auth-fetch';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', async (original) => ({
  ...(await original<typeof import('@/lib/auth/auth-fetch')>()),
  post,
}));
const router = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('@/imago/routing/navigation', async (original) => ({
  ...(await original<typeof import('@/imago/routing/navigation')>()),
  useRouter: () => router,
}));
const revealMessage = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useScrollToMessage', async (original) => ({ ...(await original<object>()), revealMessage }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError } }));

const imagoPageId = vi.hoisted(() => vi.fn<() => string | null>(() => null));
vi.mock('../../chat/use-chat-data/use-chat-data', async (original) => ({ ...(await original<object>()), useImagoPageId: imagoPageId }));

const { useRetainedChatSelection } = await import('@/imago/retained-adapters/session-selection');
const { OpenConversation } = await import('./open-conversation');
const { BrowsingScope } = await import('../../frame/drives/browsing-scope');

const SESSION = 'nshgif165q8ehrnjgx9jvqxc';
const agent = { pageId: 'agent-1', driveId: 'd1' };
const visit = async (with_ = agent): Promise<HTMLElement> => {
  const root = mount(<OpenConversation homeDriveId="home" conversationId="c1" agent={with_} otherwise="/d9" />);
  await act(async () => {});
  return root;
};
const button = (root: HTMLElement, name: string): HTMLElement => {
  const found = [...root.querySelectorAll('button')].find((each) => each.textContent === name);
  if (found === undefined) throw new Error(`no button: ${name}`);
  return found;
};

beforeEach(() => { post.mockReset(); revealMessage.mockReset(); router.replace.mockReset(); toastError.mockReset(); imagoPageId.mockReturnValue(null); useRetainedChatSelection.getState().select(null); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(unmountAll);

describe('OpenConversation', () => {
  test('a conversation with no session yet', async () => {
    post.mockResolvedValue({ session: { workspaceId: SESSION } });
    await visit();
    assert({
      given: 'a claim the server grants',
      should: 'claim it once and open it in Home’s Console over every drive',
      actual: [post.mock.calls, router.replace.mock.calls],
      expected: [
        [['/api/agent-workspaces', { firstThing: 'claim', conversationId: 'c1', driveId: undefined }]],
        [[`/home/agents?workspace=${SESSION}&c=c1&agent=agent-1&scope=all`]],
      ],
    });
  });

  test('a drive chosen in the app', async () => {
    post.mockResolvedValue({ session: { workspaceId: SESSION } });
    mount(<BrowsingScope value="alpha"><OpenConversation homeDriveId="home" conversationId="c1" agent={agent} otherwise="/" /></BrowsingScope>);
    await act(async () => {});
    assert({
      given: 'a link to a conversation followed with one drive chosen',
      should: 'open it in that drive’s Console and keep the choice',
      actual: router.replace.mock.calls,
      expected: [[`/alpha/agents?workspace=${SESSION}&c=c1&agent=agent-1`]],
    });
  });

  test('a conversation that already has a session', async () => {
    post.mockRejectedValue(new ApiRequestError('taken', 409, { workspaceId: SESSION }));
    await visit(agent);
    assert({
      given: 'a refusal naming the session it already has',
      should: 'open that session, naming the conversation’s agent',
      actual: router.replace.mock.calls,
      expected: [[`/home/agents?workspace=${SESSION}&c=c1&agent=agent-1&scope=all`]],
    });
  });

  test('a conversation gone since the page loaded', async () => {
    post.mockRejectedValue(new ApiRequestError('Conversation not found', 404));
    await visit();
    assert({ given: 'a 404', should: 'open the drive the link named', actual: router.replace.mock.calls, expected: [['/d9']] });
  });

  test('no session to be had', async () => {
    post.mockRejectedValue(new ApiRequestError('You have 20 active sessions', 429));
    imagoPageId.mockReturnValue('p-imago');
    await visit({ pageId: 'p-imago', driveId: 'home' });
    const selected = useRetainedChatSelection.getState().selection;
    const quota = toastError.mock.calls.map(([, said]) => said);
    unmountAll();
    toastError.mockReset();
    post.mockRejectedValue(new ApiRequestError('That conversation already belongs to a session', 409));
    await visit(agent);
    assert({
      given: 'an Imago conversation over the session limit, then an agent’s held by a session the viewer cannot open',
      should: 'open the first in Imago’s chat, saying why, and the second on its agent’s page, quietly',
      actual: [selected?.conversationId, selected?.agentId, quota, router.replace.mock.calls, toastError.mock.calls],
      expected: ['c1', 'p-imago', [{ description: 'You have 20 active sessions' }], [['/'], ['/d1/files/agent-1?conversationId=c1']], []],
    });
  });

  test('a link to one message', async () => {
    const link = (otherwise = '/') => mount(<OpenConversation homeDriveId="home" conversationId="c1" agent={agent} messageId="m1" otherwise={otherwise} />);
    const after = async (answer: Promise<unknown>) => {
      post.mockReturnValueOnce(answer);
      revealMessage.mockReset();
      link();
      await act(async () => {});
      return revealMessage.mock.calls;
    };
    assert({
      given: 'a session for the conversation, none to be had, and a conversation that is gone',
      should: 'scroll to the message wherever the conversation opened, and nowhere when it did not',
      actual: [
        await after(Promise.resolve({ session: { workspaceId: SESSION } })),
        await after(Promise.reject(new ApiRequestError('taken', 409))),
        await after(Promise.reject(new ApiRequestError('gone', 404))),
      ],
      expected: [[['m1']], [['m1']], []],
    });
  });

  test('the viewer leaves before the claim lands', async () => {
    let land: (value: unknown) => void = () => {};
    post.mockReturnValue(new Promise((resolve) => { land = resolve; }));
    await visit();
    unmountAll();
    await act(async () => land({ session: { workspaceId: SESSION } }));
    assert({ given: 'a claim granted after leaving', should: 'stay where the viewer went', actual: router.replace.mock.calls, expected: [] });
  });

  test('React’s double effect in development', async () => {
    post.mockResolvedValue({ session: { workspaceId: SESSION } });
    mount(<StrictMode><OpenConversation homeDriveId="home" conversationId="c1" agent={agent} otherwise="/" /></StrictMode>);
    await act(async () => {});
    assert({ given: 'StrictMode', should: 'claim once and still open it', actual: [post.mock.calls.length, router.replace.mock.calls.length], expected: [1, 1] });
  });

  test('the default environment is down', async () => {
    const { ASSISTANT_DEFAULT_UNAVAILABLE } = await import('@pagespace/lib/drive-envs/env-contract');
    post.mockRejectedValueOnce(new ApiRequestError('down', 409, { reason: ASSISTANT_DEFAULT_UNAVAILABLE }))
      .mockResolvedValue({ session: { workspaceId: SESSION } });
    const root = await visit();
    await act(async () => click(button(root, 'Use Home for this session')));
    assert({
      given: 'Use Home for this session',
      should: 'claim again in Home',
      actual: [post.mock.calls[1][1], router.replace.mock.calls.length],
      expected: [{ firstThing: 'claim', conversationId: 'c1', driveId: undefined, useHomeForSession: true }, 1],
    });
  });

  test('a chat on the viewer’s own Imago page no session can hold', async () => {
    imagoPageId.mockReturnValue(agent.pageId);
    post.mockRejectedValue(new ApiRequestError('Forbidden', 403));
    await visit(agent);
    imagoPageId.mockReturnValue(null);
    const { conversationId, agentId } = useRetainedChatSelection.getState().selection ?? {};
    assert({
      given: 'a refused claim',
      should: 'open it in Imago’s own chat, as one on no page',
      actual: [conversationId, agentId, router.replace.mock.calls.flat().some((href: string) => href.includes(agent.pageId))],
      expected: ['c1', 'agent-1', false],
    });
  });
});
