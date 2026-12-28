// @vitest-environment jsdom
import { createElement, useState, type ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, press, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { del, patch } from '@/lib/auth/auth-fetch';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import { connectSocket, dropSocket } from '@/test/realtime-mocks';
import { createMockSocket } from '@/test/socket-mocks';
import { useSocketStore } from '@/stores/useSocketStore';
import { useThreadInboxStore } from '@/stores/useThreadInboxStore';
import { useThreadPanelStore } from '@/stores/useThreadPanelStore';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { keepThreadOnEditEscape, ThreadPanel, type ThreadPanelProps } from './ThreadPanel';

const spies = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: spies.fetchWithAuth,
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));

// The composer is covered by its own tests; here it only has to show the label it was given.
vi.mock('@/components/shared/MessageInput', () => ({
  MessageInput: (props: { alsoSendToParentLabel?: string; placeholder?: string }) =>
    createElement('div', { 'data-testid': 'composer' }, props.alsoSendToParentLabel ?? 'no-label'),
}));

// Rich text, link previews, attachments, reactions and hover actions are rendered by their own
// components; here they only need to stand in so the thread's own markup can be asserted.
vi.mock('@/components/messages/RichText', () => ({
  RichText: (props: { content: string }) => createElement('span', null, props.content),
  addHardLineBreaks: (content: string) => content,
}));
vi.mock('@/components/messages/MessageLinkPreviews', () => ({ MessageLinkPreviews: () => null }));
vi.mock('@/components/shared/MessageAttachments', () => ({ MessageAttachments: () => null }));
vi.mock('@/components/shared/MessageReactions', () => ({ MessageReactions: () => null }));
vi.mock('@/components/shared/MessageHoverToolbar', () => ({
  MessageHoverToolbar: ({ canEdit, onEdit, onDelete }: { canEdit: boolean; onEdit: () => void; onDelete: () => void }) =>
    canEdit
      ? createElement(
          'div',
          null,
          createElement('button', { 'aria-label': 'Edit reply', onClick: onEdit }),
          createElement('button', { 'aria-label': 'Delete reply', onClick: onDelete }),
        )
      : null,
}));

const keyboard = vi.hoisted(() => ({ isOpen: false, height: 0 }));
vi.mock('@/hooks/useMobileKeyboard', () => ({
  useMobileKeyboard: () => keyboard,
}));

const CHANNEL_REPLY = {
  id: 'r1',
  content: 'Screens are in the doc',
  createdAt: '2026-10-12T09:00:00.000Z',
  userId: 'u2',
  user: { id: 'u2', name: 'Dana', image: null },
  editedAt: '2026-10-12T09:05:00.000Z',
  reactions: [],
};

const AGENT_REPLY = {
  id: 'r2',
  content: 'Drafted the checklist',
  createdAt: '2026-10-12T09:10:00.000Z',
  userId: null,
  aiMeta: { senderName: 'Launch agent', senderType: 'agent' },
  reactions: [],
};

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

type Listing = { messages: unknown[]; hasMore: false; nextCursor: null; isFollowing: boolean };

const listing = (overrides: Partial<Listing> = {}): Listing => ({
  messages: [CHANNEL_REPLY, AGENT_REPLY],
  hasMore: false,
  nextCursor: null,
  isFollowing: false,
  ...overrides,
});

/** The tab's one connection, which the panel hears of a reconnect from. */
const tab = createMockSocket();
const realtime = { socket: () => tab, disconnect: () => {} };

const parentSlot = createElement('p', null, 'Parent post body');

const renderPanel = (
  overrides: Partial<ThreadPanelProps> = {},
  data: Listing = listing(),
  host: (panel: ReactNode) => ReactNode = (panel) => panel,
) => {
  const onClose = vi.fn();
  const fetcher = vi.fn(async () => data);
  mount(
    <RealtimeProvider client={realtime}>
      {host(createElement(ThreadPanel, {
        source: 'channel',
        contextId: 'page-1',
        parentId: 'root-1',
        currentUserId: 'me',
        driveId: 'drive-1',
        parentSlot,
        resolveAuthor: (_id: string | null | undefined, fallback?: string | null) => ({
          name: fallback ?? 'Member',
          image: null,
        }),
        replyCountHint: 2,
        contextLabel: '#launch-ops',
        alsoSendToParentLabel: 'Also send to #launch-ops',
        onClose,
        fetcher,
        ...overrides,
      }))}
    </RealtimeProvider>,
  );
  return { onClose, fetcher };
};

