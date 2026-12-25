import { conversationPageId, type ConversationPageSubject } from '@pagespace/lib/conversations/conversation-page';
import type { CompactionScope } from './compaction-repository';

/** The summary a conversation uses, from its own row: its page's. */
export function compactionScopeOf(conversation: ConversationPageSubject): CompactionScope {
  return { source: 'page', pageId: conversationPageId(conversation) };
}
