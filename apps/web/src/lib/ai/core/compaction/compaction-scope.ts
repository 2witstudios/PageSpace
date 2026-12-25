import { conversationPageId, type ConversationPageSubject } from '@pagespace/lib/conversations/conversation-page';
import type { CompactionScope } from './compaction-repository';

/** The summary a conversation uses, from its own row: a global chat has the global one, every other kind its page's. */
export function compactionScopeOf(conversation: ConversationPageSubject): CompactionScope {
  return conversation.type === 'global'
    ? { source: 'global' }
    : { source: 'page', pageId: conversationPageId(conversation) };
}
