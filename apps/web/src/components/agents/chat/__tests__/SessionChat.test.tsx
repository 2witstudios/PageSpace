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
import type { AgentInfo } from '@/types/agent';
import { useAskUserAnswerContext } from '@/components/ai/shared/chat/ask-user/AskUserAnswerContext';

const chatState = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}));

// JOURNEYS-2 gating reads this hook; the tests drive it through `spendHook` below.
const spendHook = vi.hoisted(() => ({
  current: {
    spend: null as unknown,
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
vi.mock('../useAgentSessionChat', () => ({
  useAgentSessionChat: vi.fn(() => chatState.current),
}));

vi.mock('@/components/ai/shared/chat/ChatMessagesArea', () => ({
  ChatMessagesArea: () => {
    const ctx = useAskUserAnswerContext();
    return <div data-testid="chat-messages-area" data-ask-user-ctx={ctx ? 'present' : 'absent'} />;
  },
}));

vi.mock('@/components/layout/right-sidebar/ai-assistant/SidebarChatTab', () => ({
  SidebarMessagesContent: () => <div data-testid="sidebar-messages-content" />,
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
  }: {
    value: string;
    onChange: (v: string) => void;
    onSend: () => void;
    onSideQuestion?: () => void;
    disabled?: boolean;
    placeholder?: string;
    commandDriveId?: string;
  }) => (
    <div>
      <input
        data-testid="chat-input"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        data-command-drive-id={commandDriveId ?? 'none'}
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

vi.mock('@/stores/useAssistantSettingsStore', () => ({
  useAssistantSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ currentModel: 'claude-sonnet-5' }),
}));

vi.mock('@/components/ai/shared/chat/ChatErrorBanner', () => ({
  ChatErrorBanner: ({ cause }: { cause: unknown }) =>
    cause ? <div data-testid="chat-error-banner" /> : null,
}));

import SessionChat from '../SessionChat';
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
  chatState.current = baseChatState();
  assistantChatState.current = baseChatState();
  spendResolved();
});

describe('SessionChat', () => {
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
    await waitFor(() => expect(handleSend).toHaveBeenCalledWith('hello'));
  });

  it('JOURNEYS-2 an unresolved spend preview pauses the send — no dispatch, no charge — until the source resolves, with the strip’s retry offered on failure', async () => {
    const handleSend = vi.fn(async () => true);
    chatState.current = baseChatState({ handleSend });
    spendFailed();
    const view = render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);

    const input = screen.getByTestId('chat-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('chat-send'));

    // Paused: nothing dispatched, the draft kept, and the failed preview is visible with its retry.
    expect(handleSend).not.toHaveBeenCalled();
    expect(input.value).toBe('hello');
    expect(screen.getByTestId('composer-spend-strip-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('composer-spend-retry'));
    expect(spendHook.current.refresh).toHaveBeenCalled();

    // The preview resolves (retry succeeded): the same draft sends.
    spendResolved();
    view.rerender(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(handleSend).toHaveBeenCalledWith('hello'));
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

  it('restores the draft when handleSend refuses (returns false) and the composer is still empty', async () => {
    const handleSend = vi.fn(async () => false);
    chatState.current = baseChatState({ handleSend });
    render(<SessionChat agent={agentFixture()} conversationId="conv-1" context="page" />);

    const input = screen.getByTestId('chat-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('chat-send'));

    await waitFor(() => expect(input.value).toBe('hello'));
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

describe('AssistantSessionChat, on who pays', () => {
  const send = (isResolving: boolean, retry?: () => void) => {
    spendDrive.current = { driveId: null, isResolving, retry };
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

  it('should say so and offer another try when the drive could not be read', () => {
    const retry = vi.fn();
    const { handleSend } = send(true, retry);
    expect(screen.getByTestId('composer-spend-strip-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('composer-spend-retry'));
    expect(retry).toHaveBeenCalledOnce();
    expect(handleSend).not.toHaveBeenCalled();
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
