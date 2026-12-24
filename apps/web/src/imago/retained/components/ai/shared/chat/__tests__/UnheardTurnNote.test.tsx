// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MESSAGE_SOURCE_VOICE_UNHEARD } from '@pagespace/db/schema/conversations';
import { VOICE_UNHEARD_MESSAGE_SOURCE } from '@/lib/ai/realtime/message-source';
import { MessageRenderer } from '../MessageRenderer';
import { CompactMessageRenderer } from '../CompactMessageRenderer';
import type { ConversationMessage } from '../message-types';

vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1', name: 'Test User', accountType: 'human' } }) }));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }), usePathname: () => '/d' }));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => null }));

afterEach(cleanup);

describe.each([['MessageRenderer', MessageRenderer], ['CompactMessageRenderer', CompactMessageRenderer]] as const)('%s', (_name, Renderer) => {
  it('given words that could not be written down, should say so in a line, not as anyone’s message', () => {
    render(<Renderer message={{ id: 'm', role: 'assistant', source: VOICE_UNHEARD_MESSAGE_SOURCE, parts: [{ type: 'text', text: '' }] } as ConversationMessage} />);
    expect(screen.getByTestId('unheard-turn').textContent).toBe('What you said on this call could not be written down.');
    expect(screen.queryByTestId('chat-message')).toBeNull();
  });
});

it('should read the same source the server writes', () => {
  expect(VOICE_UNHEARD_MESSAGE_SOURCE).toBe(MESSAGE_SOURCE_VOICE_UNHEARD);
});
