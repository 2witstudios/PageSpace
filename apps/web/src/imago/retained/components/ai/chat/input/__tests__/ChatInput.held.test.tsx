// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';

vi.mock('@/stores/useAssistantSettingsStore', () => ({
  useAssistantSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ currentProvider: 'anthropic', currentModel: 'claude-sonnet-5', loadSettings: vi.fn() }),
}));
vi.mock('@/hooks/useSpeechRecognition', () => ({
  useSpeechRecognition: () => ({ isListening: false, isSupported: false, error: null, toggleListening: vi.fn(), clearError: vi.fn() }),
}));
vi.mock('@/imago/retained/hooks/useMobileKeyboard', () => ({ useMobileKeyboard: () => ({ dismiss: vi.fn() }) }));
vi.mock('@/imago/retained/components/ai/chat/input/ChatTextarea', () => ({
  ChatTextarea: ({ value, onSend }: { value: string; onSend: () => void }) => (
    <textarea aria-label="Message" value={value} readOnly onKeyDown={(e) => { if (e.key === 'Enter') onSend(); }} />
  ),
}));
vi.mock('@/imago/retained/components/ui/floating-input', () => ({ InputFooter: ({ trailing }: { trailing?: React.ReactNode }) => <>{trailing}</> }));

import { ChatInput, type ChatInputProps } from '@/imago/retained/components/ai/chat/input/ChatInput';
import { useSendGate } from '@/imago/retained/hooks/useSendGate';

