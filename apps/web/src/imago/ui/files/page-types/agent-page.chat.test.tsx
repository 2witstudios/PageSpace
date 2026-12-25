// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import type { FileUIPart } from 'ai';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SWRConfig } from 'swr';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { ChatAttachmentsProvider } from '@/imago/retained-adapters/chat-attachments';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { chatPaths } from '@/imago/ui/chat/chat-api/chat-api';
import { agentConversation, conversationsPage, driveAgentsBody, pointers } from '@/imago/ui/chat/chat-model/fixtures';
import { ChatPane } from '@/imago/ui/chat/chat-pane/chat-pane';
import { PageView } from '@/imago/ui/files/page-view/page-view';
import { pageKey } from '@/imago/ui/files/page-object/page-object';
import { stageFor } from '@/imago/ui/frame/stage/stage';
import { createInitialState } from '@/imago/ui/store/state';
import { getUiState, setUiState } from '@/imago/ui/store/store';
import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { click, mount as mountBare, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { fakeWeb } from '@/imago/ui/test-support/fake-web';
import { fakeRealtime } from '@/imago/ui/test-support/fake-realtime';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { AgentPage } from './agent-page';
import type { PageTypeProps } from './shared';

const mount = (node: ReactNode) => mountBare(<RealtimeProvider client={fakeRealtime().client}>{node}</RealtimeProvider>);

const sendTurn = vi.hoisted(() => vi.fn(async (_id: string, _text: string, _files?: FileUIPart[]) => true));
vi.mock('@/imago/retained/components/agents/chat/useAgentSessionChat', () => ({
  useAgentSessionChat: ({ conversationId }: { conversationId: string }) => ({
    messages: [], remoteStreams: [], messagesLoadStatus: 'loaded',
    handleSend: (text: string, files?: FileUIPart[]) => sendTurn(conversationId, text, files),
  }),
}));
vi.mock('@/imago/retained/components/layout/right-sidebar/ai-assistant/SidebarChatTab', () => ({
  SidebarMessagesContent: () => null,
}));
vi.mock('@/imago/retained/components/ai/shared/chat', () => ({ UndoAiChangesDialog: () => null }));
vi.mock('@/imago/retained/components/ai/shared/chat/ChatMessagesArea', () => ({ ChatMessagesArea: () => null }));
vi.mock('@/imago/retained-adapters/running-call', () => ({ CallBarInChat: () => null }));
vi.mock('@/imago/retained/components/agents/chat/ImagoVoiceCallToggle', () => ({ ImagoVoiceCallToggle: () => null }));
vi.mock('@/imago/retained/components/ai/chat/input/ProviderModelSelector', () => ({ ProviderModelSelector: () => null }));
vi.mock('@/imago/retained-adapters/retained-provider', () => ({ RetainedSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/imago/retained-adapters/agent-settings', () => ({ AgentSettings: () => null }));
vi.mock('@/imago/ui/chat/chips-row/chips-row', () => ({ ChipsRow: () => null }));
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: async () => Response.json({}),
}));
vi.mock('@/imago/retained/hooks/usePermissions', () => ({ usePermissions: () => ({ permissions: { canEdit: true } }) }));
vi.mock('@/hooks/usePageTree', () => ({ usePageTree: () => ({ tree: [] }) }));
vi.mock('@/imago/retained/hooks/useConversationSpend', () => ({
  useConversationSpend: () => ({ spend: { options: [], resolved: { kind: 'spend', source: 'drive_wallet', walletId: 'w-d1' } }, isPending: false }),
  useDriveSpend: () => ({ spend: { options: [], resolved: { kind: 'spend', source: 'drive_wallet', walletId: 'w-d1' } } }),
}));
vi.mock('@/imago/ui/chat/spend-strip/spend-strip', () => ({
  SpendStrip: ({ onChooseDraftSource }: { onChooseDraftSource?: (id: string) => Promise<void> }) => onChooseDraftSource
    ? <button type="button" onClick={() => void onChooseDraftSource('wallet')}>Choose draft source</button>
    : null,
}));
vi.mock('@/lib/ai/shared/utils/image-resize', () => ({
  MAX_IMAGES_PER_MESSAGE: 5,
  resizeImageForVision: async () => ({ dataUrl: 'data:image/png;base64,AA==', mediaType: 'image/png' }),
}));
vi.mock('@/imago/routing/navigation', () => ({
  useRouter: () => ({}),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const pageId = 'p-imago';
const page = { id: pageId, driveId: 'd1', title: 'Imago', type: 'AI_CHAT' } as PageTypeProps['page'];
const otherPage = { ...page, id: 'p-launch', title: 'Launch Agent' };
const sidebarId = 'sidebar-conversation';
const createdId = 'new-conversation';

beforeEach(() => {
  window.history.replaceState(null, '', '/d1/files/p-imago');
  setUiState(createInitialState());
  useRetainedChatSelection.getState().select(null);
  sendTurn.mockClear();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: vi.fn(() => 'blob:attachment'),
    revokeObjectURL: vi.fn(),
  }));
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

function chatWeb(create = () => Promise.resolve(Response.json({ conversationId: createdId }))) {
  return fakeWeb({
    [`GET ${chatPaths.builtinAgents}`]: () => Response.json(pointers()),
    [`GET ${chatPaths.conversations(pageId, 0)}`]: () => Response.json(conversationsPage([agentConversation(sidebarId), agentConversation('imago-earlier')])),
    [`GET ${chatPaths.conversations(otherPage.id, 0)}`]: () => Response.json(conversationsPage([agentConversation('launch-latest'), agentConversation('launch-earlier')])),
    [`GET ${chatPaths.driveAgents('d1')}`]: () => Response.json(driveAgentsBody([otherPage])),
    [`GET /api/pages/${pageId}`]: () => Response.json({ ...page, aiModel: 'gpt-4o' }),
    [`GET /api/pages/${otherPage.id}`]: () => Response.json({ ...otherPage, aiModel: 'gpt-4o' }),
    [`GET /api/pages/${pageId}/breadcrumbs`]: () => Response.json([{ id: pageId, title: 'Imago' }]),
    [`GET /api/pages/${otherPage.id}/breadcrumbs`]: () => Response.json([{ id: otherPage.id, title: otherPage.title }]),
    [`POST /api/ai/page-agents/${pageId}/conversations`]: create,
    [`POST /api/ai/page-agents/${otherPage.id}/conversations`]: create,
  });
}

function show(create?: () => Promise<Response>) {
  const web = chatWeb(create);
  const container = mount(
    <ImagoSWRProvider client={web.client}>
      <ChatAttachmentsProvider>
        <main><AgentPage page={page} driveId="d1" pageId={pageId} /></main>
        <ChatPane stage={stageFor('/d1/files/p-imago')} driveName="Home" homeDriveId="d1" />
      </ChatAttachmentsProvider>
    </ImagoSWRProvider>,
  );
  return { center: container.querySelector('main')!, sidebar: container.querySelector('aside')!, web };
}

const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); };
const input = (host: HTMLElement) => host.querySelector('textarea')!;
const send = (host: HTMLElement) => click(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!);
const previews = (host: HTMLElement) => [...host.querySelectorAll('img[alt$=".png"]')].map(img => img.getAttribute('alt'));
function attach(host: HTMLElement, name: string) {
  const picker = host.querySelector('input[type="file"]')!;
  act(() => {
    Object.defineProperty(picker, 'files', { configurable: true, value: [new File(['image'], name, { type: 'image/png' })] });
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const filePart = (filename: string) => ({ type: 'file', url: 'data:image/png;base64,AA==', mediaType: 'image/png', filename });
const writes = (web: ReturnType<typeof fakeWeb>) => web.writes().map(({ body }) => body);

function Navigation() {
  const [openPageId, setOpenPageId] = useState<string | null>(null);
  const path = openPageId === null ? '/d1/files' : `/d1/files/${openPageId}`;
  const open = (id: string | null) => {
    window.history.replaceState(null, '', id === null ? '/d1/files' : `/d1/files/${id}`);
    setOpenPageId(id);
  };
  return (
    <>
      <button type="button" onClick={() => open(pageId)}>Open Imago</button>
      <button type="button" onClick={() => open(otherPage.id)}>Open another agent</button>
      <button type="button" onClick={() => open(null)}>Return to Pages</button>
      <main>{openPageId === null ? null : <PageView driveId="d1" pageId={openPageId} />}</main>
      <ChatPane stage={stageFor(path)} driveName="Home" homeDriveId="d1" />
    </>
  );
}

test.each([
  { title: 'Imago', chooseAgent: false, activeThread: 'imago-earlier' },
  { title: 'Launch Agent', chooseAgent: true, activeThread: 'launch-earlier' },
])('navigation preserves the $title sidebar conversation and draft', async ({ title, chooseAgent, activeThread }) => {
  window.history.replaceState(null, '', '/d1/files');
  const web = chatWeb();
  const container = mount(
    <ImagoSWRProvider client={web.client}>
      <SWRConfig value={{ fallback: { [pageKey(pageId)]: page, [pageKey(otherPage.id)]: otherPage } }}>
        <ChatAttachmentsProvider><Navigation /></ChatAttachmentsProvider>
      </SWRConfig>
    </ImagoSWRProvider>,
  );
  await settle();
  const sidebar = container.querySelector('aside')!;
  const center = container.querySelector('main')!;
  const navigate = (label: string) => click([...container.querySelectorAll('button')].find(button => button.textContent === label)!);
  if (chooseAgent) {
    click(sidebar.querySelector<HTMLElement>('summary[aria-label="Choose agent: Imago"]')!);
    click([...sidebar.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(button => button.textContent?.includes(title))!);
  }
  act(() => dispatch(transactions.openConversation, activeThread));
  await settle();
  const sidebarInput = input(sidebar);
  typeInto(sidebarInput, 'Keep this sidebar draft');

  navigate('Open Imago');
  await settle();
  expect(sidebar.querySelector(`summary[aria-label="Choose agent: ${title}"]`)).not.toBeNull();
  expect(input(center).value).toBe('');
  click([...center.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(button => button.textContent === 'History')!);
  await settle();
  click(center.querySelector<HTMLButtonElement>(`[data-conversation-id="${sidebarId}"] button`)!);
  typeInto(input(center), 'A draft for Imago');
  expect(sidebarInput.value).toBe('Keep this sidebar draft');
  expect(getUiState().resources.chatConversationId).toBe(activeThread);

  navigate('Open another agent');
  await settle();
  expect(input(center).getAttribute('aria-label')).toBe('Message Launch Agent');
  expect(input(center).value).toBe('');
  typeInto(input(center), 'First message for Launch Agent');
  send(center);
  await settle();
  expect(web.writes().map(request => request.url)).toEqual([`/api/ai/page-agents/${otherPage.id}/conversations`]);
  expect(sendTurn.mock.calls).toEqual([[createdId, 'First message for Launch Agent', []]]);
  expect(input(sidebar)).toBe(sidebarInput);
  expect(sidebarInput.value).toBe('Keep this sidebar draft');

  navigate('Return to Pages');
  await settle();
  expect(input(center)).toBeNull();
  expect(input(sidebar)).toBe(sidebarInput);
  expect(sidebar.querySelector(`summary[aria-label="Choose agent: ${title}"]`)).not.toBeNull();
  send(sidebar);
  await settle();
  expect(sendTurn.mock.calls.at(-1)).toEqual([activeThread, 'Keep this sidebar draft', undefined]);
});

test('sidebar input and send stay in the existing thread while the same agent is blank in the center', async () => {
  const { center, sidebar, web } = show();
  await settle();
  typeInto(input(sidebar), 'Sidebar question');
  attach(sidebar, 'sidebar.png');
  await settle();
  expect([input(center).value, previews(center), previews(sidebar)]).toEqual(['', [], ['sidebar.png']]);

  typeInto(input(center), 'Keep the center draft');
  attach(center, 'center.png');
  await settle();
  send(sidebar);
  await settle();
  expect(sendTurn.mock.calls).toEqual([[sidebarId, 'Sidebar question', [filePart('sidebar.png')]]]);
  expect(input(center).value).toBe('Keep the center draft');
  expect(previews(center)).toEqual(['center.png']);
  expect(writes(web)).toEqual([]);
});

test('center first send adopts the new thread and hands off its attachment without moving the sidebar', async () => {
  const { center, sidebar, web } = show();
  await settle();
  typeInto(input(sidebar), 'Pending sidebar draft');
  attach(sidebar, 'sidebar.png');
  typeInto(input(center), 'First center message');
  attach(center, 'center.png');
  await settle();
  send(center);
  await settle();

  expect(writes(web)).toHaveLength(1);
  expect(sendTurn.mock.calls).toEqual([[createdId, 'First center message', [filePart('center.png')]]]);
  expect(getUiState().resources.chatConversationId).toBeNull();
  expect([input(center).value, previews(center)]).toEqual(['', []]);
  expect([input(sidebar).value, previews(sidebar)]).toEqual(['Pending sidebar draft', ['sidebar.png']]);
  typeInto(input(center), 'Next center draft');
  send(sidebar);
  await settle();
  expect(sendTurn.mock.calls.at(-1)).toEqual([sidebarId, 'Pending sidebar draft', [filePart('sidebar.png')]]);
  expect(input(center).value).toBe('Next center draft');
});

test('choosing the center draft source adopts an empty thread and carries its unsent text and file', async () => {
  const { center, sidebar, web } = show();
  await settle();
  typeInto(input(center), 'Unsent center message');
  attach(center, 'center.png');
  await settle();
  click([...center.querySelectorAll('button')].find(button => button.textContent === 'Choose draft source')!);
  await settle();
  expect(writes(web)).toEqual([{ walletId: 'wallet' }]);
  expect(sendTurn).not.toHaveBeenCalled();
  expect(getUiState().resources.chatConversationId).toBeNull();
  expect(input(sidebar).value).toBe('');
  expect(input(center).value).toBe('Unsent center message');
  expect(previews(center)).toEqual(['center.png']);
  send(center);
  await settle();
  expect(sendTurn.mock.calls).toEqual([[createdId, 'Unsent center message', [filePart('center.png')]]]);
});

test('separate drafts stay separate when both hosts open the exact same conversation', async () => {
  window.history.replaceState(null, '', `/d1/files/p-imago?conversationId=${sidebarId}`);
  const { center, sidebar } = show();
  await settle();
  typeInto(input(center), 'Only in center');
  expect(input(sidebar).value).toBe('');
  typeInto(input(sidebar), 'Only in sidebar');
  expect(input(center).value).toBe('Only in center');
  send(center);
  await settle();
  expect(sendTurn.mock.calls).toEqual([[sidebarId, 'Only in center', undefined]]);
  expect(input(sidebar).value).toBe('Only in sidebar');
});

test('the sidebar blank draft creates and opens its own thread with text and attachments', async () => {
  const { center, sidebar, web } = show();
  await settle();
  click(sidebar.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!);
  typeInto(input(sidebar), 'First sidebar message');
  attach(sidebar, 'sidebar.png');
  await settle();
  send(sidebar);
  await settle();
  expect(writes(web)).toHaveLength(1);
  expect(sendTurn.mock.calls).toEqual([[createdId, 'First sidebar message', [filePart('sidebar.png')]]]);
  expect(getUiState().resources.chatConversationId).toBe(createdId);
  expect([input(center).value, input(sidebar).value, previews(center), previews(sidebar)]).toEqual(['', '', [], []]);
});

test('shell draft and attachments survive closing and reopening its composer', async () => {
  const { center, sidebar } = show();
  await settle();
  typeInto(input(sidebar), 'Keep across History');
  attach(sidebar, 'sidebar.png');
  const history = sidebar.querySelector<HTMLButtonElement>('button[aria-label="Chat history"]')!;
  const historyComposer = sidebar.querySelector('textarea[data-testid="chat-textarea"]')!;
  click(history);
  await settle();
  expect(sidebar.querySelector('textarea[data-testid="chat-textarea"]')).toBe(historyComposer);
  expect(historyComposer.closest('[hidden]')).not.toBeNull();
  click(history);
  await settle();
  expect([input(sidebar).value, previews(sidebar)]).toEqual(['Keep across History', ['sidebar.png']]);
  expect([input(center).value, previews(center)]).toEqual(['', []]);
  send(sidebar);
  await settle();
  expect(sendTurn.mock.calls).toEqual([[sidebarId, 'Keep across History', [filePart('sidebar.png')]]]);
  expect([input(sidebar).value, previews(sidebar)]).toEqual(['', []]);
});

test('a pending center creation cannot replace a newer blank center', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const { center, sidebar, web } = show(() => pending);
  await settle();
  typeInto(input(center), 'Previous draft');
  send(center);
  await settle();
  expect(writes(web)).toHaveLength(1);

  click(center.querySelector<HTMLButtonElement>('button[aria-label="Start a new conversation"]')!);
  typeInto(input(center), 'New draft');
  finish(Response.json({ conversationId: createdId }));
  await settle();
  expect(sendTurn).not.toHaveBeenCalled();
  expect(getUiState().resources.chatConversationId).toBeNull();
  expect([input(center).value, input(sidebar).value]).toEqual(['New draft', '']);
});

test.each([
  ['blank', null],
  ['existing', sidebarId],
] as const)('the %s center keeps its composer across tabs and resets it on explicit New', async (_kind, conversationId) => {
  if (conversationId) window.history.replaceState(null, '', `/d1/files/p-imago?conversationId=${conversationId}`);
  const { center, sidebar } = show();
  await settle();
  typeInto(input(center), 'Keep across center tabs');
  attach(center, 'center.png');
  await settle();
  click([...center.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === 'History')!);
  await settle();
  expect(center.querySelector('textarea')).toBeNull();
  click([...center.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === 'Chat')!);
  await settle();
  expect([input(center).value, previews(center)]).toEqual(['Keep across center tabs', ['center.png']]);
  expect([input(sidebar).value, previews(sidebar)]).toEqual(['', []]);

  send(center);
  await settle();
  expect(sendTurn.mock.calls).toEqual([[conversationId ?? createdId, 'Keep across center tabs', [filePart('center.png')]]]);
  expect([input(center).value, previews(center)]).toEqual(['', []]);
  typeInto(input(center), 'Discard this draft');
  attach(center, 'discard.png');
  await settle();
  click(center.querySelector<HTMLButtonElement>('button[aria-label="Start a new conversation"]')!);
  await settle();
  expect([input(center).value, previews(center)]).toEqual(['', []]);
});
