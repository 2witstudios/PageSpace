// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { CompactMessageRenderer } from '@/imago/retained/components/ai/shared/chat/CompactMessageRenderer';
import type { ConversationMessage } from '@/imago/retained/components/ai/shared/chat/message-types';
import { turnErrorMessage } from '@/lib/ai/shared/turn-error';

vi.mock('@/imago/retained/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'user-1', name: 'Test User' } }),
}));

vi.mock('@/imago/retained/hooks/useSocket', () => ({
  useSocket: () => null,
}));

const message = {
  id: 'msg-1',
  role: 'assistant',
  parts: [
    { type: 'text', text: 'Reading the pages' },
    { type: 'data-turn-error', data: { code: 'context-overflow', compacting: true } },
  ],
} as unknown as ConversationMessage & UIMessage;

describe('CompactMessageRenderer — a turn that ended because the conversation outgrew the model', () => {
  it('CHAT-7 shows the specific outcome after the work it did', () => {
    render(<CompactMessageRenderer message={message} />);

    expect(screen.getByText('Reading the pages')).toBeInTheDocument();
    expect(screen.getByTestId('turn-error-notice').textContent).toBe(turnErrorMessage({ code: 'context-overflow', compacting: true }));
  });
});