const findButton = (label: string): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.getAttribute('aria-label') === label,
  );

// useDraft also goes through fetchWithAuth; only the follow route is what these tests assert on.
const followCalls = (): unknown[][] =>
  spies.fetchWithAuth.mock.calls.filter((call) => String(call[0]).includes('/follow'));

const headText = (): string =>
  document.querySelector('[data-testid="thread-panel"] > div')?.textContent ?? '';

describe('ThreadPanel', () => {
  beforeEach(() => {
    spies.fetchWithAuth.mockReset();
    spies.fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
  });

  afterEach(() => {
    unmountAll();
  });

  test('channel thread head reads "Thread #launch-ops" and × is labelled "Close thread"', async () => {
    const { onClose } = renderPanel();
    await flush();

    assert({
      given: 'a channel thread with the context label #launch-ops',
      should: 'show the 48px head "Thread #launch-ops"',
      actual: headText().includes('Thread #launch-ops'),
      expected: true,
    });

    const close = findButton('Close thread');
    assert({
      given: 'the thread head',
      should: 'label the × button "Close thread" and give it a matching title',
      actual: close?.getAttribute('title'),
      expected: 'Close thread',
    });

    if (close) click(close);
    assert({
      given: 'the × button is clicked',
      should: 'call the close handler once',
      actual: onClose.mock.calls.length,
      expected: 1,
    });
  });

  test('DM thread head reads "Thread Dana · DM"', async () => {
    renderPanel({
      source: 'dm',
      contextId: 'conv-1',
      contextLabel: 'Dana · DM',
      alsoSendToParentLabel: 'Also send to Dana',
    });
    await flush();

    assert({
      given: 'a DM thread with the context label Dana · DM',
      should: 'show the head "Thread Dana · DM"',
      actual: headText().includes('Thread Dana · DM'),
      expected: true,
    });
  });

  test('the follow pill reads "Follow" when not following and "Following" when following', async () => {
    renderPanel({}, listing({ isFollowing: false }));
    await flush();

    const pill = findButton('Follow thread');
    assert({
      given: 'a thread the user does not follow',
      should: 'show the visible label "Follow" on the pill',
      actual: pill?.textContent?.trim(),
      expected: 'Follow',
    });
  });

  test('following shows the "Following" pill and toggling POSTs to the channel follow route', async () => {
    renderPanel({}, listing({ isFollowing: false }));
    await flush();

    const pill = findButton('Follow thread');
    if (pill) click(pill);
    await flush();

    assert({
      given: 'the Follow pill is clicked on a channel thread',
      should: 'POST to the channel follow route for the root message',
      actual: followCalls()[0],
      expected: ['/api/channels/page-1/messages/root-1/follow', { method: 'POST' }],
    });
  });

  test('a followed thread shows "Following" and DELETEs on toggle', async () => {
    renderPanel({}, listing({ isFollowing: true }));
    await flush();

    const pill = findButton('Unfollow thread');
    assert({
      given: 'a thread the user already follows',
      should: 'show the visible label "Following"',
      actual: pill?.textContent?.trim(),
      expected: 'Following',
    });

    if (pill) click(pill);
    await flush();

    assert({
      given: 'Following is clicked',
      should: 'DELETE the follow for the root message',
      actual: followCalls()[0],
      expected: ['/api/channels/page-1/messages/root-1/follow', { method: 'DELETE' }],
    });
  });

  test('a DM thread follows through the DM follow route', async () => {
    renderPanel(
      { source: 'dm', contextId: 'conv-1', contextLabel: 'Dana · DM', alsoSendToParentLabel: 'Also send to Dana' },
      listing({ isFollowing: false }),
    );
    await flush();

    const pill = findButton('Follow thread');
    if (pill) click(pill);
    await flush();

    assert({
      given: 'the Follow pill is clicked on a DM thread',
      should: 'POST to the DM follow route for the root message',
      actual: followCalls()[0],
      expected: ['/api/messages/conv-1/root-1/follow', { method: 'POST' }],
    });
  });

  test('replies show the Agent badge and "(edited)" marker, and the count line reads N replies', async () => {
    renderPanel();
    await flush();

    const text = document.body.textContent ?? '';

    assert({
      given: 'a reply from an agent',
      should: 'show the "Agent" badge',
      actual: text.includes('Agent'),
      expected: true,
    });
    assert({
      given: 'a reply with an editedAt timestamp',
      should: 'show "(edited)"',
      actual: text.includes('(edited)'),
      expected: true,
    });
    assert({
      given: 'two replies in the thread',
      should: 'show the "2 replies" divider',
      actual: document.querySelector('[data-testid="thread-divider-count"]')?.textContent,
      expected: '2 replies',
    });
  });

  test('the composer offers the parent-specific also-send label', async () => {
    renderPanel();
    await flush();

    assert({
      given: 'a channel thread',
      should: 'pass "Also send to #launch-ops" to the composer checkbox',
      actual: document.querySelector('[data-testid="composer"]')?.textContent,
      expected: 'Also send to #launch-ops',
    });
  });
});

