// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { toast } from 'sonner';
import { useMCPStore } from '@/imago/retained/stores/useMCPStore';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

import { DesktopMcpSync, carryDraftMcpChoice, useDesktopMcp, useDesktopMcpStore } from './desktop-mcp';

const tool = (serverName: string, name: string) => ({ serverName, name, description: name, inputSchema: { type: 'object' as const, properties: {} } });
const up = { status: 'running', toolsReady: true };

const desktop = (statuses: Record<string, unknown>) => {
  const listeners = new Set<(next: Record<string, unknown>) => void>();
  const getAvailableTools = vi.fn(async () => [tool('files', 'read'), tool('git', 'log')]);
  Object.defineProperty(window, 'electron', {
    configurable: true,
    value: {
      isDesktop: true,
      mcp: {
        getServerStatuses: async () => statuses,
        getAvailableTools,
        onStatusChange: (listener: (next: Record<string, unknown>) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
  });
  return { getAvailableTools, change: (next: Record<string, unknown>) => act(async () => listeners.forEach((listener) => listener(next))) };
};

const sync = () => act(async () => void render(<DesktopMcpSync />));
const names = (conversationId: string | null, allowed = true) =>
  renderHook(() => useDesktopMcp(conversationId, allowed)).result.current.tools.map(({ name }) => name);

beforeEach(() => useMCPStore.setState({ perChatServerMCP: {} }));
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electron');
});

describe('local MCP servers in Imago (IMX-2.1)', () => {
  test('a chat that has only just mounted', async () => {
    desktop({ files: up, git: up });
    await sync();
    assert({
      given: 'running servers and a new conversation, whose first message is sent as it mounts',
      should: 'have every tool on the first render',
      actual: names('new'),
      expected: ['read', 'log'],
    });
  });

  test('an agent that is not the viewer’s own assistant', async () => {
    desktop({ files: up });
    await sync();
    const { result } = renderHook(() => useDesktopMcp('c1', false));
    assert({
      given: 'a chat with some other agent page',
      should: 'hand it none of this computer’s tools and offer no switch',
      actual: [result.current.tools.length, result.current.composer.showMcp],
      expected: [0, false],
    });
  });

  test('a server switched off for one conversation', async () => {
    desktop({ files: up, git: up });
    await sync();
    const { result } = renderHook(() => useDesktopMcp('c1', true));
    act(() => result.current.composer.onMcpServerToggle('git', false));
    assert({
      given: 'git switched off in c1',
      should: 'leave its tools out of c1 only',
      actual: [result.current.tools.map(({ name }) => name), result.current.composer.mcpEnabledCount, names('c2')],
      expected: [['read'], 1, ['read', 'log']],
    });
  });

  test('a server switched off before the conversation exists', async () => {
    desktop({ files: up, git: up });
    await sync();
    const { result } = renderHook(() => useDesktopMcp(null, true));
    act(() => result.current.composer.onMcpServerToggle('git', false));
    act(() => carryDraftMcpChoice('created'));
    assert({ given: 'git switched off in the draft composer', should: 'stay off in the conversation it becomes', actual: names('created'), expected: ['read'] });
  });

  test('servers that start and stop', async () => {
    const app = desktop({ files: { status: 'running', toolsReady: false }, git: { status: 'stopped' } });
    await sync();
    const before = names('c1');
    await app.change({ files: up, git: up });
    const during = names('c1');
    await app.change({ files: up, git: up });
    const fetches = app.getAvailableTools.mock.calls.length;
    await app.change({ files: { status: 'stopped' }, git: { status: 'crashed' } });
    assert({
      given: 'servers not ready, then ready, an unchanged status, then stopped',
      should: 'offer tools only while ready, and fetch them once per change',
      actual: [before, during, fetches, names('c1')],
      expected: [[], ['read', 'log'], 1, []],
    });
  });

  test('a restart between two broadcasts', async () => {
    const app = desktop({ files: { ...up, startedAt: new Date(1) } });
    await sync();
    app.getAvailableTools.mockResolvedValue([tool('files', 'write')]);
    await app.change({ files: { ...up, startedAt: new Date(2) } });
    assert({ given: 'the same server, started again', should: 'read its tools again', actual: names('c1'), expected: ['write'] });
  });

  test('a failed read', async () => {
    const app = desktop({});
    await sync();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    app.getAvailableTools.mockRejectedValueOnce(new Error('ipc')).mockRejectedValueOnce(new Error('ipc'));
    await app.change({ files: up });
    await app.change({ files: up });
    const failed = names('c1');
    await app.change({ files: up });
    assert({
      given: 'two failed reads, then a broadcast with nothing changed',
      should: 'recover on that broadcast, having said so once',
      actual: [failed, names('c1'), vi.mocked(toast.error).mock.calls.length],
      expected: [[], ['read'], 1],
    });
  });

  test('a browser', async () => {
    await sync();
    assert({ given: 'no desktop app', should: 'stay inert', actual: useDesktopMcpStore.getState(), expected: { isDesktop: false, servers: [], tools: [] } });
  });

  test('steady identity', async () => {
    desktop({ files: up });
    await sync();
    const { result, rerender } = renderHook(() => useDesktopMcp('c1', true));
    const first = result.current;
    rerender();
    assert({
      given: 'a re-render with nothing changed',
      should: 'keep the same tools and composer props, so chat callbacks stay stable',
      actual: [result.current.tools === first.tools, result.current.composer === first.composer],
      expected: [true, true],
    });
  });
});
