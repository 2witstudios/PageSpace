// @vitest-environment jsdom
import { act } from 'react';
import type { Socket } from 'socket.io-client';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    onData() { return { dispose: () => {} }; }
    loadAddon() {}
    open() {}
    write() {}
    writeln() {}
    reset() {}
    dispose() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { activate() {} fit() {} dispose() {} } }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));
vi.mock('@/imago/retained/hooks/useXtermTheme', () => ({ useXtermTheme: () => ({}) }));

const { default: XtermTerminal } = await import('./XtermTerminal');

const fakeSocket = () => {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const emitted: { event: string; payload: { connectionId?: string } }[] = [];
  const socket = {
    connected: true,
    on: (event: string, handler: (payload: unknown) => void) => void handlers.set(event, (handlers.get(event) ?? new Set()).add(handler)),
    off: (event: string, handler: (payload: unknown) => void) => void handlers.get(event)?.delete(handler),
    emit: (event: string, payload: { connectionId?: string }) => void emitted.push({ event, payload }),
  };
  return {
    socket: socket as unknown as Socket,
    connectionId: () => emitted.find((entry) => entry.event === 'shell:connect')?.payload.connectionId,
    server: (event: string, payload: unknown) => act(() => handlers.get(event)?.forEach((handler) => handler(payload))),
    listeners: (event: string) => handlers.get(event)?.size ?? 0,
  };
};

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
afterEach(unmountAll);

describe('XtermTerminal approval', () => {
  test('a terminal on the viewer’s own computer waiting for them', async () => {
    const fake = fakeSocket();
    const heard: unknown[] = [];
    mount(<XtermTerminal socket={fake.socket} shellId="sh1" onApproval={(approval) => heard.push(approval)} />);
    await act(() => vi.waitFor(() => { if (fake.connectionId() === undefined) throw new Error('not connected'); }));
    const connectionId = fake.connectionId();
    const approval = { challengeId: 'ch1', envId: 'env1', expiresAt: 9 };
    fake.server('shell:approval', { approval, connectionId: 'another-terminal' });
    fake.server('shell:approval', { approval, connectionId });
    fake.server('shell:approval', { approval: null, connectionId });
    const answered = [...heard];
    unmountAll();
    assert({
      given: 'a question for another terminal, one for this one, its answer, and the terminal closing',
      should: 'pass on only its own, clear it when answered and on closing, and stop listening',
      actual: [answered, heard.at(-1), heard.length, fake.listeners('shell:approval')],
      expected: [[approval, null], null, 3, 0],
    });
  });

  test.each([
    ['the connection dropping and coming back, the question answered elsewhere meanwhile', ['disconnect', 'connect'], undefined],
    ['the server closing this terminal to the viewer', ['shell:error'], { message: 'Shell access denied' }],
    ['the terminal’s process ending', ['shell:closed'], { exitCode: 0 }],
  ])('%s', async (given, events, payload) => {
    const fake = fakeSocket();
    let asked: unknown = null;
    mount(<XtermTerminal socket={fake.socket} shellId="sh1" onApproval={(approval) => { asked = approval; }} />);
    await act(() => vi.waitFor(() => { if (fake.connectionId() === undefined) throw new Error('not connected'); }));
    const connectionId = fake.connectionId();
    fake.server('shell:approval', { approval: { challengeId: 'ch1', envId: 'env1', expiresAt: 9 }, connectionId });
    const before = asked !== null;
    for (const event of events) fake.server(event, { ...payload, connectionId });
    assert({ given, should: 'stop asking; a question still open is sent again', actual: [before, asked], expected: [true, null] });
  });

  test('a message that leaves the terminal running', async () => {
    const fake = fakeSocket();
    let asked: unknown = null;
    mount(<XtermTerminal socket={fake.socket} shellId="sh1" onApproval={(approval) => { asked = approval; }} />);
    await act(() => vi.waitFor(() => { if (fake.connectionId() === undefined) throw new Error('not connected'); }));
    const connectionId = fake.connectionId();
    const approval = { challengeId: 'ch1', envId: 'env1', expiresAt: 9 };
    fake.server('shell:approval', { approval, connectionId });
    fake.server('shell:error', { message: 'Paste too large', recoverable: true, connectionId });
    assert({ given: 'a recoverable error while asking', should: 'keep asking', actual: asked, expected: approval });
  });
});
