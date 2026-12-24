// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import React from 'react';

vi.mock('@/stores/useAssistantSettingsStore', () => ({
  useAssistantSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({
      webSearchEnabled: false,
      writeMode: false,
      showPageTree: false,
      toggleWebSearch: vi.fn(),
      toggleWriteMode: vi.fn(),
      toggleShowPageTree: vi.fn(),
      currentProvider: 'anthropic',
      currentModel: 'claude-opus-4-7',
      setProviderSettings: vi.fn(),
      loadSettings: vi.fn(),
    }),
}));

vi.mock('@/hooks/useSpeechRecognition', () => ({
  useSpeechRecognition: () => ({
    isListening: false,
    isSupported: false,
    error: null,
    toggleListening: vi.fn(),
    clearError: vi.fn(),
  }),
}));

vi.mock('@/imago/retained/hooks/useMobileKeyboard', () => ({
  useMobileKeyboard: () => ({ dismiss: vi.fn() }),
}));

vi.mock('../ChatTextarea', () => ({
  ChatTextarea: () => <textarea data-testid="chat-textarea" readOnly />,
}));

vi.mock('@/components/ai/chat/input/AttachButton', () => ({
  AttachButton: () => <div data-testid="attach-button" />,
}));

vi.mock('@/components/ai/chat/input/AttachmentPreviewStrip', () => ({
  AttachmentPreviewStrip: () => null,
}));

vi.mock('@/imago/retained/components/ui/floating-input', () => ({
  InputFooter: () => <div data-testid="input-footer" />,
}));

import { ChatInput } from '../ChatInput';

const baseProps = {
  value: '',
  onChange: vi.fn(),
  onSend: vi.fn(),
  onStop: vi.fn(),
  isStreaming: false,
};

beforeEach(() => {
  vi.clearAllMocks();
});

/**
 * The textarea suppresses its own focus ring (`focus-visible:shadow-none`, the
 * corner-wedge fix), so the focus indicator must live on the composer
 * container: an inset outline around the whole input square, buttons included.
 * The compact sidebar card keeps its own border/shadow focus state instead.
 */
describe('ChatInput — container focus indicator', () => {
  it('given the main variant, the composer container carries a focus-within outline', () => {
    const { container } = render(<ChatInput {...baseProps} variant="main" />);
    const composer = container.firstElementChild as HTMLElement;

    expect(composer).toHaveClass('rounded-2xl');
    expect(composer).toHaveClass('focus-within:outline-2');
    expect(composer).toHaveClass('-outline-offset-2');
    expect(composer).toHaveClass('focus-within:outline-ring/50');
  });

  it('given the sidebar variant, the compact card keeps its focus state and gains no inset outline', () => {
    const { container } = render(<ChatInput {...baseProps} variant="sidebar" />);
    const composer = container.firstElementChild as HTMLElement;

    expect(composer).toHaveClass('focus-within:border-ring/50');
    expect(composer).not.toHaveClass('focus-within:outline-2');
  });
});
