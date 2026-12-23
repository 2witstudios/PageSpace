// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';

const seams = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: seams.fetch }));

const { default: LocalTerminalApproval } = await import('./LocalTerminalApproval');

const approval = { challengeId: 'ch/1', envId: 'env 1', expiresAt: 9 };
const button = (root: HTMLElement, name: string) => [...root.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === name);
const press = (root: HTMLElement, name: string) => act(async () => button(root, name)?.click());
const problem = (root: HTMLElement) => root.querySelector('[data-testid="local-terminal-approval-error"]')?.textContent ?? null;
const sent = () => seams.fetch.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body)]);

beforeEach(() => void seams.fetch.mockReset());
afterEach(unmountAll);

describe('LocalTerminalApproval', () => {
  test('Approve and Deny', async () => {
    seams.fetch.mockImplementation(async (_path: string, init: { body: string }) =>
      Response.json({ outcome: JSON.parse(init.body).decision === 'allow' ? 'allowed' : 'denied' }));
    const root = mount(<LocalTerminalApproval approval={approval} />);
    await press(root, 'Approve');
    await press(root, 'Deny');
    const path = '/api/env-bridge/approvals/ch%2F1?envId=env%201';
    assert({
      given: 'each button pressed',
      should: 'send that answer for this question, approving once only',
      actual: [sent(), problem(root)],
      expected: [[[path, 'POST', { decision: 'allow', scope: 'once' }], [path, 'POST', { decision: 'deny' }]], null],
    });
  });

  test('while an answer is on its way', async () => {
    let finish = (_response: Response): void => {};
    seams.fetch.mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; }));
    const root = mount(<LocalTerminalApproval approval={approval} />);
    const disabled = () => ['Approve', 'Deny'].map((name) => button(root, name)?.disabled);
    await press(root, 'Approve');
    const during = disabled();
    await act(async () => finish(Response.json({ outcome: 'allowed' })));
    assert({ given: 'a press', should: 'hold both buttons until it is answered', actual: [during, disabled()], expected: [[true, true], [false, false]] });
  });

  test.each([
    ['someone who does not own the computer', async () => Response.json({ error: 'x', outcome: 'not_owner' }, { status: 403 }), 'Only this computer\'s owner can approve its terminals.'],
    ['the owner, whose assistant lost the computer', async () => Response.json({ error: 'This assistant no longer has access.', outcome: 'denied' }, { status: 403 }), 'This assistant no longer has access.'],
    ['a question that has expired', async () => Response.json({ error: 'The request has expired', outcome: 'expired' }, { status: 410 }), 'The request has expired'],
    ['an answer that is not JSON', async () => new Response('Bad gateway', { status: 502 }), 'The approval did not go through.'],
    ['no network', async () => { throw new TypeError('Failed to fetch'); }, 'Failed to fetch'],
  ])('%s', async (given, answer, expected) => {
    seams.fetch.mockImplementation(answer);
    const root = mount(<LocalTerminalApproval approval={approval} />);
    await press(root, 'Approve');
    assert({ given, should: 'say so and let them try again', actual: [problem(root), button(root, 'Approve')?.disabled], expected: [expected, false] });
  });
});
