// @vitest-environment jsdom
// The first message of a chat, with the real composer, spend preview and Send button: the preview
// is read again on every wallet and credit event, and a Send during that read must not be lost.
import '@/imago/retained/test/setup';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { pointers } from '@/imago/ui/chat/chat-model/fixtures';
import { fakeWeb } from '@/imago/ui/test-support/fake-web';
import { createInitialState } from '@/imago/ui/store/state';
import { getUiState, setUiState, useUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { useRetainedChatSelection } from './session-selection';
import { ChatAttachmentsProvider } from './chat-attachments';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const socket = vi.hoisted(() => {
  const handlers = new Map<string, Set<() => void>>();
  return {
    handlers,
    on: (event: string, handler: () => void) => { handlers.set(event, (handlers.get(event) ?? new Set()).add(handler)); },
    off: (event: string, handler: () => void) => { handlers.get(event)?.delete(handler); },
  };
});
vi.mock('@/lib/auth/auth-fetch', async importOriginal => ({ ...await importOriginal<object>(), fetchWithAuth }));
vi.mock('@/imago/retained/stores/useSocketStore', () => ({
  useSocketStore: (select: (state: { socket: unknown }) => unknown) => select({ socket }),
}));
vi.mock('@/imago/retained/hooks/usePermissions', () => ({ usePermissions: () => ({ permissions: { canEdit: true } }) }));
vi.mock('@/imago/retained/components/ai/shared/chat/ChatMessagesArea', () => ({ ChatMessagesArea: () => null }));
vi.mock('./retained-provider', () => ({ RetainedSurface: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/imago/retained/components/ai/chat/input/ChatTextarea', () => ({
  ChatTextarea: ({ value, onChange, onSend, inputLabel }: { value: string; onChange: (value: string) => void; onSend: () => void; inputLabel?: string }) =>
    <textarea aria-label={inputLabel} value={value} onChange={event => onChange(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') onSend(); }} />,
}));
vi.mock('@/imago/retained/components/agents/chat/SessionChat', () => ({
  default: ({ conversationId, initialSend }: { conversationId: string; initialSend?: { text: string } }) => <div data-testid="session" data-conversation={conversationId}>{initialSend?.text}</div>,
}));
vi.mock('@/imago/retained/components/agents/chat/AssistantSessionChat', () => ({ default: () => null }));
const { RetainedChat } = await import('./retained-chat');

const source = (walletId: string) => Response.json({ driveId: 'd1', options: [], resolved: { kind: 'spend', source: 'drive_wallet', walletId, fallbackApplied: false, fallbackFrom: null } });
let recheck: { finish: (response: Response) => void };

beforeEach(() => {
  setUiState(createInitialState());
  useRetainedChatSelection.getState().select(null);
  socket.handlers.clear();
  let reads = 0;
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
    if (!url.startsWith('/api/wallets/')) return Response.json({});
    reads += 1;
    return reads === 1 ? source('w-drive') : new Promise<Response>(resolve => { recheck = { finish: resolve }; });
  });
});
afterEach(cleanup);

function Host() {
  const conversationId = useUiState(state => state.resources.chatConversationId);
  return <RetainedChat agentId="a1" name="Support" conversationId={conversationId} resolving={false} />;
}

/** A typed first message, with its source shown and then being checked again. */
async function duringRecheck() {
  const web = fakeWeb({
    'GET /api/pages/a1': () => Response.json({ id: 'a1', title: 'Support', driveId: 'd1', aiModel: '' }),
    'GET /api/user/builtin-agents': () => Response.json(pointers({ imago: null })),
    'POST /api/ai/page-agents/a1/conversations': () => Response.json({ conversationId: 'created' }),
  });
  render(<ImagoSWRProvider client={web.client}><ChatAttachmentsProvider><Host /></ChatAttachmentsProvider></ImagoSWRProvider>);
  await screen.findByLabelText('Message Support');
  act(() => { dispatch(transactions.setChatDraft, 'First message'); });
  const button = () => screen.getByRole('button', { name: 'Send message' });
  await waitFor(() => expect(button()).toBeEnabled());
  act(() => socket.handlers.get('credits:updated')?.forEach(handler => handler()));
  await screen.findByRole('status', { name: 'Resolving credit source' });
  return { web, button };
}
const finish = async (response: Response) => { await act(async () => { recheck.finish(response); await new Promise(resolve => setTimeout(resolve, 20)); }); };

it.each(['click', 'Enter'])('a %s while the source is checked again sends once the same payer is confirmed', async how => {
  const { web, button } = await duringRecheck();
  if (how === 'click') fireEvent.click(button());
  else fireEvent.keyDown(screen.getByLabelText('Message Support'), { key: 'Enter' });
  expect(web.writes()).toHaveLength(0);
  await finish(source('w-drive'));
  expect((await screen.findByTestId('session')).textContent).toBe('First message');
  expect(web.writes()).toHaveLength(1);
});

it.each([
  ['a different payer comes back', () => source('w-own')],
  ['the check fails', () => new Response('{}', { status: 503 })],
])('keeps the words and sends nothing when %s', async (_case, answer) => {
  const { web, button } = await duringRecheck();
  fireEvent.click(button());
  await finish(answer());
  expect(web.writes()).toHaveLength(0);
  expect(getUiState().resources.chatDraft).toBe('First message');
});

it('sends nothing by itself when the words were edited during the check', async () => {
  const { web, button } = await duringRecheck();
  fireEvent.click(button());
  act(() => { dispatch(transactions.setChatDraft, 'First message, longer'); });
  await finish(source('w-drive'));
  expect(web.writes()).toHaveLength(0);
  expect(getUiState().resources.chatDraft).toBe('First message, longer');
});

it('sends nothing by itself when nobody pressed Send', async () => {
  const { web } = await duringRecheck();
  await finish(source('w-drive'));
  expect(web.writes()).toHaveLength(0);
});
