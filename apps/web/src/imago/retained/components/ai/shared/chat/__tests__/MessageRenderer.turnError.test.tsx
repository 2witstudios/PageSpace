// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { MessageRenderer } from '../MessageRenderer';
import { CompactMessageRenderer } from '../CompactMessageRenderer';
import type { ConversationMessage } from '../message-types';
import { ContinueTurnProvider } from '@/imago/retained/components/messages/ContinueTurnContext';

vi.mock('@/imago/retained/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'user-1', name: 'Test User' } }),
}));

vi.mock('@/imago/retained/hooks/useSocket', () => ({
  useSocket: () => null,
}));

vi.mock('@/imago/routing/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/account',
}));

const providerErrorMessage = {
  id: 'msg-err-1',
  role: 'assistant',
  parts: [
    { type: 'text', text: 'Partial output' },
    { type: 'data-turn-error', data: { code: 'provider-error' } },
  ],
} as unknown as ConversationMessage & UIMessage;

describe('Imago chat renderers — persisted data-turn-error parts', () => {
  afterEach(cleanup);
  it('renders a persisted provider-error notice in MessageRenderer', () => {
    render(<MessageRenderer message={providerErrorMessage} />);
    expect(screen.getByTestId('turn-error-notice').textContent).toBe(
      'The assistant could not complete its response. Please try again.',
    );
  });

  it('renders a persisted provider-error notice in CompactMessageRenderer', () => {
    render(<CompactMessageRenderer message={providerErrorMessage} />);
    expect(screen.getByTestId('turn-error-notice').textContent).toBe(
      'The assistant could not complete its response. Please try again.',
    );
  });
});

describe('Imago chat renderers — a turn cut short (#3317)', () => {
  afterEach(cleanup);
  const stopped = (code: string) =>
    ({ id: 'msg-stop', role: 'assistant', parts: [{ type: 'text', text: 'Read three pages.' }, { type: 'data-turn-error', data: { code } }] }) as unknown as ConversationMessage & UIMessage;

  it.each([
    ['MessageRenderer', MessageRenderer],
    ['CompactMessageRenderer', CompactMessageRenderer],
  ])('says why the turn stopped and continues it, in %s', (_name, Renderer) => {
    const onContinue = vi.fn();
    render(
      <ContinueTurnProvider value={{ messageId: 'msg-stop', onContinue }}>
        <Renderer message={stopped('step-budget')} />
      </ContinueTurnProvider>,
    );
    expect(screen.getByText('Read three pages.')).toBeInTheDocument();
    expect(screen.getByTestId('turn-error-notice')).toHaveTextContent('Stopped at step limit');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenCalledOnce();
  });

  it('names a tool-calls stop as its own reason', () => {
    render(<MessageRenderer message={stopped('tool-calls-no-finish')} />);
    expect(screen.getByTestId('turn-error-notice')).toHaveTextContent('Stopped before finishing');
  });

  it('offers no Continue on an older message, outside a live chat, or on a real error', () => {
    const at = (messageId: string, message: ConversationMessage & UIMessage) => (
      <ContinueTurnProvider value={{ messageId, onContinue: vi.fn() }}><MessageRenderer message={message} /></ContinueTurnProvider>
    );
    const { rerender } = render(at('a-later-message', stopped('step-budget')));
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    rerender(<MessageRenderer message={stopped('step-budget')} />);
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    rerender(at('msg-err-1', providerErrorMessage));
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
  });
});
