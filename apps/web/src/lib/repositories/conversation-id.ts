/** Which ids a new conversation may take, and the two refusals for an id that is already taken. */

export class ConversationOwnershipError extends Error {
  constructor() {
    super('Conversation belongs to a different user');
    this.name = 'ConversationOwnershipError';
  }
}

/** The id names a chat its owner has deleted from history, so nothing more may be written under it. */
export class ConversationHistoryDeletedError extends Error {
  constructor() {
    super('Conversation has been deleted from history');
    this.name = 'ConversationHistoryDeletedError';
  }
}

// CUID2 format: starts with lowercase letter, followed by 1–31 lowercase alphanumeric chars.
const CUID2_RE = /^[a-z][a-z0-9]{1,31}$/;

/** Whether a client's own id may become a new conversation's. */
export const isNewConversationId = (id: string): boolean => CUID2_RE.test(id);
