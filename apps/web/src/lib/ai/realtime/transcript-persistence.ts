/**
 * What was said, written into the conversation as ordinary messages.
 *
 * THIS IS THE THESIS MADE LITERAL. Voice is a second transport onto a
 * conversation PageSpace already has: you speak into a thread that existed
 * before the call and still exists after you hang up. Audio is ephemeral; the
 * transcript is the artifact of record. So a spoken turn does not become a
 * "voice message" in a "voice history" — it becomes a `messages` row, in the
 * same table, in the same conversation, that the same readers read.
 *
 * WHY THERE IS NO NEW CLIENT WIRING. Going through `messageRepository` means
 * going through the write that bumps `conversations.rev` IN-TRANSACTION and
 * then emits the `conversation:*` events. The sidebar, GlobalAssistantView and
 * page-agent chat already subscribe to those, so a spoken sentence appears in
 * an open thread live, for free — and it does so because this code is NOT a
 * second writer, not because anything was taught about voice. A direct INSERT
 * here would have been shorter and would have silently cost all of that.
 *
 * PERMISSIONS come from `canAccessConversation` — the same predicate the
 * realtime `join_conversation` handler and the stream-subscription routes use.
 * It resolves to owner-only for a global conversation (a shared global thread
 * has no page to share through) and owner-or-(shared AND page access) for a
 * page one, which is the write rule the page-agent messages route already
 * applies. One predicate, not a voice-shaped variant of it.
 *
 * Every dependency arrives as an argument, so the whole decision tree below is
 * exercisable without a database.
 */

import { conversationPageId } from '@pagespace/lib/billing/conversation-session';
import type { UIMessage } from 'ai';
import type { ToolCall, ToolResult } from '../core/message-utils';
import { MESSAGE_SOURCE_VOICE, MESSAGE_SOURCE_VOICE_UNHEARD } from '@pagespace/db/schema/conversations';

/** The conversation facts this module needs. A `conversations` row satisfies it. */
export type TranscriptConversation = {
  readonly id: string;
  readonly userId: string;
  readonly isShared: boolean;
  readonly type: string;
  readonly contextId: string | null;
  /** The agent page of a conversation created through the API (`type: 'client'`). */
  readonly agentPageId: string | null;
  readonly isActive: boolean;
};

export type TranscriptRequest = {
  readonly callId: string;
  readonly userId: string;
  /** The calling credential's ceremony evidence as the bridge carried it; re-parsed, never trusted as shaped (SEC-2/3). */
  readonly authentication?: unknown;
  readonly conversationId: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  /** The call ended in the middle of it. */
  readonly cutOff?: boolean;
  /** There are no words: the row marks where some could not be written down. */
  readonly unheard?: boolean;
};

/**
 * The structured half of a row, when there is one.
 *
 * A spoken turn is only text, so it passes none of this. A tool row passes all
 * of it: `uiMessage` is what `buildEventMessage` puts on the socket event
 * verbatim, and `toolCalls`/`toolResults` are the columns a reload rebuilds the
 * parts from. Without both, a tool call would render live and then vanish on
 * refresh — or the reverse.
 */
export type StructuredPayload = {
  /** Reused across both phases so the second write UPDATES the row, not adds one. */
  readonly messageId: string;
  readonly uiMessage: UIMessage;
  readonly toolCalls?: ToolCall[];
  readonly toolResults?: ToolResult[];
};

export type TranscriptWriteResult = {
  readonly saved: boolean;
  readonly messageId: string | null;
  readonly rev: number;
  /** Why nothing was written. Absent on success. */
  readonly skipped?:
    | 'no_access'
    | 'history_deleted'
    | 'unsupported_conversation_type'
    | 'blank'
    | 'create_failed'
    | 'already_noted';
};

type SaveArgs = {
  readonly messageId: string;
  readonly conversationId: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly source: string;
  /** As a typed reply that was stopped is saved; absent, the turn is complete. */
  readonly status?: 'interrupted';
  /**
   * The repository has accepted these all along; only this module never sent
   * them, which is why a voice turn could never be anything but one text part.
   */
  readonly uiMessage?: UIMessage;
  readonly toolCalls?: ToolCall[];
  readonly toolResults?: ToolResult[];
};

