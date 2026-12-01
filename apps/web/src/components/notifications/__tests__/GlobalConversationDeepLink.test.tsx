import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';

const state = vi.hoisted(() => ({
  search: '',
  loadConversation: vi.fn(async () => undefined),
  selectAgent: vi.fn(),
  selectedAgent: null as { id: string } | null,
  setConversationId: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(state.search) }));
vi.mock('@/contexts/GlobalChatContext', () => ({
  useGlobalChatConversation: () => ({ loadConversation: state.loadConversation }),
}));
vi.mock('@/stores/page-agents', () => ({
  usePageAgentDashboardStore: { getState: () => ({ selectedAgent: state.selectedAgent, selectAgent: state.selectAgent }) },
}));
vi.mock('@/lib/url-state', () => ({ setConversationId: state.setConversationId }));

import { GlobalConversationDeepLink } from '../GlobalConversationDeepLink';

describe('GlobalConversationDeepLink (SLP-2.1 Global Assistant deep link)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.search = '';
    state.selectedAgent = null;
  });

  it('given a link while the app is already showing another conversation, should load the linked one and reveal the assistant', async () => {
    const onReveal = vi.fn();
    const view = render(<GlobalConversationDeepLink onReveal={onReveal} />);
    expect(state.loadConversation).not.toHaveBeenCalled();

    state.search = 'c=conv-9&messageId=msg-9';
    view.rerender(<GlobalConversationDeepLink onReveal={onReveal} />);

    expect(state.loadConversation).toHaveBeenCalledWith('conv-9');
    expect(onReveal).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(state.setConversationId).toHaveBeenCalledWith('conv-9', 'replace'));
  });

  it('given an agent selected in the assistant, should switch back to the Global Assistant first', () => {
    state.selectedAgent = { id: 'agent-1' };
    state.search = 'c=conv-9&messageId=msg-9';
    render(<GlobalConversationDeepLink onReveal={vi.fn()} />);
    expect(state.selectAgent).toHaveBeenCalledWith(null);
    expect(state.loadConversation).toHaveBeenCalledWith('conv-9');
  });

  it('given a second notification for the same conversation after the first was consumed, should open it again', () => {
    const view = render(<GlobalConversationDeepLink onReveal={vi.fn()} />);
    state.search = 'c=conv-9&messageId=msg-1';
    view.rerender(<GlobalConversationDeepLink onReveal={vi.fn()} />);
    state.search = 'c=conv-9';
    view.rerender(<GlobalConversationDeepLink onReveal={vi.fn()} />);
    state.search = 'c=conv-9&messageId=msg-1';
    view.rerender(<GlobalConversationDeepLink onReveal={vi.fn()} />);
    expect(state.loadConversation).toHaveBeenCalledTimes(2);
  });

  it('given only ?c (the chat’s own state) or a page-agent link, should do nothing', () => {
    state.search = 'c=conv-9';
    const view = render(<GlobalConversationDeepLink onReveal={vi.fn()} />);
    state.search = 'c=conv-9&agent=a1&messageId=m1';
    view.rerender(<GlobalConversationDeepLink onReveal={vi.fn()} />);
    expect(state.loadConversation).not.toHaveBeenCalled();
  });
});
