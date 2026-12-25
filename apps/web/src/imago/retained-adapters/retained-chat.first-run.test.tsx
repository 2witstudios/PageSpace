// @vitest-environment jsdom
// A new person's first send (ONB-2.2, ONB-2.6): their conversation is recorded before anything is
// sent to it, and a request that could not start is kept.
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';
import { fakeWeb, type FakeRoute } from '@/imago/ui/test-support/fake-web';
import { pointers } from '@/imago/ui/chat/chat-model/fixtures';
import { createInitialState } from '@/imago/ui/store/state';
import { getUiState, setUiState, useUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { useFirstConversation } from '@/imago/ui/onboarding/first-conversation/use-first-conversation';
import { Hello } from '@/imago/ui/onboarding/hello/hello';
import type { SessionChatProps } from '@/imago/retained/components/agents/chat/SessionChat';
import type { ChatInputProps } from '@/imago/retained/components/ai/chat/input/ChatInput';
import { ChatAttachmentsProvider } from './chat-attachments';

const boundary = vi.hoisted(() => ({ session: null as SessionChatProps | null, chooseSource: undefined as ((walletId: string) => Promise<void>) | undefined }));
vi.mock('@/imago/retained/hooks/useConversationSpend', () => ({
  useConversationSpend: () => ({ spend: null }),
  useDriveSpend: () => ({ spend: { driveId: 'd1', options: [], resolved: { kind: 'spend', source: 'drive_wallet', walletId: 'w-d1' } } }),
}));
vi.mock('@/imago/retained/hooks/usePermissions', () => ({ usePermissions: () => ({ permissions: { canEdit: true } }) }));
vi.mock('./retained-provider', () => ({ RetainedSurface: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/imago/ui/chat/spend-strip/spend-strip', () => ({ SpendStrip: (props: { onChooseDraftSource?: (walletId: string) => Promise<void> }) => { boundary.chooseSource = props.onChooseDraftSource; return null; } }));
vi.mock('@/imago/retained/components/ai/chat/input', () => ({
  ChatInput: (props: ChatInputProps) => <><textarea placeholder={props.placeholder} value={props.value} readOnly /><button type="button" onClick={props.onSend}>Send</button></>,
}));
vi.mock('@/imago/retained/components/agents/chat/SessionChat', () => ({ default: (props: SessionChatProps) => { boundary.session = props; return <div data-conversation={props.conversationId} />; } }));
vi.mock('@/imago/retained/components/agents/chat/AssistantSessionChat', () => ({ default: () => null }));
const { RetainedChat } = await import('./retained-chat');

beforeEach(() => { setUiState(createInitialState()); boundary.session = null; boundary.chooseSource = undefined; });
afterEach(unmountAll);

const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); }); };
const REQUEST = 'I need you to price jobs';

function Host() {
  const { state, start, finish } = useFirstConversation();
  const conversationId = useUiState((state) => state.resources.chatConversationId);
  return (
    <RetainedChat agentId="p-imago" name="Imago" home conversationId={conversationId} resolving={false} firstRun={state.status === 'done' ? undefined : {
      begin: start,
      render: (slots) => <Hello {...slots} invitation={null} driveId="d1" driveName="Home" onLookAround={finish} />,
    }} />
  );
}

async function show(start: FakeRoute) {
  let made = 0;
  const web = fakeWeb({
    'GET /api/pages/p-imago': () => Response.json({ id: 'p-imago', title: 'Imago', driveId: 'd1', aiModel: '' }),
    'GET /api/user/builtin-agents': () => Response.json(pointers()),
    'GET /api/auth/me': () => Response.json({ name: 'Sam Rivera' }),
    'GET /api/onboarding': () => Response.json({ needsOnboarding: false, firstConversation: { completed: false, conversationId: null } }),
    'POST /api/ai/page-agents/p-imago/conversations': () => Response.json({ conversationId: `new-${(made += 1)}` }),
    'POST /api/onboarding': start,
  });
  const container = mount(<ImagoSWRProvider client={web.client}><ChatAttachmentsProvider><Host /></ChatAttachmentsProvider></ImagoSWRProvider>);
  await settle();
  return { container, web };
}
const press = async (container: HTMLElement, name: string) => {
  const button = [...container.querySelectorAll('button')].find((entry) => entry.textContent === name);
  if (!button) throw new Error(`no ${name}`);
  act(() => button.click());
  await settle();
};
const send = async (container: HTMLElement) => {
  act(() => { dispatch(transactions.setChatDraft, REQUEST); });
  await press(container, 'Send');
};

