// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '@/imago/ui/test-support/dom';
import { ApiRequestError } from '@/imago/retained/lib/auth/auth-fetch';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/imago/retained/lib/auth/auth-fetch', async (original) => ({
  ...(await original<typeof import('@/imago/retained/lib/auth/auth-fetch')>()),
  post,
}));
const router = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => router }));

const { OpenConversation } = await import('./open-conversation');

const SESSION = 'nshgif165q8ehrnjgx9jvqxc';
const visit = async (agentPageId: string | null = null): Promise<HTMLElement> => {
  const root = mount(<OpenConversation homeDriveId="home" conversationId="c1" agentPageId={agentPageId} />);
  await act(async () => {});
  return root;
};
const button = (root: HTMLElement, name: string): HTMLElement => {
  const found = [...root.querySelectorAll('button')].find((each) => each.textContent === name);
  if (found === undefined) throw new Error(`no button: ${name}`);
  return found;
};

beforeEach(() => { post.mockReset(); router.replace.mockReset(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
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
        [[`/home/agents?workspace=${SESSION}&c=c1&scope=all`]],
      ],
    });
  });

  test('a conversation that already has a session', async () => {
    post.mockRejectedValue(new ApiRequestError('taken', 409, { workspaceId: SESSION }));
    await visit('agent-1');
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
    assert({ given: 'a 404', should: 'open Home', actual: router.replace.mock.calls, expected: [['/']] });
  });

  test('too many sessions', async () => {
    post.mockRejectedValueOnce(new ApiRequestError('You have 20 active sessions', 429)).mockResolvedValue({ session: { workspaceId: SESSION } });
    const root = await visit();
    const said = root.textContent?.includes('You have 20 active sessions');
    const moved = router.replace.mock.calls.length;
    await act(async () => click(button(root, 'Try again')));
    assert({
      given: 'a quota refusal, then Try again once there is room',
      should: 'say why and stay, then open it',
      actual: [said, moved, router.replace.mock.calls],
      expected: [true, 0, [[`/home/agents?workspace=${SESSION}&c=c1&scope=all`]]],
    });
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
});