/** IMX-3.44, IMX-4.23: Send while the chat finds, or checks again, which wallet pays. */
describe('ChatInput while the payer is checked', () => {
  const onSend = vi.fn();
  const onEnqueue = vi.fn();
  const onSideQuestion = vi.fn();
  beforeEach(() => vi.clearAllMocks());

  const finding = { sendDisabled: true, isFindingPayer: true, payer: null };
  const checking = { sendWaits: true, payer: 'drive' };
  const known = { sendWaits: false, payer: 'drive' };
  const composer = (props: Partial<ChatInputProps>) => (
    <ChatInput value="hello" onChange={vi.fn()} onSend={onSend} onStop={vi.fn()} onSideQuestion={onSideQuestion} isStreaming={false} sendTarget="conv-1" {...props} />
  );
  const enter = () => fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
  const sendButton = () => screen.getByRole('button', { name: 'Send message' });

  it('holds the send, showing it as loading, and sends it once when the payer is confirmed', () => {
    const { rerender } = render(composer(checking));
    expect(sendButton()).toHaveAttribute('aria-busy', 'false');
    enter();
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(sendButton()).toHaveAttribute('aria-busy', 'true');

    rerender(composer(known));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(sendButton()).toHaveAttribute('aria-busy', 'false');
    rerender(composer(checking));
    rerender(composer(known));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('takes a click on Send the same way', () => {
    const { rerender } = render(composer(checking));
    fireEvent.click(sendButton());
    expect(onSend).not.toHaveBeenCalled();
    rerender(composer(known));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('sends the same words through the route they would have taken: a side question, or the queue', () => {
    const side = render(composer({ ...checking, value: '/btw why?' }));
    enter();
    side.rerender(composer({ ...known, value: '/btw why?' }));
    expect(onSideQuestion).toHaveBeenCalledTimes(1);
    side.unmount();

    const queue = render(composer({ ...checking, isStreaming: true, onEnqueue }));
    enter();
    expect(screen.getByRole('button', { name: 'Queue message' })).toHaveAttribute('aria-busy', 'true');
    queue.rerender(composer({ ...known, isStreaming: true, onEnqueue }));
    expect(onEnqueue).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('waits for an attached image to be ready, so it goes with the message', () => {
    const image = (processing: boolean) => [{ id: 'image-1', filename: 'a.png', mediaType: 'image/png', previewUrl: 'blob:a', processing }];
    const { rerender } = render(composer({ ...checking, attachments: image(true) }));
    enter();
    rerender(composer({ ...known, attachments: image(true) }));
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(sendButton()).toHaveAttribute('aria-busy', 'true');
    rerender(composer({ ...known, attachments: image(false) }));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('lets the send go when Escape is pressed twice during a reply', () => {
    const onCancelQueue = vi.fn();
    const streaming = { isStreaming: true, onEnqueue, onCancelQueue };
    const { rerender } = render(composer({ ...checking, ...streaming }));
    enter();
    const escape = () => fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Escape' });
    escape();
    escape();
    expect(onCancelQueue).toHaveBeenCalledTimes(1);
    rerender(composer(known));
    expect(onSend).not.toHaveBeenCalled();
    expect(onEnqueue).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<ChatInputProps>]>([
    ['the payer could not be found', { sendDisabled: true, sendWaits: false }],
    ['the payer refuses', { sendRefused: true }],
    ['the words changed', { value: 'hello, and' }],
    ['another conversation is shown', { sendTarget: 'conv-2' }],
    ['the chat is read-only', { disabled: true }],
    ['someone else is being answered', { remoteStreamingUser: { userId: 'u2', displayName: 'Ada' } }],
  ])('lets the send go when %s', (_, change) => {
    const { rerender } = render(composer(checking));
    enter();
    rerender(composer({ ...checking, ...change }));
    rerender(composer({ ...known, ...change, ...('sendDisabled' in change ? change : {}) }));
    // Back as it was: a send let go stays let go.
    rerender(composer(known));
    expect(onSend).not.toHaveBeenCalled();
    expect(sendButton()).toHaveAttribute('aria-busy', 'false');
  });

  it.each([false, true])('shows Send as loading before any payer was shown, and keeps the words without holding them (streaming: %s)', (isStreaming) => {
    const props = { isStreaming, onEnqueue, variant: 'sidebar' as const };
    const button = () => screen.getByRole('button', { name: isStreaming ? 'Queue message' : 'Send message' });
    const { rerender } = render(composer({ ...props, ...finding }));
    expect(button()).toHaveAttribute('aria-busy', 'true');
    expect(button()).toBeDisabled();
    enter();
    fireEvent.click(button());
    rerender(composer({ ...props, ...known }));
    expect(button()).toHaveAttribute('aria-busy', 'false');
    expect(button()).toBeEnabled();
    expect(onSend).not.toHaveBeenCalled();
    expect(onEnqueue).not.toHaveBeenCalled();
    enter();
    expect(isStreaming ? onEnqueue : onSend).toHaveBeenCalledTimes(1);
  });

  it('shows no loading while there is nothing to send, on Send or on the Queue button of a phone', () => {
    const empty = { ...finding, value: '', variant: 'sidebar' as const, onEnqueue };
    const { rerender } = render(composer(empty));
    expect(sendButton()).toHaveAttribute('aria-busy', 'false');
    expect(sendButton()).toBeDisabled();
    rerender(composer({ ...empty, attachments: [{ id: 'image-1', filename: 'a.png', mediaType: 'image/png', previewUrl: 'blob:a', processing: false }] }));
    expect(sendButton()).toHaveAttribute('aria-busy', 'true');

    rerender(composer({ ...empty, isStreaming: true }));
    expect(screen.queryByRole('button', { name: 'Queue message' })).toBeNull();
    rerender(composer({ ...empty, isStreaming: true, value: 'hello' }));
    expect(screen.getByRole('button', { name: 'Queue message' })).toHaveAttribute('aria-busy', 'true');
  });

  it('does not show loading in a chat that cannot be written in', () => {
    render(composer({ ...finding, disabled: true }));
    expect(sendButton()).toHaveAttribute('aria-busy', 'false');
  });

  describe('with the payer checked first, again, and changed (useSendGate)', () => {
    const paysFrom = (walletId: string) => ({
      spend: { resolved: { kind: 'spend' as const, source: 'drive_wallet' as const, walletId, fallbackApplied: false, fallbackFrom: null } },
      isPending: false,
      error: null,
    });
    const reading = { spend: null, isPending: true, error: null };
    const failed = { spend: null, isPending: false, error: new Error('503') };
    const image = (processing: boolean) => [{ id: 'image-1', filename: 'a.png', mediaType: 'image/png', previewUrl: 'blob:a', processing }];
    function Gated({ preview, ...props }: { preview: Parameters<typeof useSendGate>[1] } & Partial<ChatInputProps>) {
      return composer({ ...useSendGate('conv-1', preview), ...props });
    }

    it('sends nothing from the first check, and holds a press from a re-check for the payer shown', () => {
      const { rerender } = render(<Gated preview={reading} />);
      expect(sendButton()).toHaveAttribute('aria-busy', 'true');
      enter();
      rerender(<Gated preview={failed} />);
      expect(sendButton()).toHaveAttribute('aria-busy', 'false');
      expect(sendButton()).toBeDisabled();
      rerender(<Gated preview={reading} />);
      expect(sendButton()).toHaveAttribute('aria-busy', 'true');
      rerender(<Gated preview={paysFrom('w-1')} />);
      expect(onSend).not.toHaveBeenCalled();

      rerender(<Gated preview={reading} />);
      expect(sendButton()).toHaveAttribute('aria-busy', 'false');
      enter();
      expect(sendButton()).toHaveAttribute('aria-busy', 'true');
      rerender(<Gated preview={paysFrom('w-2')} />);
      expect(onSend).not.toHaveBeenCalled();
      expect(sendButton()).toHaveAttribute('aria-busy', 'false');

      rerender(<Gated preview={reading} />);
      enter();
      rerender(<Gated preview={paysFrom('w-2')} />);
      expect(onSend).toHaveBeenCalledTimes(1);
    });

    it.each<[string, number]>([['w-1', 1], ['w-2', 0]])('keeps a held send to its payer through two re-checks while an image is prepared: found again as %s', (walletId, sends) => {
      const { rerender } = render(<Gated preview={paysFrom('w-1')} attachments={image(true)} />);
      rerender(<Gated preview={reading} attachments={image(true)} />);
      enter();
      rerender(<Gated preview={paysFrom('w-1')} attachments={image(true)} />);
      rerender(<Gated preview={reading} attachments={image(true)} />);
      rerender(<Gated preview={reading} attachments={image(false)} />);
      expect(onSend).not.toHaveBeenCalled();
      rerender(<Gated preview={paysFrom(walletId)} attachments={image(false)} />);
      expect(onSend).toHaveBeenCalledTimes(sends);
      expect(sendButton()).toHaveAttribute('aria-busy', 'false');
    });
  });
});
