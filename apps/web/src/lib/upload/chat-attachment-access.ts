import type { UIMessage } from 'ai';
import { db } from '@pagespace/db/db';
import { and, eq, like, or } from '@pagespace/db/operators';
import { messages } from '@pagespace/db/schema/conversations';
import { attachesStorageKey } from '@pagespace/lib/content-safety/references';
import { escapeLikePattern } from '@pagespace/lib/db/like-pattern';
import { isLiveChatAttachmentUrl, parseChatAttachmentStorageKey } from './chat-attachment-storage';

export const UNKNOWN_ATTACHMENT_ERROR = 'An attached image could not be found. Please attach it again.';

/** The stored images these messages name, each with the values that named it. */
function storedImagesNamedBy(sent: readonly UIMessage[]): Map<string, string[]> {
  const named = new Map<string, string[]>();
  for (const part of sent.flatMap((message) => message.parts ?? [])) {
    if (part?.type !== 'file' || typeof part.url !== 'string') continue;
    const key = parseChatAttachmentStorageKey(part.url);
    if (key) named.set(key, [...(named.get(key) ?? []), part.url]);
  }
  return named;
}

/**
 * Whether the sender may use every stored image these messages name. A client sends
 * an image it already uploaded by naming it, and the name alone must not be enough:
 * the image has to be in the conversation already, or named by a link of ours that
 * still works. New images (data: URLs) name nothing and pass.
 *
 * Call it once the caller may write to `conversationId`; null when the call has none.
 */
export async function mayUseStoredImages(sent: readonly UIMessage[], conversationId: string | null): Promise<boolean> {
  const named = storedImagesNamedBy(sent);
  for (const [key, urls] of named) {
    const live = await Promise.all(urls.map((url) => isLiveChatAttachmentUrl(url)));
    if (live.some(Boolean)) named.delete(key);
  }
  if (named.size === 0) return true;
  if (!conversationId) return false;

  const missing = [...named.keys()];
  const rows = await db
    .select({ content: messages.content })
    .from(messages)
    .where(and(
      eq(messages.conversationId, conversationId),
      eq(messages.isActive, true),
      or(...missing.map((key) => like(messages.content, `%${escapeLikePattern(key)}%`))),
    ));
  return missing.every((key) => rows.some((row) => attachesStorageKey(row.content, key)));
}