it('greets the person by name, and a starter fills the composer without sending', async () => {
  const { container, web } = await show(() => Response.json({}));
  expect(container.textContent).toContain('I can be anything you need me to be.');
  expect(container.textContent).toContain('Hi Sam, I’m Imago.');
  expect(container.querySelector('textarea')?.placeholder).toBe('I need you to be…');
  await press(container, 'I’m not sure yet. Help me work it out');
  expect(getUiState().resources.chatDraft).toBe('I’m not sure yet. Help me work it out');
  expect(web.count('POST /api/ai/page-agents/p-imago/conversations')).toBe(0);
});

it('records the conversation, with the request, and then sends into it', async () => {
  const bodies: unknown[] = [];
  const { container } = await show((request) => { bodies.push(request.body); return Response.json({ ok: true, conversationId: 'new-1' }); });
  await send(container);
  expect(bodies).toEqual([{ action: 'start', conversationId: 'new-1', firstRequest: REQUEST }]);
  expect(boundary.session).toMatchObject({ conversationId: 'new-1', initialSend: { text: REQUEST } });
  expect(getUiState().resources.chatDraft).toBe('');
});

it('keeps the request when it could not start, says nothing was made, and tries again in the same conversation', async () => {
  let fail = true;
  const { container, web } = await show(() => (fail ? new Response('no', { status: 500 }) : Response.json({ ok: true, conversationId: 'new-1' })));
  await send(container);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Your request is still here, and nothing was made.');
  expect(getUiState().resources.chatDraft).toBe(REQUEST);
  expect(boundary.session).toBeNull();
  fail = false;
  await press(container, 'Try again');
  expect(web.count('POST /api/ai/page-agents/p-imago/conversations')).toBe(1);
  expect(boundary.session).toMatchObject({ conversationId: 'new-1', initialSend: { text: REQUEST } });
});

it('goes to the conversation another tab already started, with the request kept and nothing sent', async () => {
  const { container } = await show(() => Response.json({ ok: true, conversationId: 'earlier' }));
  await send(container);
  expect(boundary.session?.conversationId).toBe('earlier');
  expect(boundary.session?.initialSend).toBeUndefined();
  expect(getUiState().resources.chatDraft).toBe(REQUEST);
});

it('sends as usual when they finished somewhere else meanwhile', async () => {
  const { container } = await show(() => Response.json({ error: 'done' }, { status: 409 }));
  await send(container);
  expect(boundary.session).toMatchObject({ conversationId: 'new-1', initialSend: { text: REQUEST } });
});

it('finishes the first run when they would rather look around', async () => {
  const bodies: unknown[] = [];
  const { container } = await show((request) => { bodies.push(request.body); return Response.json({ ok: true }); });
  await press(container, 'Look around first');
  expect(bodies).toEqual([{ action: 'finish' }]);
});

it('after a failed start and looking around, every new chat is a conversation of its own', async () => {
  const { container, web } = await show((request) =>
    ((request.body as { action: string }).action === 'start' ? new Response('no', { status: 500 }) : Response.json({ ok: true })));
  await send(container);
  await press(container, 'Look around');
  await press(container, 'Send');
  const first = boundary.session?.conversationId;
  act(() => { dispatch(transactions.startNewChat, undefined); });
  await settle();
  act(() => { dispatch(transactions.setChatDraft, 'A different subject'); });
  await press(container, 'Send');
  expect([first, boundary.session?.conversationId]).toEqual(['new-2', 'new-3']);
  expect(web.count('POST /api/ai/page-agents/p-imago/conversations')).toBe(3);
});

it('a choice of credits that fails sends nothing, and offers nothing that would', async () => {
  const { container } = await show(() => new Response('no', { status: 500 }));
  act(() => { dispatch(transactions.setChatDraft, 'half written'); });
  await settle();
  let refused = false;
  await act(async () => { await boundary.chooseSource?.('wallet-B').catch(() => { refused = true; }); });
  await settle();
  expect(refused).toBe(true);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Nothing was sent.');
  expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Try again')).toBe(false);
  expect(getUiState().resources.chatDraft).toBe('half written');
  expect(boundary.session).toBeNull();
});
