// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { MessageRenderer } from '../MessageRenderer';
import { CompactMessageRenderer } from '../CompactMessageRenderer';
import type { ConversationMessage } from '../message-types';

vi.mock('@/imago/retained/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'user-1', name: 'Test User' } }),
}));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => null }));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }), usePathname: () => '/imago' }));

afterEach(cleanup);

const setAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const wakeup = (source: string | null) =>
  ({
    id: 'msg-w',
    role: 'user',
    source,
    parts: [
      { type: 'text', text: '[Scheduled wakeup] … Nobody typed this message.\n\nSee if the deploy finished' },
      { type: 'data-wakeup', data: { wakeupId: 'w1', kind: 'at', setAt, createdBy: 'agent', prompt: 'See if the deploy finished', changes: [], overflow: 0, targetTitles: [] } },
    ],
  }) as unknown as ConversationMessage & UIMessage;

describe.each([
  ['MessageRenderer', MessageRenderer],
  ['CompactMessageRenderer', CompactMessageRenderer],
] as const)('Imago %s — a delivered scheduled wakeup (SLP-1.2)', (_name, Renderer) => {
  it('labels it as a scheduled wakeup with the time it was set, never as the human', () => {
    render(<Renderer message={wakeup('wakeup')} />);
    expect(screen.getByTestId('wakeup-turn-label')).toHaveTextContent(/^Scheduled wakeup — set (today|yesterday) \d{2}:\d{2}$/);
    expect(screen.getByText('See if the deploy finished')).toBeInTheDocument();
  });

  it('renders a message without the server-set source as an ordinary turn', () => {
    render(<Renderer message={wakeup(null)} />);
    expect(screen.queryByTestId('wakeup-turn')).not.toBeInTheDocument();
  });
});
