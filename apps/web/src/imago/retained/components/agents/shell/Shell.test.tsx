// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';
import { useSocketStore } from '@/imago/retained/stores/useSocketStore';

const socket = vi.hoisted(() => ({ value: { connected: false } as object | null }));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => socket.value }));
type Approval = { challengeId: string; envId: string; expiresAt: number };
const terminal = vi.hoisted(() => ({ ask: (_approval: Approval | null): void => {}, mounts: 0 }));
vi.mock('./XtermTerminal', async () => {
  const { useEffect } = await import('react');
  function Terminal({ onApproval }: { onApproval?: (approval: Approval | null) => void }) {
    terminal.ask = (approval) => onApproval?.(approval);
    useEffect(() => void (terminal.mounts += 1), []);
    return <div data-terminal="" />;
  }
  return { default: Terminal };
});
vi.mock('./LocalTerminalApproval', () => ({
  default: ({ approval }: { approval: Approval }) => <div data-approval={approval.challengeId} />,
}));

const { default: Shell, STALLED_AFTER_MS } = await import('./Shell');

const notice = (root: HTMLElement) => root.querySelector('[data-testid="shell-stalled"]');

beforeEach(() => {
  vi.useFakeTimers();
  socket.value = { connected: false };
  useSocketStore.setState({ connectionStatus: 'connecting' });
});

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe('Shell', () => {
  test('waits on the socket before mounting a terminal', () => {
    socket.value = null;
    const root = mount(<Shell shellId="sh1" />);
    assert({
      given: 'no socket yet',
      should: 'show Connecting… and no terminal',
      actual: [root.querySelector('[data-testid="shell-connecting"]') !== null, root.querySelector('[data-terminal]')],
      expected: [true, null],
    });
  });

  test('says so when the socket never connects, and stops saying so once it does', () => {
    const root = mount(<Shell shellId="sh1" />);
    const early = notice(root);
    act(() => vi.advanceTimersByTime(STALLED_AFTER_MS));
    const stalled = notice(root)?.textContent;
    act(() => useSocketStore.setState({ connectionStatus: 'connected' }));
    assert({
      given: 'a socket that has not connected, then the stall window passing, then a connection',
      should: 'stay quiet at first, then name the realtime server over the mounted terminal, then clear',
      actual: [early, stalled, root.querySelector('[data-terminal]') !== null, notice(root)],
      expected: [null, "Can't reach the realtime server. Retrying…", true, null],
    });
  });

  test('a terminal waiting for the viewer’s approval', () => {
    terminal.mounts = 0;
    const root = mount(<Shell shellId="sh1" />);
    const asked = () => root.querySelector('[data-approval]')?.getAttribute('data-approval') ?? null;
    const before = asked();
    act(() => terminal.ask({ challengeId: 'ch1', envId: 'env1', expiresAt: 9 }));
    act(() => vi.advanceTimersByTime(STALLED_AFTER_MS));
    const during = asked();
    const apart = notice(root)?.parentElement?.querySelector('[data-approval]') ?? null;
    act(() => terminal.ask(null));
    assert({
      given: 'the question, a stalled connection meanwhile, then the answer',
      should: 'ask above the terminal, clear of the stalled notice, then stop asking, keeping the terminal mounted',
      actual: [before, during, apart, asked(), terminal.mounts],
      expected: [null, 'ch1', null, null, 1],
    });
  });
});
