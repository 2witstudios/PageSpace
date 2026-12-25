'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSWRConfig } from 'swr';
import { claimPastConversation } from '@/components/agents/claim-past-conversation';
import { openWithoutSession } from '@/components/agents/open-without-session';
import { revealMessage } from '@/hooks/useScrollToMessage';
import { isAgentWorkspacesKey } from '@/components/agents/panes/workspace-conversations';
import { imagoHref } from '@/imago/retained-adapters/navigation';
import type { ConversationAgent } from '@/imago/lib/own-conversation';
import { useRouter } from '@/imago/routing/navigation';
import { useImagoPageId } from '../../chat/use-chat-data/use-chat-data';
import { renderButton } from '../../components/button/button.render';
import { useBrowsingScope } from '../../frame/drives/browsing-scope';
import { withScope } from '../../frame/drives/section-scope';
import { renderEmptyState, renderLoadingState } from '../../frame/edge-state/edge-state.render';

/**
 * Opens one of the viewer's conversations in the Console: in the session it already has, or in
 * a new one. The Console keeps the viewer's drive choice: that drive's, or Home's with All drives.
 * Either shows the session, which can live in any drive or in none.
 * With no session to be had it opens as the Console's own list would open it then.
 */
export function OpenConversation({ homeDriveId, conversationId, agent, messageId = null, otherwise }: {
  readonly homeDriveId: string;
  readonly conversationId: string;
  readonly agent: ConversationAgent | null;
  /** The message the link points at. This page is gone by the time the chat has drawn it. */
  readonly messageId?: string | null;
  /** Where to go when the conversation is no longer there. */
  readonly otherwise: string;
}): ReactNode {
  const router = useRouter();
  const scope = useBrowsingScope() ?? null;
  const imagoPageId = useImagoPageId();
  const { mutate } = useSWRConfig();
  const [defaultDown, setDefaultDown] = useState(false);
  // A claim can take seconds. A viewer who has gone elsewhere meanwhile stays there.
  const mounted = useRef(false);

  const open = useCallback(async (useHomeForSession = false) => {
    setDefaultDown(false);
    const outcome = await claimPastConversation({ conversationId, useHomeForSession });
    // Opened from inside Imago, the sessions list is cached without this one.
    if (outcome.kind === 'opened') void mutate(isAgentWorkspacesKey);
    if (!mounted.current) return;
    switch (outcome.kind) {
      case 'opened': {
        if (messageId !== null) revealMessage(messageId);
        const query = new URLSearchParams({ workspace: outcome.sessionId, c: conversationId });
        if (agent !== null) query.set('agent', agent.pageId);
        return router.replace(withScope(`/${encodeURIComponent(scope ?? homeDriveId)}/agents?${query}`, scope));
      }
      case 'gone':
        return router.replace(otherwise);
      case 'default-unavailable':
        return setDefaultDown(true);
      case 'refused': {
        const href = openWithoutSession(
          agent === null || agent.pageId === imagoPageId
            ? { kind: 'imago', conversationId, agentId: agent?.pageId ?? null, driveId: null }
            : { kind: 'page', conversationId, ...agent },
          outcome.refusal,
        );
        if (messageId !== null && href !== null) revealMessage(messageId);
        return router.replace(href === null ? otherwise : imagoHref(href));
      }
    }
  }, [agent, conversationId, homeDriveId, imagoPageId, messageId, mutate, otherwise, router, scope]);

  // Once per visit: a second claim would race the first for the same conversation.
  const asked = useRef(false);
  useEffect(() => {
    mounted.current = true;
    if (!asked.current) {
      asked.current = true;
      void open();
    }
    return () => { mounted.current = false; };
  }, [open]);

  if (!defaultDown) return renderLoadingState('Opening conversation…');
  return renderEmptyState({
    title: 'Your default environment is unavailable',
    detail: 'Try again, or open the conversation in Home.',
    action: (
      <div className="flex flex-wrap justify-center gap-2">
        {renderButton({ onClick: () => void open(), children: 'Try again' })}
        {renderButton({ variant: 'secondary', onClick: () => void open(true), children: 'Use Home for this session' })}
      </div>
    ),
  });
}
