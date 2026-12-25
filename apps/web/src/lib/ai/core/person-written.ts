/**
 * WHICH `role = 'user'` MESSAGES THE PERSON WROTE.
 *
 * The role only says which side of the chat a message is on. An agent that
 * writes to another agent, a scheduled wakeup and a workflow run all store their
 * text as `user`, under the person's id. The person's own words are the ones
 * they typed (no source) or spoke (`voice`), with no agent named as the author.
 */
import { and, eq, isNull, or, type SQL } from '@pagespace/db/operators';
import { MESSAGE_SOURCE_VOICE, messages } from '@pagespace/db/schema/conversations';

/** In a query over `messages`: the person wrote this message. */
export function writtenByPerson(): SQL | undefined {
  return and(
    eq(messages.role, 'user'),
    isNull(messages.sourceAgentId),
    or(isNull(messages.source), eq(messages.source, MESSAGE_SOURCE_VOICE)),
  );
}

/** The same rule for a row already read. */
export function isWrittenByPerson(row: { role: string; source: string | null; sourceAgentId: string | null }): boolean {
  return row.role === 'user' && row.sourceAgentId === null && (row.source === null || row.source === MESSAGE_SOURCE_VOICE);
}
