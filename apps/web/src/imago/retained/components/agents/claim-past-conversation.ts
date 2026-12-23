import { isAssistantDefaultUnavailable } from '@pagespace/lib/drive-envs/env-contract';

import { post, ApiRequestError } from '@/imago/retained/lib/auth/auth-fetch';
import { classifySpawnRefusal, claimConflictWorkspaceId, type SpawnRefusal } from '@/components/agents/spawn-refusal';

/** What came of asking for a past conversation's session. */
export type ClaimOutcome =
  /** The session holding the conversation: a new one, or the one it already had. */
  | { readonly kind: 'opened'; readonly sessionId: string }
  /** The viewer's default environment is down; asking again with `useHomeForSession` works. */
  | { readonly kind: 'default-unavailable' }
  /** No conversation of the viewer's by that id. Missing and somebody else's are one answer. */
  | { readonly kind: 'gone' }
  | { readonly kind: 'refused'; readonly refusal: SpawnRefusal };

/**
 * Opens a past conversation in a session. A conversation that already has one is not claimed
 * again: the server refuses with 409 and names that session, which is the answer.
 */
export async function claimPastConversation(input: {
  readonly conversationId: string;
  readonly driveId?: string;
  readonly useHomeForSession?: boolean;
}): Promise<ClaimOutcome> {
  try {
    const created = await post<{ session: { workspaceId: string } }>('/api/agent-workspaces', {
      firstThing: 'claim',
      conversationId: input.conversationId,
      driveId: input.driveId,
      ...(input.useHomeForSession && { useHomeForSession: true }),
    });
    return { kind: 'opened', sessionId: created.session.workspaceId };
  } catch (error) {
    const status = error instanceof ApiRequestError ? error.status : undefined;
    const body = error instanceof ApiRequestError ? error.body : undefined;
    if (isAssistantDefaultUnavailable(body)) return { kind: 'default-unavailable' };
    const sessionId = claimConflictWorkspaceId(status, body);
    if (sessionId !== null) return { kind: 'opened', sessionId };
    if (status === 404) return { kind: 'gone' };
    console.warn('Session claim refused:', error);
    return { kind: 'refused', refusal: classifySpawnRefusal(status, error instanceof Error ? error.message : null) };
  }
}
