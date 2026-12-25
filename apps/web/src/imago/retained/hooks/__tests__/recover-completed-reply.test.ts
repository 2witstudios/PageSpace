// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import type { UIMessage } from 'ai';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const fetchAgentConversationMessages = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@/imago/retained/lib/ai/shared/agent-conversations', () => ({ fetchAgentConversationMessages }));
vi.mock('@/imago/retained/hooks/conversationMessagesActions', () => ({
  conversationMessagesActions: { beginServerSnapshot: vi.fn(), applyServerSnapshot: vi.fn() },
}));

import { recoverCompletedReplyParts, refreshConversationSnapshot } from '@/imago/retained/hooks/conversationMessagesLoaders';

describe.each(['global', 'agent'] as const)('recovering a completed %s reply', (kind) => {
  it('waits out an earlier partial read and returns the final parts for only the named reply', async () => {
    vi.resetAllMocks();
    const agentId = kind === 'agent' ? 'agent' : null;
    const action = {
      type: 'tool-open_page_in_tab', state: 'output-available', toolCallId: 'tab',
      input: { pageId: 'page' }, output: { presentation: 'tab', pageId: 'page' },
    } satisfies UIMessage['parts'][number];
    const earlier = { id: 'admitted', role: 'assistant', status: 'streaming', parts: [{ type: 'text', text: 'Partial' }] };
    const final = { id: 'admitted', role: 'assistant', status: 'complete', parts: [action] };
    const other = { ...final, id: 'other', parts: [{ type: 'text', text: 'Another reply' }] };
    const reply = (messages: unknown[]) => kind === 'agent' ? { messages, rev: 1 } : Response.json({ messages, rev: 1 });
    let finishEarlier!: (value: unknown) => void;
    const fetch = kind === 'agent' ? fetchAgentConversationMessages : fetchWithAuth;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { finishEarlier = resolve; }));
    fetch.mockResolvedValueOnce(reply([final, other]));

    const refresh = refreshConversationSnapshot(agentId, 'conversation');
    const recovery = recoverCompletedReplyParts(agentId, 'conversation', 'admitted');
    expect(fetch).toHaveBeenCalledTimes(1);
    finishEarlier(reply([earlier]));
    await refresh;
    await expect(recovery).resolves.toEqual([action]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
