// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { MessageRenderer } from '@/imago/retained/components/ai/shared/chat/MessageRenderer';
import { CompactMessageRenderer } from '@/imago/retained/components/ai/shared/chat/CompactMessageRenderer';
import type { ConversationMessage } from '@/imago/retained/components/ai/shared/chat/message-types';
import { WAKEUP_MESSAGE_SOURCE } from '@/lib/wakeups/wakeup-shared';
import { MESSAGE_SOURCE_WAKEUP } from '@pagespace/db/schema/conversations';

vi.mock('@/imago/retained/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'user-1', name: 'Test User', accountType: 'human' } }),
}));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => null }));

const setAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();

function wakeupMessage(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id: 'msg-w',
    role: 'user',
    source: 'wakeup',
    parts: [
      { type: 'text', text: '[Scheduled wakeup] You scheduled this check-in… Nobody typed this message.\n\nCheck the deploy' },
      {
        type: 'data-wakeup',
        data: { wakeupId: 'w1', kind: 'at', setAt, createdBy: 'agent', prompt: 'Check the deploy', changes: [], overflow: 0, targetTitles: [] },
      },
    ],
    ...overrides,
  } as unknown as ConversationMessage & UIMessage;
}

const renderers = [
  ['MessageRenderer', MessageRenderer],
  ['CompactMessageRenderer', CompactMessageRenderer],
] as const;

describe.each(renderers)('%s — a delivered scheduled wakeup', (_name, Renderer) => {
  it('should label it as a scheduled wakeup with the time it was set, never as the human', () => {
    render(<Renderer message={wakeupMessage()} />);
    expect(screen.getByTestId('wakeup-turn-label')).toHaveTextContent(/^Scheduled wakeup — set (today|yesterday) \d{2}:\d{2}$/);
    expect(screen.getByText('Check the deploy')).toBeInTheDocument();
    expect(screen.queryByText('Test User')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-message')).not.toBeInTheDocument();
  });

  it('given a watch, should list who changed what', () => {
    render(
      <Renderer
        message={wakeupMessage({
          parts: [
            { type: 'text', text: '[Watch triggered] …' },
            {
              type: 'data-wakeup',
              data: {
                wakeupId: 'w2', kind: 'watch', setAt, createdBy: 'dream', prompt: 'Summarise for me',
                changes: [
                  { at: setAt, actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' },
                  { at: setAt, actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' },
                ],
                overflow: 0, targetTitles: ['Roadmap'],
              },
            },
          ] as UIMessage['parts'],
        })}
      />,
    );
    expect(screen.getByTestId('wakeup-turn-label')).toHaveTextContent('Watch triggered — 2 changes');
    expect(screen.getByTestId('wakeup-turn-label')).toHaveTextContent('during a dream');
    expect(screen.getByText('Ada updated "Roadmap" (2 times)')).toBeInTheDocument();
    expect(screen.getByText('Summarise for me')).toBeInTheDocument();
  });

  it('given a typed message that merely carries a data-wakeup part, should render it as the human\'s (the server-set source decides)', () => {
    render(<Renderer message={wakeupMessage({ source: null })} />);
    expect(screen.queryByTestId('wakeup-turn')).not.toBeInTheDocument();
    expect(screen.getByText('Unknown')).toBeInTheDocument();
  });
});

describe('WAKEUP_MESSAGE_SOURCE — drift guard', () => {
  it('should be exactly the value the database schema defines', () => {
    expect(WAKEUP_MESSAGE_SOURCE).toBe(MESSAGE_SOURCE_WAKEUP);
  });
});
