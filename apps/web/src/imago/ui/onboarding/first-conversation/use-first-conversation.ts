'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { ApiError } from '@/imago/api/errors';
import { useApiClient } from '@/imago/api/swr-provider';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import type { Stage } from '../../frame/stage/stage';
import type { UiState } from '../../store/state';
import { useUiState } from '../../store/store';
import { firstConversationFrom, invitationFrom, invitationPath, ONBOARDING, showsHello, type FirstConversation, type Invitation } from './first-conversation';

/** The route's answer in the cache, as `firstConversationFrom` reads it back. */
const cached = (completed: boolean, conversationId: string | null) => ({
  needsOnboarding: false,
  firstConversation: { completed, conversationId },
});

/** The viewer's first conversation: where it stands, and the two moves that change it. */
export function useFirstConversation() {
  const client = useApiClient();
  const { data, error, mutate } = useSWR<unknown>(ONBOARDING, { revalidateOnFocus: false, shouldRetryOnError: false });
  const state: FirstConversation = data !== undefined ? firstConversationFrom(data) : { status: error === undefined ? 'loading' : 'off' };

  /**
   * Record `conversationId` as their first, before anything is sent to it. Answers with
   * the conversation to use: another one when a second tab or device had already started.
   * Null when there is nothing to start (finished elsewhere, or switched off): send as usual.
   */
  const start = useCallback(
    async (conversationId: string, firstRequest: string): Promise<string | null> => {
      try {
        const body = await client.apiFetch<{ readonly conversationId: string }>(ONBOARDING, {
          method: 'POST',
          json: { action: 'start', conversationId, firstRequest },
        });
        await mutate(cached(false, body.conversationId), { revalidate: false });
        return body.conversationId;
      } catch (failure) {
        if (!(failure instanceof ApiError) || failure.status !== 409) throw failure;
        await mutate();
        return null;
      }
    },
    [client, mutate],
  );

  /** Finished or skipped. The screen moves on at once; a failed write only means it returns on a later visit. */
  const finish = useCallback(() => {
    void mutate(cached(true, null), { revalidate: false });
    client.apiFetch(ONBOARDING, { method: 'POST', json: { action: 'finish' } }).catch(() => {});
  }, [client, mutate]);

  return { state, start, finish };
}

/** How the viewer came to be in this drive: undefined while asking, null when nobody added them. */
export function useInvitation(driveId: string | null): Invitation | null | undefined {
  const { data, error } = useSWR<unknown>(driveId === null ? null : invitationPath(driveId), { revalidateOnFocus: false, shouldRetryOnError: false });
  if (driveId === null || error !== undefined) return null;
  return data === undefined ? undefined : invitationFrom(data);
}

const selectOtherAgent = (state: UiState) => state.resources.chatAgent !== null;
const selectOpened = (state: UiState) => state.resources.chatConversationId !== null;

/**
 * The Hello screen on this stage, read the same way by the shell (which goes quiet around
 * it) and the chat (which draws it). In a drive somebody added the viewer to, it greets
 * them there instead: `invitation` says who, and is undefined while that is being asked.
 */
export function useHello(stage: Stage, homeDriveId: string | null) {
  const { state } = useFirstConversation();
  const otherAgent = useUiState(selectOtherAgent);
  const opened = useUiState(selectOpened);
  const selected = useRetainedChatSelection((store) => store.selection !== null);
  const shown = showsHello({ section: stage.section, state, otherAgent, opened: opened || selected });
  const invitation = useInvitation(shown && stage.driveId !== homeDriveId ? stage.driveId : null);
  return { shown, invitation };
}
