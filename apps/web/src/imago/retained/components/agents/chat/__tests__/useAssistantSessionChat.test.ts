import '@/imago/retained/test/setup';
// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { UIMessage } from 'ai';

vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(async () => ({ ok: true, json: async () => ({}) })) }));
const sendMessage = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/imago/retained/lib/ai/shared/hooks/useChatSession', () => ({
  useChatSession: () => ({ status: 'ready', error: undefined, sendMessage, regenerate: vi.fn(), clearError: vi.fn(), addToolResult: vi.fn() }),
}));
vi.mock('@/imago/retained/hooks/conversationMessagesLoaders', () => ({
  loadGlobalConversationMessages: vi.fn(async () => {}),
  loadOlderGlobalConversationMessages: vi.fn(async () => {}),
}));
vi.mock('@/imago/retained/hooks/useConversationSubscription', () => ({ useConversationSubscription: vi.fn() }));
vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1', name: 'Test User' } }) }));
vi.mock('@/imago/routing/navigation', () => ({ usePathname: () => '/drive-1/agents' }));

import { useDesktopMcpStore } from '@/imago/lib/native/desktop/desktop-mcp';
import { conversationMessagesActions } from '@/imago/retained/hooks/conversationMessagesActions';
import { useAssistantSessionChat } from '../useAssistantSessionChat';

const tool = { name: 'read', description: '', serverName: 'files', inputSchema: { type: 'object' as const, properties: {} } };

describe('useAssistantSessionChat: local MCP servers (IMX-2.1)', () => {
  beforeEach(() => sendMessage.mockClear());

  it.each([
    ['running in the desktop app', { isDesktop: true, servers: ['files'], tools: [tool] }, [tool]],
    ['absent (a browser)', { isDesktop: false, servers: [], tools: [] }, undefined],
  ])('given servers %s, should send what classic sent', async (_given, state, expected) => {
    useDesktopMcpStore.setState(state);
    conversationMessagesActions.seedConversation('c1');
    const { result } = renderHook(() => useAssistantSessionChat({ conversationId: 'c1', driveId: null }));
    await act(async () => { await result.current.handleSend('list my files'); });
    const [, , options] = sendMessage.mock.calls[0] as unknown as [UIMessage, string, { body: Record<string, unknown> }];
    expect(options.body.mcpTools).toEqual(expected);
  });
});
