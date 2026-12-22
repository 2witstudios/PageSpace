// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { MessageRenderer } from '../MessageRenderer';
import { CompactMessageRenderer } from '../CompactMessageRenderer';
import type { ConversationMessage } from '../message-types';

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
