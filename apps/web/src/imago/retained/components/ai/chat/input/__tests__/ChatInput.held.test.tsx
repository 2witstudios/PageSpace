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
vi.mock('@/imago/retained/components/ui/floating-input', () => ({ InputFooter: () => null }));

import { ChatInput, type ChatInputProps } from '@/imago/retained/components/ai/chat/input/ChatInput';
import { useSendGate } from '@/imago/retained/hooks/useSendGate';

/** IMX-3.44: Enter while the chat is still finding which wallet pays. */
describe('ChatInput while the payer is being found', () => {
  const onSend = vi.fn();
  const onEnqueue = vi.fn();
  const onSideQuestion = vi.fn();
  beforeEach(() => vi.clearAllMocks());

  const finding = { sendWaits: true, payer: null };
  const known = { sendWaits: false, payer: 'drive' };
  const composer = (props: Partial<ChatInputProps>) => (
    <ChatInput value="hello" onChange={vi.fn()} onSend={onSend} onStop={vi.fn()} onSideQuestion={onSideQuestion} isStreaming={false} sendTarget="conv-1" {...props} />
  );
  const enter = () => fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
  const sendButton = () => screen.getByRole('button', { name: 'Send message' });

  it('holds the send, showing it as loading, and sends it once when the payer is known', () => {
    const { rerender } = render(composer(finding));
    expect(sendButton()).toHaveAttribute('aria-busy', 'false');
    enter();
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(sendButton()).toHaveAttribute('aria-busy', 'true');

    rerender(composer(known));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(sendButton()).toHaveAttribute('aria-busy', 'false');
    rerender(composer(finding));
    rerender(composer(known));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('takes a click on Send the same way', () => {
    const { rerender } = render(composer(finding));
    fireEvent.click(sendButton());
    expect(onSend).not.toHaveBeenCalled();
    rerender(composer(known));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('sends the same words through the route they would have taken: a side question, or the queue', () => {
    const side = render(composer({ ...finding, value: '/btw why?' }));
    enter();
    side.rerender(composer({ ...known, value: '/btw why?' }));
    expect(onSideQuestion).toHaveBeenCalledTimes(1);
    side.unmount();

    const queue = render(composer({ ...finding, isStreaming: true, onEnqueue }));
    enter();
    expect(screen.getByRole('button', { name: 'Queue message' })).toHaveAttribute('aria-busy', 'true');
    queue.rerender(composer({ ...known, isStreaming: true, onEnqueue }));
    expect(onEnqueue).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('waits for an attached image to be ready, so it goes with the message', () => {
    const image = (processing: boolean) => [{ id: 'image-1', filename: 'a.png', mediaType: 'image/png', previewUrl: 'blob:a', processing }];
    const { rerender } = render(composer({ ...finding, attachments: image(true) }));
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
    const { rerender } = render(composer({ ...finding, ...streaming }));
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
    const { rerender } = render(composer(finding));
    enter();
    rerender(composer({ ...finding, ...change }));
    rerender(composer({ ...known, ...change, ...('sendDisabled' in change ? change : {}) }));
    // Back as it was: a send let go stays let go.
    rerender(composer(known));
    expect(onSend).not.toHaveBeenCalled();
    expect(sendButton()).toHaveAttribute('aria-busy', 'false');
  });

  describe('with the payer checked first, again, and changed (useSendGate)', () => {
    const paysFrom = (walletId: string) => ({
      spend: { resolved: { kind: 'spend' as const, source: 'drive_wallet' as const, walletId, fallbackApplied: false, fallbackFrom: null } },
      isPending: false,
      error: null,
    });
    const checking = { spend: null, isPending: true, error: null };
    const image = (processing: boolean) => [{ id: 'image-1', filename: 'a.png', mediaType: 'image/png', previewUrl: 'blob:a', processing }];
    function Gated({ preview, ...props }: { preview: Parameters<typeof useSendGate>[1] } & Partial<ChatInputProps>) {
      return composer({ ...useSendGate('conv-1', preview), ...props });
    }

    it('sends a press from the first check to whoever is found, and one from a re-check only to the payer shown', () => {
      const { rerender } = render(<Gated preview={checking} />);
      enter();
      rerender(<Gated preview={paysFrom('w-1')} />);
      expect(onSend).toHaveBeenCalledTimes(1);

      rerender(<Gated preview={checking} />);
      enter();
      expect(sendButton()).toHaveAttribute('aria-busy', 'true');
      rerender(<Gated preview={paysFrom('w-2')} />);
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(sendButton()).toHaveAttribute('aria-busy', 'false');

      rerender(<Gated preview={checking} />);
      enter();
      rerender(<Gated preview={paysFrom('w-2')} />);
      expect(onSend).toHaveBeenCalledTimes(2);
    });

    it.each<[string, number]>([['w-1', 1], ['w-2', 0]])('keeps a press from the first check to the payer then shown, while an image is prepared: re-checked as %s', (walletId, sends) => {
      const { rerender } = render(<Gated preview={checking} attachments={image(true)} />);
      enter();
      rerender(<Gated preview={paysFrom('w-1')} attachments={image(true)} />);
      rerender(<Gated preview={checking} attachments={image(true)} />);
      rerender(<Gated preview={checking} attachments={image(false)} />);
      expect(onSend).not.toHaveBeenCalled();
      rerender(<Gated preview={paysFrom(walletId)} attachments={image(false)} />);
      expect(onSend).toHaveBeenCalledTimes(sends);
      expect(sendButton()).toHaveAttribute('aria-busy', 'false');
    });
  });
});