describe('ThreadPanel agent-account marker (Agent Signup)', () => {
  beforeEach(() => {
    spies.fetchWithAuth.mockReset();
    spies.fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
  });

  afterEach(() => {
    unmountAll();
  });

  const badges = (): Element[] => Array.from(document.querySelectorAll('[aria-label="AI agent account"]'));
  const replyFor = (id: string): Element | undefined =>
    Array.from(document.querySelectorAll('[data-testid="thread-reply"]')).find((row) =>
      row.textContent?.includes(id),
    );

  test('marks a channel reply from an AI agent account, not the human or the AI-page persona', async () => {
    renderPanel(
      {},
      listing({
        messages: [
          CHANNEL_REPLY,
          AGENT_REPLY,
          {
            id: 'r3',
            content: 'Agent account reply',
            createdAt: '2026-10-12T09:20:00.000Z',
            userId: 'u9',
            user: { id: 'u9', name: 'PageSpace Support', image: null, accountType: 'agent' },
            reactions: [],
          },
        ],
      }),
    );
    await flush();

    assert({
      given: 'a human reply, an AI-page persona reply and an agent-account reply',
      should: 'render exactly one AgentBadge, on the agent-account reply',
      actual: { count: badges().length, onAgent: replyFor('Agent account reply')?.contains(badges()[0] ?? null) ?? false },
      expected: { count: 1, onAgent: true },
    });
  });

  test('marks a DM reply whose sender is an AI agent account', async () => {
    renderPanel(
      { source: 'dm', contextId: 'conv-1', contextLabel: 'Support · DM', alsoSendToParentLabel: 'Also send to Support' },
      listing({
        messages: [
          {
            id: 'd1',
            content: 'DM agent reply',
            createdAt: '2026-10-12T09:20:00.000Z',
            senderId: 'u9',
            sender: { id: 'u9', name: 'PageSpace Support', image: null, accountType: 'agent' },
            reactions: [],
          },
        ],
      }),
    );
    await flush();

    assert({
      given: 'a DM thread reply from an agent account',
      should: 'render the AgentBadge beside the sender name',
      actual: replyFor('DM agent reply')?.querySelector('[aria-label="AI agent account"]') !== null,
      expected: true,
    });
  });
});

