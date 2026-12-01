import type { UIMessage } from 'ai';

/**
 * The `originalMessages` a turn hands `createUIMessageStream` — its history with any TRAILING
 * assistant rows removed (CHAT-8).
 *
 * AI SDK 6 treats a stream whose `originalMessages` end with an assistant message as a
 * CONTINUATION of that message: the reduction starts from a clone of it, parts and all, and the
 * `start` chunk is stamped with its id (`handleUIMessageStreamFinish`). Both turns save
 * `responseMessage.parts` under their own fresh `serverAssistantMessageId`, so a continuation
 * would copy the old message's parts into the new row.
 *
 * The case that reaches it is an ask_user resume: the server merged the answer into the paused
 * assistant row, history is loaded from the database, and that row is last. Every turn here
 * produces a NEW assistant message, so a trailing assistant is never one to continue — dropping
 * them makes the SDK mint the reply from `generateId` (the server id), which is also the id the
 * detached admission envelope already promised the client.
 *
 * Only the UI stream's view changes. The model's context comes from `prepareHistoryForModel`,
 * which still sees the paused row with its answer — that is what the model resumes from.
 */
export function uiStreamOriginalMessages(history: UIMessage[]): UIMessage[] {
  let end = history.length;
  while (end > 0 && history[end - 1].role === 'assistant') end -= 1;
  return end === history.length ? history : history.slice(0, end);
}
