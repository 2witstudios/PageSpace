import type { UiSlice, UiState } from '../store/state';
import type { ChatAgent } from './chat-model/chat';

/** The conversation an agent turn is streaming into. */
export type StreamingTurn = { readonly conversationId: string };

/** Where the viewer's own turn is: sent and waiting (thinking), or replying (speaking). Imago's orb moves with it. */
export type StreamingPhase = 'thinking' | 'speaking';

const withStreaming = (state: UiState, streaming: StreamingTurn | null): UiState => ({
  ...state,
  resources: { ...state.resources, streaming },
});

/** Whether a turn is streaming into this conversation: its messages must not be revalidated meanwhile. */
export const isStreaming = (state: UiState, conversationId: string | null): boolean =>
  conversationId !== null && state.resources.streaming?.conversationId === conversationId;

const withResources = (state: UiState, resources: Partial<UiState['resources']>): UiState => ({
  ...state,
  resources: { ...state.resources, ...resources },
});

const sameAgent = (a: ChatAgent | null, b: ChatAgent | null): boolean => a?.id === b?.id;

type ChatResources = Pick<UiState['resources'], 'chatConversationId' | 'chatNew'>;

/**
 * The conversation the chat pane shows: none in a new chat, else the one
 * chosen, else the agent's latest (`latest`, null while it has none).
 */
export const shownConversationId = ({ chatConversationId, chatNew }: ChatResources, latest: string | null): string | null =>
  chatNew ? null : (chatConversationId ?? latest);

/**
 * The Chat section's shell state: which conversation a turn is streaming
 * into, the composer's draft, the agent the pane talks to and the
 * conversation it shows (or a new chat, which has no conversation until its
 * first send). The
 * messages themselves live in SWR and the turn hook, not here. Each
 * transaction returns the same snapshot when nothing changes.
 */
export const chatPlugin = {
  resources: (): {
    /** The conversation an agent turn is streaming into; SWR leaves it alone meanwhile. */
    readonly streaming: StreamingTurn | null;
    /** The viewer's own turn: thinking until the reply starts, then speaking; null when none is under way. */
    readonly streamingPhase: StreamingPhase | null;
    /** What the viewer has typed in the chat composer; kept across navigation. */
    readonly chatDraft: string;
    /** The conversation the chat pane shows; null until one is chosen (the agent's latest). */
    readonly chatConversationId: string | null;
    /** The agent chosen in the chat header; null is Imago, the default. */
    readonly chatAgent: ChatAgent | null;
    /** The name of the agent the viewer lost access to, for the notice; null when none was. */
    readonly chatAgentLost: string | null;
    /** New chat is open: an empty thread, its conversation created by the first send. */
    readonly chatNew: boolean;
    /** What Imago's column body shows: the thread, or its History view (C-Chat-History). */
    readonly chatView: 'thread' | 'history';
  } => ({ streaming: null, streamingPhase: null, chatDraft: '', chatConversationId: null, chatAgent: null, chatAgentLost: null, chatNew: false, chatView: 'thread' }),
  transactions: {
    startStreaming: (state: UiState, conversationId: string): UiState =>
      isStreaming(state, conversationId) ? state : withStreaming(state, { conversationId }),
    endStreaming: (state: UiState, conversationId: string): UiState =>
      isStreaming(state, conversationId) ? withStreaming(state, null) : state,
    setStreamingPhase: (state: UiState, streamingPhase: StreamingPhase | null): UiState =>
      state.resources.streamingPhase === streamingPhase ? state : withResources(state, { streamingPhase }),
    setChatDraft: (state: UiState, chatDraft: string): UiState =>
      state.resources.chatDraft === chatDraft ? state : withResources(state, { chatDraft }),
    openConversation: (state: UiState, chatConversationId: string): UiState =>
      state.resources.chatConversationId === chatConversationId && !state.resources.chatNew && state.resources.chatView === 'thread'
        ? state
        : withResources(state, { chatConversationId, chatNew: false, chatView: 'thread' }),
    /** Someone else signed in: their chat starts empty, with Imago. */
    resetChat: (state: UiState): UiState => withResources(state, chatPlugin.resources()),
    /** Opens an empty thread; the draft stays, and nothing is created until it is sent. */
    startNewChat: (state: UiState): UiState =>
      state.resources.chatNew && state.resources.chatView === 'thread'
        ? state
        : withResources(state, { chatConversationId: null, chatNew: true, chatView: 'thread' }),
    /** History in Imago's head swaps the column body to its History view, and back. */
    toggleChatHistory: (state: UiState): UiState =>
      withResources(state, { chatView: state.resources.chatView === 'history' ? 'thread' : 'history' }),
    /** The thread, whatever it shows: a conversation chosen outside the pane is opened in it. */
    showChatThread: (state: UiState): UiState =>
      state.resources.chatView === 'thread' ? state : withResources(state, { chatView: 'thread' }),
    /** Talks to another agent (null: Imago) in its latest conversation, leaving a new chat; the draft stays. */
    selectAgent: (state: UiState, chatAgent: ChatAgent | null): UiState =>
      sameAgent(state.resources.chatAgent, chatAgent) && state.resources.chatAgentLost === null
        ? state
        : withResources(state, { chatAgent, chatConversationId: null, chatAgentLost: null, chatNew: false }),
    /** The server refused the chosen agent: Imago answers instead, and the pane says why. */
    loseAgent: (state: UiState, agentId: string): UiState => {
      const lost = state.resources.chatAgent;
      return lost?.id !== agentId
        ? state
        : withResources(state, { chatAgent: null, chatConversationId: null, chatAgentLost: lost.title, chatNew: false });
    },
  },
} satisfies UiSlice;
