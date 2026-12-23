// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';

const fake = vi.hoisted(() => {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  return {
    handlers,
    mutate: vi.fn(),
    refreshDrives: vi.fn(),
    socket: {
      on: (event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, (handlers.get(event) ?? new Set()).add(handler));
      },
      off: (event: string, handler: (payload: unknown) => void) => {
        handlers.get(event)?.delete(handler);
      },
    },
    emit: (event: string, payload: unknown) => {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
  };
});
vi.mock('@/imago/retained/stores/useSocketStore', () => ({
  useSocketStore: (select: (state: { socket: typeof fake.socket }) => unknown) => select({ socket: fake.socket }),
}));
vi.mock('@/hooks/useDrive', () => ({
  useDriveStore: { getState: () => ({ refreshDrives: fake.refreshDrives }) },
}));
vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate: fake.mutate }) }));

const { useLiveDrives } = await import('./use-live-drives');

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

function Probe() {
  useLiveDrives();
  return null;
}

describe('useLiveDrives()', () => {
  test('drive events refetch the drive list', () => {
    mount(h(Probe));
    act(() => {
      fake.emit('drive:updated', { driveId: 'd1', operation: 'updated' });
      fake.emit('drive:updated', { driveId: 'd1', operation: 'updated', resourceType: 'command' });
      fake.emit('drive:member_added', { driveId: 'd2', operation: 'member_added' });
      fake.emit('drive:member_role_changed', { driveId: 'd2', operation: 'member_role_changed' });
    });
    assert({
      given: 'a drive update, a command change on the same channel, a new membership, then a role change',
      should: 'refetch /api/drives for the drive update, the membership and the role change, not the command',
      actual: fake.mutate.mock.calls.map(([key]) => key),
      expected: ['/api/drives', '/api/drives', '/api/drives'],
    });
  });

  test('the list the drive switcher reads', () => {
    mount(h(Probe));
    act(() => {
      fake.emit('drive:updated', { driveId: 'd1', operation: 'updated', resourceType: 'command' });
      vi.runAllTimers();
    });
    const afterCommand = fake.refreshDrives.mock.calls.length;
    act(() => {
      fake.emit('drive:member_added', { driveId: 'd2', operation: 'member_added' });
      fake.emit('drive:updated', { driveId: 'd2', operation: 'updated' });
      vi.runAllTimers();
    });
    assert({
      given: 'a command change, then a membership and an update together',
      should: 'refresh the store quietly once, for the membership and update only',
      actual: { afterCommand, calls: fake.refreshDrives.mock.calls.length },
      expected: { afterCommand: 0, calls: 1 },
    });
  });

  test('unmounting', () => {
    const view = mount(h(Probe));
    act(() => view.remove());
    unmountAll();
    assert({
      given: 'the shell gone',
      should: 'leave no drive listeners on the socket',
      actual: [...fake.handlers.values()].reduce((total, set) => total + set.size, 0),
      expected: 0,
    });
  });
});
