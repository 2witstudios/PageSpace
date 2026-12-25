import '@/test/imago-setup';
import { getUiState, setUiState } from '@/imago/ui/store/store';
import { createInitialState } from '@/imago/ui/store/state';
// @vitest-environment jsdom
/**
 * SessionChat Component Tests — Phase 6.
 *
 * The state hook is mocked; this suite covers the component shell: the
 * context switch (full MessageRenderer via ChatMessagesArea in 'page',
 * CompactMessageRenderer via SidebarMessagesContent in 'console'), the
 * composer wiring (clear-on-send, restore-draft-on-refusal), the loading/error
 * states, and read-only gating.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { FileUIPart } from 'ai';
import type { ImageAttachment } from '@/lib/ai/shared/hooks/useImageAttachments';
import type { AgentInfo } from '@/types/agent';
import { ReloadForNewPerson } from '@/imago/lib/auth/reload-for-new-person';
import { useAskUserAnswerContext } from '@/components/ai/shared/chat/ask-user/AskUserAnswerContext';
import { TurnErrorNotice } from '@/components/messages/TurnErrorNotice';

const chatState = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}));

vi.mock('../useAgentSessionChat', () => ({
  useAgentSessionChat: vi.fn(() => chatState.current),
}));

vi.mock('@/components/ai/shared/chat/ChatMessagesArea', () => ({
  ChatMessagesArea: () => {
    const ctx = useAskUserAnswerContext();
    return (
      <div data-testid="chat-messages-area" data-ask-user-ctx={ctx ? 'present' : 'absent'}>
        <TurnErrorNotice messageId="reply-1" data={{ code: 'step-budget' }} />
      </div>
    );
  },
}));

const imageState = vi.hoisted(() => ({ attachments: [] as ImageAttachment[], files: [] as FileUIPart[], remove: vi.fn() }));
vi.mock('@/imago/retained-adapters/chat-attachments', () => ({ useChatAttachments: () => ({ attachments: imageState.attachments, addFiles: vi.fn(), removeFile: imageState.remove, restoreFiles: vi.fn(), getFilesForSend: () => imageState.files }) }));
// A pane's draft is classic's useDraft: localStorage here, with the server sync stubbed.
vi.mock('@/lib/draft/draft.io', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/draft/draft.io')>()),
  fetchDraft: vi.fn(async () => null),
  saveDraft: vi.fn(async () => {}),
  deleteDraft: vi.fn(async () => {}),
}));
// A pane's own attachments (classic's useImageAttachments) read the same fixture, so the composer wiring holds either way.
vi.mock('@/lib/ai/shared/hooks/useImageAttachments', () => ({ useImageAttachments: () => ({ attachments: imageState.attachments, addFiles: vi.fn(), removeFile: imageState.remove, restoreFiles: vi.fn(), getFilesForSend: () => imageState.files }) }));
const sidebarContent = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
vi.mock('@/components/layout/right-sidebar/ai-assistant/SidebarChatTab', () => ({
  SidebarMessagesContent: (props: Record<string, unknown>) => {
    sidebarContent.props = props;
    return <div data-testid="sidebar-messages-content" />;
  },
}));

vi.mock('@/components/ai/chat/input', () => ({
  ChatInput: ({
    value,
    onChange,
    onSend,
    onSideQuestion,
    disabled,
    placeholder,
    commandDriveId,
    driveId,
    crossDrive,
    hasVision,
    sendDisabled,
    sendWaits,
  }: {
    value: string;
    onChange: (v: string) => void;
    onSend: () => void;
    onSideQuestion?: () => void;
    disabled?: boolean;
    placeholder?: string;
    commandDriveId?: string;
    driveId?: string;
    crossDrive?: boolean;
    hasVision?: boolean;
    sendDisabled?: boolean;
    sendWaits?: boolean;
  }) => (
    <div data-testid="chat-gate" data-gate={sendDisabled ? 'closed' : sendWaits ? 'waits' : 'open'}>
      <input
        data-testid="chat-input"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        data-command-drive-id={commandDriveId ?? 'none'}
        data-mention-drive-id={driveId ?? 'none'}
        data-cross-drive={crossDrive}
        data-vision={hasVision}
        onChange={(e) => onChange(e.target.value)}
      />
      <button data-testid="chat-side-question" onClick={onSideQuestion} />
      <button data-testid="chat-send" onClick={onSend}>
        Send
      </button>
    </div>
  ),
}));

vi.mock('@/components/ai/shared/chat', () => ({
  UndoAiChangesDialog: () => null,
}));

const assistantChatState = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}));

// The drive the server counts for a message sent from here.
const askSideQuestion = vi.hoisted(() => vi.fn());
vi.mock('@/components/ai/btw/useSideQuestion', async (original) => ({ ...(await original<object>()), useSideQuestion: () => ({ state: null, ask: askSideQuestion, dismiss: vi.fn() }) }));
const spendDrive = vi.hoisted(() => ({ current: { driveId: null, isResolving: false } as import('@/hooks/useAssistantSpendDrive').AssistantSpendDrive }));
vi.mock('@/hooks/useAssistantSpendDrive', () => ({ useAssistantSpendDrive: () => spendDrive.current }));
vi.mock('../useAssistantSessionChat', () => ({
  useAssistantSessionChat: vi.fn(() => assistantChatState.current),
  // The session's own drive when it has one, else whatever the pathname
  // resolves to — the same fallback the real hook feeds into `contextRef`.
  useAssistantContextRef: vi.fn((driveId: string | null) => ({
    routeType: 'drive',
    driveId: driveId ?? 'drive-from-pathname',
  })),
}));

const assistantModel = vi.hoisted(() => ({ pageId: null as string | null, currentModel: 'claude-sonnet-5', loadSettings: vi.fn(async () => {}) }));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', () => ({ useImagoPageId: () => assistantModel.pageId }));
vi.mock('@/stores/useAssistantSettingsStore', () => ({
  useAssistantSettingsStore: (selector: (state: unknown) => unknown) => selector(assistantModel),
}));

vi.mock('@/components/ai/shared/chat/ChatErrorBanner', () => ({
  ChatErrorBanner: ({ cause }: { cause: unknown }) =>
    cause ? <div data-testid="chat-error-banner" /> : null,
}));

import { forgetPageOutdated, notePageOutdated, PAGE_OUTDATED_MESSAGE } from '@/lib/ai/shared/page-outdated';
import SessionChat from '../SessionChat';
import { ChatColumnProvider, composerFootClass } from '@/components/ai/shared/chat/chat-column';
import AssistantSessionChat from '../AssistantSessionChat';

function agentFixture(): AgentInfo {
  return {
    id: 'agent-1',
    title: 'My Agent',
    driveId: 'drive-1',
    driveName: 'Drive One',
    aiProvider: 'anthropic',
    aiModel: 'claude-sonnet-5',
  };
}

function baseChatState(overrides: Record<string, unknown> = {}) {
  return {
    messages: [],
    remoteStreams: [],
    displayIsStreaming: false,
    isMessagesLoading: false,
    hasLoadError: false,
    messagesLoadStatus: 'loaded',
    reloadConversation: vi.fn(async () => {}),
    handleSend: vi.fn(async () => true),
    handleStop: vi.fn(async () => {}),
    handleEdit: vi.fn(async () => {}),
    handleDelete: vi.fn(async () => {}),
    handleRetry: vi.fn(async () => {}),
    lastAssistantMessageId: undefined,
    lastUserMessageId: undefined,
    handleScrollNearTop: vi.fn(),
    isLoadingOlder: false,
    hasMoreOlder: false,
    errorCause: null,
    dismissError: vi.fn(),
    askUserAnswering: { answerableToolCallIds: new Set<string>(), submitAnswers: vi.fn() },
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  assistantModel.pageId = null;
  assistantModel.currentModel = 'claude-sonnet-5';
  // Each test reads only the props its own render handed the messages content.
  sidebarContent.props = null;
  imageState.attachments = []; imageState.files = []; imageState.remove.mockClear();
  setUiState(createInitialState());
  chatState.current = baseChatState();
  assistantChatState.current = baseChatState();
  spendResolved();
});

// JOURNEYS-2 gating reads this hook; the tests drive it through `spendHook` below.
const spendHook = vi.hoisted(() => ({
  current: {
    spend: null as unknown,
    payerDriveId: null as string | null,
    isPending: false,
    error: null as unknown,
    isLoading: false,
    choose: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
  },
}));
const resolvedSpend = {
  conversationId: 'conv-1', driveId: 'drive-1', chosenWalletId: null, options: [],
  resolved: { kind: 'spend', walletId: 'w-1', reason: null, fallbackFromWalletId: null, followOn: false },
};
function spendResolved() {
  spendHook.current = { ...spendHook.current, spend: resolvedSpend, isPending: false, error: null };
}
function spendFailed() {
  spendHook.current = { ...spendHook.current, spend: null, isPending: false, error: new Error('503') };
}
vi.mock('@/hooks/useConversationSpend', () => ({
  useConversationSpend: (conversationId: string | null) => (conversationId ? spendHook.current : { ...spendHook.current, spend: null, isPending: false, error: null }),
}));
vi.mock('@/imago/retained-adapters/running-call', () => ({
  CallBarInChat: ({ className }: { className?: string }) => <div data-testid="call-bar" data-column={className} />,
}));
// Imago's own strip, recorded so a test can read what the composer told it.
const imagoStrip = vi.hoisted(() => ({ props: [] as { hasMessages?: boolean }[] }));
vi.mock('@/imago/ui/chat/spend-strip/spend-strip', () => ({
  SpendStrip: (props: { hasMessages?: boolean }) => {
    imagoStrip.props.push(props);
    return null;
  },
}));

describe('SessionChat', () => {
  it.each([
    ['openai/gpt-5.4-nano', 'unknown-text-model', true],
    ['unknown-text-model', 'openai/gpt-5.4-nano', false],
  ] as const)('uses account model %s for built-in Imago instead of its page model %s', (account, page, hasVision) => {
    const agent = { ...agentFixture(), aiModel: page };
    assistantModel.pageId = agent.id;
    assistantModel.currentModel = account;
    render(<SessionChat agent={agent} conversationId="conv-1" context="page" />);
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-vision', String(hasVision));
  });

  it('keeps an ordinary chat on the page model', () => {
    assistantModel.pageId = 'different-agent';
    assistantModel.currentModel = 'openai/gpt-5.4-nano';
    render(<SessionChat agent={{ ...agentFixture(), aiModel: 'unknown-text-model' }} conversationId="conv-1" context="page" />);
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-vision', 'false');
  });

  // Regression: the composer rendered with no command drive at all, so `/`
  // listed only built-ins + personal commands — `loadAvailableCommands` skips
  // the drive query entirely when driveId is null, and a command the picker
  // never offers can never be inserted as a chip, which is the only way one
  // executes. The scope MUST be the agent page's own drive, because that is
  // what the server resolves chips against (page-chat-turn's `page.driveId`);
  // a session's drive can legitimately differ and would offer commands that
  // then fail as not_found.
  it("scopes the command picker to the agent's drive", () => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
    expect(screen.getByTestId('chat-input')).toHaveAttribute(
      'data-command-drive-id',
      'drive-1'
    );
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-mention-drive-id', 'drive-1');
    expect(screen.getByTestId('chat-input')).toHaveAttribute('data-cross-drive', 'true');
  });

  it('keeps each pane its own draft, apart from Imago’s', () => {
    render(
      <>
        <SessionChat agent={agentFixture()} conversationId="conv-1" context="console" />
        <SessionChat agent={agentFixture()} conversationId="conv-2" context="console" />
      </>,
    );
    const [first, second] = screen.getAllByTestId('chat-input') as HTMLInputElement[];
    fireEvent.change(first, { target: { value: 'for the first agent' } });
    expect([first.value, second.value, getUiState().resources.chatDraft]).toEqual(['for the first agent', '', '']);
  });

  it('keeps a pane’s unsent draft when the chat unmounts and comes back (History, Settings, another session)', () => {
    // As right after signing in: the page knows whom it was loaded for before the browser has asked the session.
    const page = () => <ReloadForNewPerson viewerId="ada"><SessionChat agent={agentFixture()} conversationId="conv-keep" context="console" /></ReloadForNewPerson>;
    const first = render(page());
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'half a thought' } });
    first.unmount();
    render(page());
    expect((screen.getByTestId('chat-input') as HTMLInputElement).value).toBe('half a thought');
  });

  it("renders the full messages area (ChatMessagesArea) in 'page' context", () => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
    expect(screen.getByTestId('chat-messages-area')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-messages-content')).not.toBeInTheDocument();
  });

  it("renders the compact messages area (SidebarMessagesContent) in 'console' context", () => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="console" />);
    expect(screen.getByTestId('sidebar-messages-content')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-messages-area')).not.toBeInTheDocument();
  });

  it('shows a loading spinner when messages are loading and nothing is cached yet', () => {
    chatState.current = baseChatState({ isMessagesLoading: true });
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
    expect(screen.getByTestId('session-chat-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-messages-area')).not.toBeInTheDocument();
  });

  it("counts an existing conversation as having messages until it has loaded empty, so a choice never flashes or sticks", () => {
    imagoStrip.props = [];
    const strip = (state: Parameters<typeof baseChatState>[0]) => {
      chatState.current = baseChatState(state);
      render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />);
      return imagoStrip.props.at(-1)?.hasMessages;
    };
    expect([
      strip({ messagesLoadStatus: 'idle' }),
      strip({ messagesLoadStatus: 'loading', isMessagesLoading: true }),
      strip({ messagesLoadStatus: 'error', hasLoadError: true }),
      strip({ messagesLoadStatus: 'loaded' }),
      strip({ messagesLoadStatus: 'loaded', messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }] }),
    ]).toEqual([true, true, true, false, true]);
  });

  // Imago's full-screen chat: the scroller spans the pane (scrollbar at its edge), and only what
  // reads in it is centred, the composer included.
  it('centres the composer in a roomy chat’s column, outside the full-width scroller', () => {
    const column = 'mx-auto w-full max-w-imago-ground';
    render(
      <ChatColumnProvider value={column}>
        <SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />
      </ChatColumnProvider>,
    );
    expect(screen.getByTestId('chat-input').closest('.space-y-1\\.5')?.className).toContain(column);
    expect(screen.getByRole('log').closest('.max-w-imago-ground')).toBeNull();
  });

  // Imago's composer floats over the thread, as classic's main chat does: no strip or rule above
  // it, the thread scrolls under it, and the thread's end clears it.
  it('floats Imago’s composer over the thread instead of docking it in a ruled strip', () => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />);
    const composer = screen.getByTestId('session-chat-composer');
    expect({
      inComposer: composer.contains(screen.getByTestId('chat-input')),
      overlays: composer.className.includes('absolute'),
      overThread: composer.parentElement?.contains(screen.getByRole('log')),
      ruled: screen.getByTestId('chat-input').closest('.border-t') !== null,
      cleared: sidebarContent.props?.contentClassName === 'pb-[calc(var(--composer-clear)+0.75rem)]',
    }).toEqual({ inComposer: true, overlays: true, overThread: true, ruled: false, cleared: true });
  });

  // Imago's phone frame drops its own home-indicator inset around a composer that carries this mark
  // (phone-safe-bottom), so only a composer that pads itself by the inset may carry it.
  it('has only the floating composer clear the home indicator', () => {
    const marked = () => [...document.querySelectorAll('[data-clears-home-indicator]')].map((node) => node.className.includes(composerFootClass));
    const { unmount } = render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />);
    const floating = marked();
    unmount();
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="console" />);
    expect([floating, marked()]).toEqual([[true], []]);
  });

  it('keeps a console chat’s composer docked under the thread', () => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="console" />);
    expect(screen.queryByTestId('session-chat-composer')).toBeNull();
    expect(screen.getByTestId('chat-input').closest('.border-t')).not.toBeNull();
    expect(sidebarContent.props?.contentClassName).toBeUndefined();
  });

  it.each([
    ['Imago’s column', { imagoComposer: { placeholder: 'Ask anything…' } }],
    ['a console pane', { context: 'console' as const }],
  ])('hands a read-only viewer no message actions in %s, Undo included', (_surface, props) => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" isReadOnly {...props} />);
    expect(screen.getByTestId('sidebar-messages-content')).toBeInTheDocument();
    expect(sidebarContent.props).not.toBeNull();
    const { handleEdit, handleDelete, handleRetry, handleUndoFromHere } = sidebarContent.props ?? {};
    expect([handleEdit, handleDelete, handleRetry, handleUndoFromHere]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('hands an editor every message action', () => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="console" />);
    expect(screen.getByTestId('sidebar-messages-content')).toBeInTheDocument();
    expect(sidebarContent.props).not.toBeNull();
    const { handleEdit, handleDelete, handleRetry, handleUndoFromHere } = sidebarContent.props ?? {};
    expect([handleEdit, handleDelete, handleRetry, handleUndoFromHere].every((handler) => typeof handler === 'function')).toBe(true);
  });

  it('keeps a roomy chat’s in-thread bars in its column: the failed-to-load bar and the loading spinner', () => {
    const column = 'mx-auto w-full max-w-imago-ground';
    chatState.current = baseChatState({ hasLoadError: true });
    const failed = render(
      <ChatColumnProvider value={column}>
        <SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />
      </ChatColumnProvider>,
    );
    expect(screen.getByTestId('session-chat-load-error').className).toContain(column);
    failed.unmount();

    chatState.current = baseChatState({ isMessagesLoading: true });
    render(
      <ChatColumnProvider value={column}>
        <SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />
      </ChatColumnProvider>,
    );
    expect(screen.getByTestId('session-chat-loading').className).toContain(column);
  });

  it('wraps the voice-call bar in a roomy chat’s column, and leaves it bare when docked', () => {
    const column = 'mx-auto w-full max-w-imago-ground';
    const roomy = render(
      <ChatColumnProvider value={column}>
        <SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />
      </ChatColumnProvider>,
    );
    expect(screen.getByTestId('call-bar').dataset.column).toBe(column);
    roomy.unmount();

    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />);
    expect(screen.getByTestId('call-bar').dataset.column).toBeFalsy();
  });

  it('leaves a docked chat’s composer full width', () => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" imagoComposer={{ placeholder: 'Ask anything…' }} />);
    expect(screen.getByTestId('chat-input').closest('.space-y-1\\.5')?.className).not.toContain('max-w-imago-ground');
  });

  it('shows the load-error banner with a retry action that calls reloadConversation', () => {
    const reloadConversation = vi.fn(async () => {});
    chatState.current = baseChatState({ hasLoadError: true, reloadConversation });
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
    fireEvent.click(screen.getByText('Retry'));
    expect(reloadConversation).toHaveBeenCalled();
  });

  it('clears the composer immediately on send, and dispatches through handleSend', async () => {
    const handleSend = vi.fn(async () => true);
    chatState.current = baseChatState({ handleSend });
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);

    const input = screen.getByTestId('chat-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('chat-send'));

    expect(input.value).toBe('');
    await waitFor(() => expect(handleSend).toHaveBeenCalledWith('hello', undefined, expect.any(Function)));
  });

  it('JOURNEYS-2 an unresolved spend preview pauses the send — no dispatch, no charge — until the source resolves, with the strip’s retry offered on failure', async () => {
    const handleSend = vi.fn(async () => true);
    chatState.current = baseChatState({ handleSend });
    spendFailed();
    const view = render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);

    const input = screen.getByTestId('chat-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('chat-send'));

    expect(handleSend).not.toHaveBeenCalled();
    expect(input.value).toBe('hello');
    expect(screen.getByTestId('composer-spend-strip-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('composer-spend-retry'));
    expect(spendHook.current.refresh).toHaveBeenCalled();

    spendResolved();
    view.rerender(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(handleSend).toHaveBeenCalledWith('hello', undefined, expect.any(Function)));
  });

  it('JOURNEYS-2 a still-resolving preview shows the pending strip and pauses the send too', async () => {
    const handleSend = vi.fn(async () => true);
    chatState.current = baseChatState({ handleSend });
    spendHook.current = { ...spendHook.current, spend: null, isPending: true, error: null };
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);

    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('chat-send'));

    expect(handleSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('composer-spend-strip-pending')).toBeTruthy();
  });

  it('keeps Send pressable while a source already shown is checked again, and closes it when the check fails', () => {
    const chat = () => <SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />;
    const gate = () => screen.getByTestId('chat-gate').dataset.gate;
    spendHook.current = { ...spendHook.current, spend: null, isPending: true, error: null };
    const view = render(chat());
    expect(gate()).toBe('closed');
    spendResolved();
    view.rerender(chat());
    expect(gate()).toBe('open');
    spendHook.current = { ...spendHook.current, spend: null, isPending: true };
    view.rerender(chat());
    expect(gate()).toBe('waits');
    spendFailed();
    view.rerender(chat());
    expect(gate()).toBe('closed');
  });

  it('restores the draft when handleSend refuses (returns false) and the composer is still empty', async () => {
    const handleSend = vi.fn(async () => false);
    chatState.current = baseChatState({ handleSend });
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);

    const input = screen.getByTestId('chat-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('chat-send'));

    await waitFor(() => expect(input.value).toBe('hello'));
  });

  // CHAT-4: the send resolves at dispatch; a 413 arrives afterwards and is handed back through
  // the third argument, which must put the draft back so the user can trim it.
  it('restores the draft when the server later refuses the message as too large', async () => {
    let onRefused: (() => void) | undefined;
    const handleSend = vi.fn(async (_text: string, _files?: unknown, tooLarge?: () => void) => {
      onRefused = tooLarge;
      return true;
    });
    chatState.current = baseChatState({ handleSend });
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);

    const input = screen.getByTestId('chat-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'a huge message' } });
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(handleSend).toHaveBeenCalled());
    expect(input.value).toBe('');

    act(() => { onRefused?.(); });

    await waitFor(() => expect(input.value).toBe('a huge message'));
  });

  it('disables the composer and shows "View only" in read-only mode', () => {
    render(
      <SessionChat agent={agentFixture()} conversationId="conv-1" context="page" isReadOnly />,
    );
    const input = screen.getByTestId('chat-input') as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.placeholder).toBe('View only');
  });

  it('provides ask_user answering context to the message renderer when not read-only', () => {
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
    expect(screen.getByTestId('chat-messages-area')).toHaveAttribute('data-ask-user-ctx', 'present');
  });

  // The bug this covers (Codex P2, PR #2303): the provider ignored `isReadOnly`, so a
  // viewer without edit permission could still submit ask_user answers — enabling
  // options/Submit that would 403 (or actually resume a global-assistant pane) despite
  // the surface showing "View only".
  it('withholds ask_user answering context from the message renderer in read-only mode', () => {
    render(
      <SessionChat agent={agentFixture()} conversationId="conv-1" context="page" isReadOnly />,
    );
    expect(screen.getByTestId('chat-messages-area')).toHaveAttribute('data-ask-user-ctx', 'absent');
  });

  it('shows the error banner when an error cause is present', () => {
    chatState.current = baseChatState({ errorCause: { message: 'boom' } });
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
    expect(screen.getByTestId('chat-error-banner')).toBeInTheDocument();
  });
});

describe('AssistantSessionChat — command picker scope', () => {
  // The global assistant's execution scope is not its `driveId` prop but the
  // contextRef it ships, which `global-chat-turn` resolves into the drive it
  // scopes commands to. Routing the picker through the SAME ref is what keeps
  // the two from disagreeing.
  it("uses the session's own drive when it has one", () => {
    render(
      <AssistantSessionChat
        presentationGrid={{ workspaceId: "sess-1", nodeId: "source-pane" }}
        conversationId="conv-1"
        driveId="drive-2"
        context="page"
      />
    );
    expect(screen.getByTestId('chat-input')).toHaveAttribute(
      'data-command-drive-id',
      'drive-2'
    );
  });

  it('falls back to the pathname-derived drive for a driveless session, rather than dropping drive commands the server would have run', () => {
    render(
      <AssistantSessionChat
        presentationGrid={{ workspaceId: "sess-1", nodeId: "source-pane" }}
        conversationId="conv-1"
        driveId={null}
        context="page"
      />
    );
    expect(screen.getByTestId('chat-input')).toHaveAttribute(
      'data-command-drive-id',
      'drive-from-pathname'
    );
  });
});

 it('dispatches image-only messages as file parts and clears only accepted attachments', async () => {
  const file: FileUIPart = { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AA==' };
  imageState.files = [file];
  imageState.attachments = [{ id: 'image-1', filename: 'image.png', previewUrl: 'blob:image-preview', dataUrl: file.url, processing: false, mediaType: 'image/png' }];
  const handleSend = vi.fn(async () => false);
  chatState.current = baseChatState({ handleSend });
  render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
  fireEvent.click(screen.getByTestId('chat-send'));
  await waitFor(() => expect(handleSend).toHaveBeenCalledWith('', [file], expect.any(Function)));
  expect(imageState.remove).not.toHaveBeenCalled();
  handleSend.mockResolvedValue(true);
  fireEvent.click(screen.getByTestId('chat-send'));
  await waitFor(() => expect(imageState.remove).toHaveBeenCalledTimes(1));
  expect(imageState.remove).toHaveBeenCalledWith('image-1');
});

 it('dispatches a newly created draft once and reports acceptance across rerenders', async () => {
  const handleSend = vi.fn(async (_text: string, _files?: unknown, _refused?: () => void) => true);
  const accepted = vi.fn();
  const refused = vi.fn();
  chatState.current = baseChatState({ handleSend });
  const props = { agent: agentFixture(), conversationId: 'new-thread', context: 'page' as const,
    initialSend: { id: 'first-send', text: 'The first turn' }, onInitialSend: accepted, onInitialRefused: refused };
  const view = render(<SessionChat {...props} />);
  await waitFor(() => expect(accepted).toHaveBeenCalledWith(true));
  view.rerender(<SessionChat {...props} />);
  expect(handleSend).toHaveBeenCalledTimes(1);
  expect(handleSend).toHaveBeenCalledWith('The first turn', undefined, expect.any(Function));
  // Refused after it went out: the words go back to whoever holds the composer.
  handleSend.mock.calls[0]?.[2]?.();
  expect(refused).toHaveBeenCalledWith('The first turn');
});

 it('does not dispatch a prepared draft through a read-only surface', () => {
  const handleSend = vi.fn(async () => true);
  chatState.current = baseChatState({ handleSend });
  render(<SessionChat agent={agentFixture()} conversationId="new-thread" context="page" isReadOnly initialSend={{ id: 'first-send', text: 'Blocked turn' }} />);
  expect(handleSend).not.toHaveBeenCalled();
});

it('registers the agent conversation and its own drive for source, refusal and fallback controls', () => {
  const { container } = render(<SessionChat agent={agentFixture()} conversationId="conv-wallet" context="page" />);
  expect(container.querySelector('[data-spend-surface]')?.getAttribute('data-spend-surface')).toBe('conv-wallet');
});

it('lets a page chat, whose payer is known, send although this page is outdated', () => {
  const handleSend = vi.fn(async () => true);
  chatState.current = baseChatState({ handleSend });
  notePageOutdated(410);
  render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
  fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'hello' } });
  fireEvent.click(screen.getByTestId('chat-send'));
  expect(handleSend).toHaveBeenCalledOnce();
  expect(screen.queryByText(PAGE_OUTDATED_MESSAGE)).toBeNull();
  act(forgetPageOutdated);
});

describe('AssistantSessionChat, on who pays', () => {
  const send = (isResolving: boolean, retry?: () => void, isOutdated?: true) => {
    spendDrive.current = { driveId: null, isResolving, retry, isOutdated };
    const handleSend = vi.fn(async () => true);
    assistantChatState.current = baseChatState({ handleSend });
    const { container } = render(<AssistantSessionChat presentationGrid={{ workspaceId: 'sess-1', nodeId: 'source-pane' }} conversationId="conv-1" driveId={null} context="page" />);
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('chat-send'));
    return { handleSend, surface: container.querySelector('[data-spend-surface="conv-1"]') };
  };
  afterEach(() => { spendDrive.current = { driveId: null, isResolving: false }; });

  it('should name no source and hold the message while the drive it would count is not known', () => {
    const { handleSend, surface } = send(true);
    expect(surface).toBeNull();
    expect(handleSend).not.toHaveBeenCalled();
  });

  it('should hold the message, keep its text and ask for a reload once this page is outdated', () => {
    const { handleSend } = send(true, undefined, true);
    expect(handleSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('chat-gate').dataset.gate).toBe('closed');
    expect((screen.getByTestId('chat-input') as HTMLInputElement).value).toBe('hello');
    expect(screen.getByTestId('composer-spend-strip-pending').textContent).toBe(PAGE_OUTDATED_MESSAGE);
  });

  it('should say so and offer another try when the drive could not be read', () => {
    const retry = vi.fn();
    const { handleSend } = send(true, retry);
    expect(screen.getByTestId('composer-spend-strip-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('composer-spend-retry'));
    expect(retry).toHaveBeenCalledOnce();
    expect(handleSend).not.toHaveBeenCalled();
  });

  it('should hold the message and offer another try when the chat spends in a drive the place does not name', async () => {
    spendHook.current = { ...spendHook.current, payerDriveId: 'home' };
    spendFailed();
    const { handleSend } = send(false);
    expect(handleSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('chat-gate').dataset.gate).toBe('closed');
    fireEvent.click(screen.getByTestId('composer-spend-retry'));
    expect(spendHook.current.refresh).toHaveBeenCalled();
    spendHook.current = { ...spendHook.current, payerDriveId: null };
  });

  it('should ask a side question from the place a typed message is sent from', () => {
    send(false);
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: '/btw why?' } });
    fireEvent.click(screen.getByTestId('chat-side-question'));
    expect(askSideQuestion).toHaveBeenLastCalledWith('why?', { routeType: 'drive', driveId: 'drive-from-pathname' }, expect.any(Function));

    // Refused: it comes back to the field, unless something else was typed there since.
    const field = screen.getByTestId('chat-input') as HTMLInputElement;
    const giveBack = askSideQuestion.mock.lastCall?.[2] as () => void;
    expect(field.value).toBe('');
    act(() => giveBack());
    expect(field.value).toBe('/btw why?');
    fireEvent.change(field, { target: { value: 'something else' } });
    act(() => giveBack());
    expect(field.value).toBe('something else');
  });

  it('should name the source and send once it is, with no drive as well', async () => {
    const { handleSend, surface } = send(false);
    expect(surface).not.toBeNull();
    await waitFor(() => expect(handleSend).toHaveBeenCalled());
  });
});

describe('continuing a turn cut short (#3317)', () => {
  const thread = [
    { id: 'ask-1', role: 'user', parts: [{ type: 'text', text: 'go' }] },
    { id: 'reply-1', role: 'assistant', parts: [{ type: 'data-turn-error', data: { code: 'step-budget' } }] },
  ];
  const show = (overrides: Record<string, unknown> = {}, isReadOnly = false) => {
    const handleSend = vi.fn(async () => true);
    chatState.current = baseChatState({ messages: thread, handleSend, ...overrides });
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" isReadOnly={isReadOnly} />);
    return { handleSend, button: screen.queryByRole('button', { name: 'Continue' }) };
  };

  it('should send "Continue" as the next message and leave the draft alone', () => {
    const { handleSend, button } = show();
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'half a thought' } });
    fireEvent.click(button!);
    expect(handleSend).toHaveBeenCalledOnce();
    expect(handleSend).toHaveBeenCalledWith('Continue');
    expect((screen.getByTestId('chat-input') as HTMLInputElement).value).toBe('half a thought');
  });

  it.each([
    ['a reply is streaming', { displayIsStreaming: true }, false],
    ['another reply is on its way in', { remoteStreams: [{ messageId: 'r', isOwn: false }] }, false],
    ['the person already sent something', { messages: [...thread, { id: 'ask-2', role: 'user', parts: [] }] }, false],
    ['the viewer can only read', {}, true],
  ])('should not offer it when %s', (_when, overrides, isReadOnly) => {
    expect(show(overrides, isReadOnly).button).toBeNull();
  });

  it('should not offer it while who pays is not known', () => {
    spendFailed();
    expect(show().button).toBeNull();
  });
});
