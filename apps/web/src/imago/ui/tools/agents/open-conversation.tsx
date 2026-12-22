'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSWRConfig } from 'swr';
import { claimPastConversation, type ClaimOutcome } from '@/imago/retained/components/agents/claim-past-conversation';
import { isAgentWorkspacesKey } from '@/imago/retained/components/agents/panes/workspace-conversations';
import { useRouter } from '@/imago/routing/navigation';
import { renderButton } from '../../components/button/button.render';
import { withAllDrives } from '../../frame/drives/section-scope';
import { renderEmptyState, renderLoadingState } from '../../frame/edge-state/edge-state.render';

type Failure = Exclude<ClaimOutcome, { kind: 'opened' } | { kind: 'gone' }>;

/**
 * Opens one of the viewer's conversations in the Console: in the session it already has, or in
 * a new one. Home's Console with All drives, since a session can live in any drive or in none.
 */
export function OpenConversation({ homeDriveId, conversationId, agentPageId }: {
  readonly homeDriveId: string;
  readonly conversationId: string;
  readonly agentPageId: string | null;
}): ReactNode {
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const [failure, setFailure] = useState<Failure | null>(null);
  const consolePath = `/${encodeURIComponent(homeDriveId)}/agents`;

  const open = useCallback(async (useHomeForSession = false) => {
    setFailure(null);
    const outcome = await claimPastConversation({ conversationId, useHomeForSession });
    if (outcome.kind === 'gone') return router.replace('/');
    if (outcome.kind !== 'opened') return setFailure(outcome);
    // Opened from inside Imago, the sessions list is cached without this one.
    void mutate(isAgentWorkspacesKey);
    const query = new URLSearchParams({ workspace: outcome.sessionId, c: conversationId });
    if (agentPageId !== null) query.set('agent', agentPageId);
    router.replace(withAllDrives(`${consolePath}?${query}`, true));
  }, [agentPageId, consolePath, conversationId, mutate, router]);

  // Once per visit: a second claim would race the first for the same conversation.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void open();
  }, [open]);

  if (failure === null) return renderLoadingState('Opening conversation…');
  const defaultDown = failure.kind === 'default-unavailable';
  return renderEmptyState({
    title: defaultDown ? 'Your default environment is unavailable' : 'Could not open this conversation',
    detail: defaultDown ? 'Try again, or open the conversation in Home.' : failure.refusal.message,
    action: (
      <div className="flex flex-wrap justify-center gap-2">
        {renderButton({ onClick: () => void open(), children: 'Try again' })}
        {defaultDown
          ? renderButton({ variant: 'secondary', onClick: () => void open(true), children: 'Use Home for this session' })
          : null}
        {renderButton({ variant: 'secondary', onClick: () => router.replace(withAllDrives(consolePath, true)), children: 'Go to Console' })}
      </div>
    ),
  });
}