export type TranscriptPersistenceDeps = {
  readonly loadConversation: (
    conversationId: string,
  ) => Promise<TranscriptConversation | undefined>;
  /** Lazy first-message creation, exactly as the typed path does it. */
  readonly createConversation: (
    userId: string,
    conversationId: string,
  ) => Promise<{ readonly conversation: TranscriptConversation; /** False: another request made it first. */ readonly made: boolean } | undefined>;
  readonly canAccess: (
    userId: string,
    conversation: TranscriptConversation,
    authentication?: unknown,
  ) => Promise<boolean>;
  readonly saveGlobalMessage: (
    args: SaveArgs & { readonly userId: string },
  ) => Promise<{ saved: boolean; rev: number }>;
  readonly savePageMessage: (
    args: SaveArgs & {
      readonly pageId: string;
      readonly userId: string | null;
      readonly sourceAgentId: string | null;
    },
  ) => Promise<{ saved: boolean; rev: number }>;
  /** Whether the chat already says that a call could not be written down. */
  readonly hasUnheardNote: (conversationId: string) => Promise<boolean>;
  readonly newMessageId: () => string;
  readonly logger: {
    readonly warn: (message: string, meta?: Record<string, unknown>) => void;
  };
};

/** Only a reply is marked, as in typing: a person's own words are not. */
const cutOffStatus = ({ cutOff, role }: TranscriptRequest): { status?: 'interrupted' } =>
  cutOff && role === 'assistant' ? { status: 'interrupted' } : {};

const sourceOf = ({ unheard }: TranscriptRequest): string => (unheard ? MESSAGE_SOURCE_VOICE_UNHEARD : MESSAGE_SOURCE_VOICE);

const NOTHING: TranscriptWriteResult = { saved: false, messageId: null, rev: 0 };

/**
 * Persist one spoken turn.
 *
 * The conversation may not exist yet: a call started from a fresh thread binds
 * to a client-minted cuid whose row is created by its first message, exactly
 * as typing into that thread would: on the page a new assistant chat belongs
 * on, or on none.
 *
 * A conversation that DOES exist decides its own shape:
 *   - `global` — the row carries the owner's `userId` on both sides, matching
 *     every other global write (the global assistant is not an agent page, so
 *     there is no agent id to attribute an assistant row to);
 *   - `page` — the assistant row is agent-authored: `userId: null` with
 *     `sourceAgentId` naming the agent page, which is the attribution rule the
 *     `messages` table documents;
 *   - `client` (created through the API) — the same, on its agent's page, as a
 *     message typed there is saved;
 *   - anything else (`drive`, or a `client` thread that has no agent yet) is
 *     refused rather than guessed at. That agent is claimed write-once by the
 *     thread's first completion; writing a spoken turn before it would be this
 *     module inventing a binding nobody asked for.
 */
