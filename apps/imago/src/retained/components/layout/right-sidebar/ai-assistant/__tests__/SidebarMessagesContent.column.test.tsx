// @vitest-environment jsdom
import '@/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { Conversation } from '@/retained/components/ai/ui/conversation';
import { ChatColumnProvider } from '@/retained/components/ai/shared/chat/chat-column';
import { SidebarMessagesContent } from '../SidebarChatTab';

vi.mock('@/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1', name: 'Test User' } }) }));
vi.mock('@/retained/hooks/useSocket', () => ({ useSocket: () => null }));

const messages: UIMessage[] = [
  { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Thanks' }] },
  { id: 'm2', role: 'assistant', parts: [{ type: 'text', text: 'Any time.' }] },
];

const thread = () => (
  <Conversation className="h-full">
    <SidebarMessagesContent
      messages={messages}
      assistantName="Imago"
      contextLabel={null}
      handleUndoFromHere={() => undefined}
      lastAssistantMessageId="m2"
      lastUserMessageId="m1"
      displayIsStreaming={false}
      remoteStreams={[]}
    />
  </Conversation>
);

describe('SidebarMessagesContent — the thread’s column', () => {
  it('in a roomy chat, centres the messages inside a scroller that spans the pane', () => {
    render(<ChatColumnProvider value="mx-auto w-full max-w-imago-ground">{thread()}</ChatColumnProvider>);
    const content = screen.getByTestId('chat-messages-area');

    expect(content.className.split(' ')).toEqual(expect.arrayContaining(['mx-auto', 'w-full', 'max-w-imago-ground', 'gap-3']));
    expect(screen.getByRole('log').className).not.toContain('max-w');
  });

  it('docked, keeps the messages at the column’s full width, about 12px apart', () => {
    render(thread());
    const content = screen.getByTestId('chat-messages-area');

    expect(content.className).not.toContain('max-w-imago-ground');
    expect(content.className.split(' ')).toContain('gap-3');
  });
});
