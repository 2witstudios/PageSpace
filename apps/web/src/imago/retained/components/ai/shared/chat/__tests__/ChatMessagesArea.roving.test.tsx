// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { ChatMessagesArea } from '../ChatMessagesArea';

vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1', name: 'Test User' } }) }));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => null }));

const messages: UIMessage[] = [
  { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'One' }] },
  { id: 'm2', role: 'assistant', parts: [{ type: 'text', text: 'Two' }] },
];

describe('ChatMessagesArea — one tab stop for the thread', () => {
  it('makes the newest message the tab stop, and ArrowUp moves to the one before', async () => {
    const { container } = render(<ChatMessagesArea messages={messages} isLoading={false} isStreaming={false} />);
    const menus = () => [...container.querySelectorAll<HTMLElement>('[data-message-menu]')];

    await waitFor(() => expect(menus().map((message) => message.tabIndex)).toEqual([-1, 0]));
    menus()[1].focus();
    fireEvent.keyDown(menus()[1], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(menus()[0]);
  });
});