export const persistVoiceTranscript = async (
  deps: TranscriptPersistenceDeps,
  request: TranscriptRequest,
  structured?: StructuredPayload,
): Promise<TranscriptWriteResult> => {
  const content = request.text.trim();
  if (content.length === 0 && structured === undefined && request.unheard !== true) {
    // A blank transcript is a real event — the model heard breath, or the
    // transcriber returned nothing — and an empty message row is worse than
    // no row: it renders as a turn that said nothing.
    //
    // A STRUCTURED row is exempt, because that reasoning does not reach it: a
    // tool row renders from its parts and has no text by design (nothing was
    // said). Refusing it here would drop the record of a tool call that ran.
    return { ...NOTHING, skipped: 'blank' };
  }

  let existing = await deps.loadConversation(request.conversationId);
  let made = false;

  if (!existing) {
    const created = await deps.createConversation(request.userId, request.conversationId);
    if (!created) {
      deps.logger.warn('Voice transcript could not resolve or create its conversation', {
        callId: request.callId,
        userId: request.userId,
        conversationId: request.conversationId,
      });
      return { ...NOTHING, skipped: 'create_failed' };
    }
    ({ conversation: existing, made } = created);
  }

  if (!existing.isActive) {
    // History-deleted mid-call. Writing under it would put the turn somewhere
    // no listing can reach — the same reason the typed path's beforeSave hook
    // re-checks this inside its transaction.
    deps.logger.warn('Voice transcript dropped: conversation was deleted from history', {
      callId: request.callId,
      conversationId: request.conversationId,
    });
    return { ...NOTHING, skipped: 'history_deleted' };
  }

  // Making the row has already checked whose it is. One found instead is checked like any other.
  if (!made && !(await deps.canAccess(request.userId, existing, request.authentication))) {
    deps.logger.warn('Voice transcript refused: caller cannot access the conversation', {
      callId: request.callId,
      userId: request.userId,
      conversationId: request.conversationId,
    });
    return { ...NOTHING, skipped: 'no_access' };
  }

  if (existing.type === 'global') {
    return writeGlobal(deps, request, existing, content, structured);
  }

  const pageId = conversationPageId(existing);
  if (pageId) {
    const messageId = structured?.messageId ?? deps.newMessageId();
    const result = await deps.savePageMessage({
      messageId,
      conversationId: request.conversationId,
      role: request.role,
      content,
      source: sourceOf(request),
      ...cutOffStatus(request),
      ...structuredColumns(structured),
      pageId,
      // The attribution rule: a human author, or NULL for an agent-authored row.
      userId: request.role === 'user' ? request.userId : null,
      sourceAgentId: request.role === 'assistant' ? pageId : null,
    });
    return { saved: result.saved, messageId: result.saved ? messageId : null, rev: result.rev };
  }

  deps.logger.warn('Voice transcript dropped: unsupported conversation type', {
    callId: request.callId,
    conversationId: request.conversationId,
    type: existing.type,
  });
  return { ...NOTHING, skipped: 'unsupported_conversation_type' };
};

/**
 * Marks where something the person said could not be written down.
 *
 * Saved under the same access rules as the words would have been. When the provider refused to write anything down,
 * every call would add the same line, so a chat that already has one gets no more.
 */
export const persistVoiceUnheard = async (
  deps: TranscriptPersistenceDeps,
  { refused, ...request }: Omit<TranscriptRequest, 'role' | 'text' | 'cutOff' | 'unheard'> & { readonly refused: boolean },
): Promise<TranscriptWriteResult> => {
  if (refused && (await deps.hasUnheardNote(request.conversationId))) return { ...NOTHING, skipped: 'already_noted' };
  // Not the person's role: the row is ours, and nothing in it was said by them.
  return persistVoiceTranscript(deps, { ...request, role: 'assistant', text: '', unheard: true });
};

/**
 * The structured columns, present only for a row that has them.
 *
 * Spread rather than passed as `undefined`: the repository distinguishes an
 * absent `uiMessage` (broadcast a plain text part) from one that is present,
 * and handing it an explicit undefined would be the same thing said less
 * clearly.
 */
const structuredColumns = (structured: StructuredPayload | undefined) =>
  structured === undefined
    ? {}
    : {
        uiMessage: structured.uiMessage,
        ...(structured.toolCalls === undefined ? {} : { toolCalls: structured.toolCalls }),
        ...(structured.toolResults === undefined ? {} : { toolResults: structured.toolResults }),
      };

const writeGlobal = async (
  deps: TranscriptPersistenceDeps,
  request: TranscriptRequest,
  conversation: TranscriptConversation,
  content: string,
  structured?: StructuredPayload,
): Promise<TranscriptWriteResult> => {
  const messageId = structured?.messageId ?? deps.newMessageId();
  const result = await deps.saveGlobalMessage({
    messageId,
    conversationId: request.conversationId,
    role: request.role,
    content,
    source: sourceOf(request),
    ...cutOffStatus(request),
    ...structuredColumns(structured),
    // The conversation's OWNER, not the speaker: they are the same person on
    // every path that reaches here (a global thread is owner-only), and taking
    // it off the row keeps this consistent with every other global write.
    userId: conversation.userId,
  });
  return { saved: result.saved, messageId: result.saved ? messageId : null, rev: result.rev };
};
