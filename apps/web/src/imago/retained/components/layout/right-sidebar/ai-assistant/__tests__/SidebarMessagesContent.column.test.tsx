// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { Conversation } from '@/imago/retained/components/ai/ui/conversation';
import { ChatColumnProvider } from '@/imago/retained/components/ai/shared/chat/chat-column';
import { SidebarMessagesContent, type SidebarMessagesContentProps } from '../SidebarChatTab';

vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1', name: 'Test User' } }) }));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => null }));

const messages: UIMessage[] = [
  { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Thanks' }] },
  { id: 'm2', role: 'assistant', parts: [{ type: 'text', text: 'Any time.' }] },
];

const thread = (actions: Partial<Pick<SidebarMessagesContentProps, 'handleEdit' | 'handleDelete' | 'handleRetry' | 'handleUndoFromHere'>> = {}) => (
  <Conversation className="h-full">
    <SidebarMessagesContent
      messages={messages}
      assistantName="Imago"
      contextLabel={null}
      {...actions}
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

describe('SidebarMessagesContent — a read-only viewer', () => {
  it('gets each message’s time and Copy, and nothing else', async () => {
    const { container } = render(thread());
    const menus = container.querySelectorAll<HTMLElement>('[data-message-menu]');
    expect(menus).toHaveLength(2);
    fireEvent.contextMenu(menus[0]);

    expect(await screen.findByTestId('message-copy')).toBeInTheDocument();
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Copy']);
  });

  it('an editor gets the rest too', async () => {
    const action = async () => undefined;
    const { container } = render(thread({ handleEdit: action, handleDelete: action, handleRetry: action, handleUndoFromHere: () => undefined }));
    fireEvent.contextMenu(container.querySelectorAll<HTMLElement>('[data-message-menu]')[0]);

    expect(await screen.findByTestId('message-delete')).toBeInTheDocument();
  });
});

describe('SidebarMessagesContent — one tab stop for the thread', () => {
  const three: UIMessage[] = [
    { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'One' }] },
    { id: 'm2', role: 'assistant', parts: [{ type: 'text', text: 'Two' }] },
    { id: 'm3', role: 'user', parts: [{ type: 'text', text: 'Three' }] },
  ];
  const renderThree = () => render(
    <Conversation className="h-full">
      <SidebarMessagesContent messages={three} assistantName="Imago" contextLabel={null} lastAssistantMessageId="m2" lastUserMessageId="m3" displayIsStreaming={false} remoteStreams={[]} />
    </Conversation>,
  );
  const stops = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[data-message-menu]')].map((message) => message.tabIndex);
  const messages = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[data-message-menu]')];

  it('makes the newest message the only tab stop', async () => {
    const { container } = renderThree();

    await waitFor(() => expect(stops(container)).toEqual([-1, -1, 0]));
  });

  it('moves with ArrowUp and ArrowDown, jumps with Home and End, and the tab stop follows focus', async () => {
    const { container } = renderThree();
    const [first, second, third] = messages(container);
    third.focus();

    fireEvent.keyDown(third, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(second);
    await waitFor(() => expect(stops(container)).toEqual([-1, 0, -1]));
    fireEvent.keyDown(second, { key: 'Home' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'End' });
    expect(document.activeElement).toBe(third);
    // At the end, ArrowDown has nowhere to go and leaves focus (and the scroller) alone.
    fireEvent.keyDown(third, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(third);
  });

  it('follows the newest message as replies arrive, until the viewer picks one', async () => {
    const thread = (list: UIMessage[]) => (
      <Conversation className="h-full">
        <SidebarMessagesContent messages={list} assistantName="Imago" contextLabel={null} lastAssistantMessageId="m2" lastUserMessageId="m3" displayIsStreaming={false} remoteStreams={[]} />
      </Conversation>
    );
    const four = [...three, { id: 'm4', role: 'assistant', parts: [{ type: 'text', text: 'Four' }] } as UIMessage];
    const five = [...four, { id: 'm5', role: 'user', parts: [{ type: 'text', text: 'Five' }] } as UIMessage];
    const { container, rerender } = render(thread(three));
    await waitFor(() => expect(stops(container)).toEqual([-1, -1, 0]));

    rerender(thread(four));
    await waitFor(() => expect(stops(container)).toEqual([-1, -1, -1, 0]));

    // Once the viewer has focused a message, it stays the tab stop as more arrive.
    messages(container)[1].focus();
    rerender(thread(five));
    await waitFor(() => expect(stops(container)).toEqual([-1, 0, -1, -1, -1]));
  });

  it('still opens the focused message’s menu with Shift+F10', async () => {
    const { container } = renderThree();
    const [, second] = messages(container);
    second.focus();
    fireEvent.keyDown(second, { key: 'F10', shiftKey: true });

    expect(await screen.findByTestId('message-copy')).toBeInTheDocument();
  });
});