describe('ThreadPanel composer above the on-screen keyboard', () => {
  beforeEach(() => {
    spies.fetchWithAuth.mockReset();
    spies.fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  afterEach(() => {
    keyboard.isOpen = false;
    keyboard.height = 0;
    unmountAll();
  });

  test('the composer does not add the keyboard to a frame that already ends at it', async () => {
    keyboard.isOpen = true;
    keyboard.height = 320;
    renderPanel();
    await flush();
    const composer = document.querySelector<HTMLElement>('[data-testid="composer"]')?.parentElement;
    assert({
      given: 'a 320px on-screen keyboard, with Imago’s frame already sized to the visible screen above it',
      should: 'keep only its own padding (the keyboard covers the home indicator), not pad by the keyboard a second time',
      actual: composer?.style.paddingBottom,
      expected: '0.75rem',
    });
  });
});

describe('ThreadPanel text of a reply being edited', () => {
  const OWN = { ...CHANNEL_REPLY, id: 'mine', content: 'My reply', userId: 'me' };
  const mine = listing({ messages: [CHANNEL_REPLY, OWN] });
  const listeners = new Map<string, (data: unknown) => void>();

  const field = (): HTMLTextAreaElement | null => document.querySelector('textarea');
  const shown = (): string | null => {
    const row = field()?.closest('[data-testid="thread-reply"]');
    return row ? `${[...document.querySelectorAll('[data-testid="thread-reply"]')].indexOf(row)}: ${field()?.value}` : null;
  };
  const clickOn = (label: string): void => {
    const button = findButton(label) ?? [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
    if (!button) throw new Error(`no button ${label}`);
    click(button);
  };
  /** The page builds a new panel when the thread moves between the sheet and the side column. */
  const move = async (overrides: Partial<ThreadPanelProps> = {}) => {
    unmountAll();
    renderPanel(overrides, mine);
    await flush();
  };
  const startEdit = async (text: string) => {
    renderPanel({}, mine);
    await flush();
    clickOn('Edit reply');
    const input = field();
    if (!input) throw new Error('no edit field');
    typeInto(input, text);
  };

  beforeEach(() => {
    spies.fetchWithAuth.mockReset();
    spies.fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    listeners.clear();
    const socket = { on: (name: string, on: (data: unknown) => void) => listeners.set(name, on), off: () => {}, emit: () => {} };
    useSocketStore.setState({ socket: socket as never, connectionStatus: 'connected' });
  });
  afterEach(() => {
    unmountAll();
    useSocketStore.setState({ socket: null, connectionStatus: 'disconnected' });
    useThreadPanelStore.setState({ replyEdits: {} });
  });

  test('asks for the replies again after a reconnect, and keeps the edit', async () => {
    const { fetcher } = renderPanel({}, mine);
    await flush();
    const before = fetcher.mock.calls.length;
    clickOn('Edit reply');
    typeInto(field() as HTMLTextAreaElement, 'My reply, longer');
    fetcher.mockResolvedValue({ ...mine, messages: [...mine.messages, { ...CHANNEL_REPLY, id: 'missed', content: 'Sent while away' }] });
    act(() => dropSocket(tab));
    act(() => connectSocket(tab));
    await flush();
    assert({
      given: 'a reply sent while the socket was down, and an edit open when it reconnects',
      should: 'ask once, show the missed reply and leave the edit as typed',
      actual: [before, fetcher.mock.calls.length, document.body.textContent?.includes('Sent while away'), field()?.value],
      expected: [1, 2, true, 'My reply, longer'],
    });
  });

  test('stays, as an edit of that reply, when the thread moves between sheet and side column', async () => {
    await startEdit('My reply, longer');
    await move();
    const sideColumn = shown();
    await move();
    assert({
      given: 'a reply being edited, and the thread moved to the side column and back',
      should: 'still show that reply as being edited, with the typed text',
      actual: [sideColumn, shown()],
      expected: ['1: My reply, longer', '1: My reply, longer'],
    });
  });

  test('stays when all of it was removed', async () => {
    await startEdit('');
    await move();
    assert({
      given: 'an edit that was emptied, and the thread moved',
      should: 'still show the empty edit, not the old text',
      actual: shown(),
      expected: '1: ',
    });
  });

  for (const [how, end] of [
    ['saved', () => clickOn('Save')],
    ['cancelled', () => clickOn('Cancel')],
    ['cancelled with Escape', () => void press(field() as HTMLTextAreaElement, 'Escape')],
    ['deleted on another device', () => act(() => listeners.get('message_deleted')?.({ messageId: 'mine' }))],
  ] as const) {
    test(`goes when the reply is ${how}`, async () => {
      await startEdit('My reply, longer');
      end();
      await flush();
      await move();
      assert({
        given: `an edit that was ${how}, and the thread moved`,
        should: 'not bring the edit back',
        actual: { shown: shown(), kept: Object.keys(useThreadPanelStore.getState().replyEdits) },
        expected: { shown: null, kept: [] },
      });
    });
  }

  test('Escape in the sheet cancels the edit and leaves the thread open', async () => {
    const onOpenChange = vi.fn();
    renderPanel({}, mine, (panel) => (
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent aria-describedby={undefined} onEscapeKeyDown={keepThreadOnEditEscape}>
          <SheetTitle>Thread</SheetTitle>
          {panel}
        </SheetContent>
      </Sheet>
    ));
    await flush();
    clickOn('Edit reply');
    press(field() as HTMLTextAreaElement, 'Escape');
    const first = { editing: shown() !== null, asksToClose: onOpenChange.mock.calls.length };
    press(document.querySelector('[data-testid="composer"]') as HTMLElement, 'Escape');
    assert({
      given: 'the thread in the phone sheet, Escape in the edit field and then Escape elsewhere',
      should: 'cancel only the edit first, then ask to close the thread',
      actual: [first, onOpenChange.mock.calls],
      expected: [{ editing: false, asksToClose: 0 }, [[false]]],
    });
  });

  test('belongs to the person who typed it', async () => {
    await startEdit('My reply, longer');
    await move({ currentUserId: 'u2' });
    const theirs = shown();
    await move();
    assert({
      given: 'the panel shown for somebody else, then for its writer again',
      should: 'show the edit to its writer only',
      actual: [theirs, shown()],
      expected: [null, '1: My reply, longer'],
    });
  });
});

describe('ThreadPanel, a change the server refuses', () => {
  const OWN = { ...CHANNEL_REPLY, id: 'mine', content: 'My reply', userId: 'me', editedAt: null };
  const LAST = { ...CHANNEL_REPLY, id: 'r3', content: 'Last' };
  const listeners = new Map<string, (data: unknown) => void>();
  const replies = () => [...document.querySelectorAll('[data-testid="thread-reply"]')].map((row) => row.querySelector('span:not([class])')?.textContent ?? null);
  const refusal = () => {
    let refuse: (error: Error) => void = () => {};
    const request = new Promise<never>((_, no) => { refuse = no; });
    return { request, refuse: async (error = new Error('busy')) => { refuse(error); await flush(); } };
  };
  const threads = new Map<string, unknown[]>();
  let showThread: (parentId: string) => void = () => {};
  const openThread = async () => {
    const Host = () => {
      const [parentId, setParentId] = useState('root-1');
      showThread = (id) => act(() => setParentId(id));
      return createElement(ThreadPanel, {
        source: 'channel', contextId: 'page-1', parentId, currentUserId: 'me', driveId: 'd', parentSlot,
        resolveAuthor: () => ({ name: 'Member', image: null }), contextLabel: '#x', alsoSendToParentLabel: 'x', onClose: () => {},
        fetcher: async (url: string) => listing({ messages: threads.get(new URL(url, 'http://x.test').searchParams.get('parentId') ?? '') ?? [] }),
      });
    };
    mount(<RealtimeProvider client={realtime}><Host /></RealtimeProvider>);
    await flush();
  };
  const save = (text: string) => {
    click(findButton('Edit reply') as HTMLButtonElement);
    typeInto(document.querySelector('textarea') as HTMLTextAreaElement, text);
    click([...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Save') as HTMLButtonElement);
  };
  const live = (event: string, data: unknown) => act(() => listeners.get(event)?.(data));

  beforeEach(() => {
    listeners.clear();
    threads.clear();
    threads.set('root-1', [CHANNEL_REPLY, OWN, LAST]);
    threads.set('root-2', [{ ...CHANNEL_REPLY, id: 'elsewhere', content: 'Another thread' }]);
    vi.mocked(patch).mockReset().mockResolvedValue(undefined);
    vi.mocked(del).mockReset().mockResolvedValue(undefined);
    const socket = { on: (name: string, on: (data: unknown) => void) => listeners.set(name, on), off: () => {}, emit: () => {} };
    useSocketStore.setState({ socket: socket as never, connectionStatus: 'connected' });
  });
  afterEach(() => {
    unmountAll();
    useSocketStore.setState({ socket: null, connectionStatus: 'disconnected' });
    useThreadPanelStore.setState({ replyEdits: {} });
  });

  test('an edit goes back to the old text', async () => {
    const { request, refuse } = refusal();
    vi.mocked(patch).mockReturnValueOnce(request);
    await openThread();
    save('Changed');
    await flush();
    const during = replies();
    await refuse();
    assert({
      given: 'an edited reply, and a server that refuses the edit',
      should: 'show the edit, then the old text and why',
      actual: [during, replies(), document.body.textContent?.includes('Failed to edit reply')],
      expected: [
        ['Screens are in the doc', 'Changed', 'Last'],
        ['Screens are in the doc', 'My reply', 'Last'],
        true,
      ],
    });
  });

  test('an edit leaves a newer one alone', async () => {
    const { request, refuse } = refusal();
    vi.mocked(patch).mockReturnValueOnce(request);
    await openThread();
    save('Changed');
    live('message_edited', { messageId: 'mine', content: 'From my phone', editedAt: '2026-10-12T10:00:00.000Z' });
    await refuse();
    assert({
      given: 'a newer edit of the same reply before the refusal',
      should: 'keep the newer text',
      actual: replies()[1],
      expected: 'From my phone',
    });
  });

  test('a deletion puts the reply back in its place', async () => {
    const { request, refuse } = refusal();
    vi.mocked(del).mockReturnValueOnce(request);
    await openThread();
    click(findButton('Delete reply') as HTMLButtonElement);
    await flush();
    const during = replies();
    await refuse();
    assert({
      given: 'a deleted reply, and a server that refuses the deletion',
      should: 'hide it, then show it where it was',
      actual: [during, replies()],
      expected: [['Screens are in the doc', 'Last'], ['Screens are in the doc', 'My reply', 'Last']],
    });
  });

  test('a deletion leaves a reply gone that is gone', async () => {
    await openThread();
    const { request, refuse } = refusal();
    vi.mocked(del).mockReturnValueOnce(request);
    click(findButton('Delete reply') as HTMLButtonElement);
    await refuse(Object.assign(new Error('Message not found'), { status: 404 }));
    assert({
      given: 'a reply that was already deleted elsewhere',
      should: 'not bring it back, nor report a failure',
      actual: [replies(), document.body.textContent?.includes('Failed')],
      expected: [['Screens are in the doc', 'Last'], false],
    });
  });

  test('after another thread was opened, only its own thread changes', async () => {
    const { request, refuse } = refusal();
    vi.mocked(patch).mockReturnValueOnce(request);
    await openThread();
    save('Changed');
    showThread('root-2');
    await flush();
    await refuse();
    const open = [replies(), document.body.textContent?.includes('Failed')];
    showThread('root-1');
    await flush();
    assert({
      given: 'an edit refused once another thread is open',
      should: 'say nothing there, and show the old text in the thread it was made in',
      actual: [open, replies()],
      expected: [[['Another thread'], false], ['Screens are in the doc', 'My reply', 'Last']],
    });
  });

  test('after coming back to its thread, an edit still on its way is shown, and undone', async () => {
    const { request, refuse } = refusal();
    vi.mocked(patch).mockReturnValueOnce(request);
    await openThread();
    save('Changed');
    showThread('root-2');
    await flush();
    showThread('root-1');
    await flush();
    const back = replies()[1];
    await refuse();
    assert({
      given: 'an edit not yet answered, another thread and back, and then a refusal',
      should: 'show the edit until it is refused',
      actual: [back, replies()[1]],
      expected: ['Changed', 'My reply'],
    });
  });

  test('a live reply of another channel is not shown', async () => {
    await openThread();
    const reply = (id: string, pageId: string) => ({ ...CHANNEL_REPLY, id, content: id, pageId, parentId: 'root-1' });
    live('new_message', reply('stray', 'page-2'));
    live('new_message', reply('own', 'page-1'));
    assert({
      given: 'replies that name another channel and this one',
      should: 'show this channel’s only',
      actual: replies().slice(3),
      expected: ['own'],
    });
  });
});

describe('ThreadPanel and the new-replies count', () => {
  test('replies arriving while the thread is open', async () => {
    const { bump, contextUnreadCount } = useThreadInboxStore.getState();
    const reply = (rootMessageId: string) => bump({ source: 'channel', contextId: 'page-1', rootMessageId });
    const count = () => contextUnreadCount('channel', 'page-1');
    useThreadInboxStore.setState({ contexts: {} });
    reply('root-1');
    renderPanel();
    await flush();
    const opened = count();
    act(() => reply('root-1'));
    const first = count();
    act(() => reply('root-1'));
    const second = count();
    act(() => reply('root-2'));

    assert({
      given: 'an open thread with a reply from before, two while it is open, and one in another thread',
      should: 'count nothing for the open thread, only the other',
      actual: [opened, first, second, count()],
      expected: [0, 0, 0, 1],
    });
  });
});
