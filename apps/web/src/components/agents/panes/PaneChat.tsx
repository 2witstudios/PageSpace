'use client';

/**
 * One chat pane: a conversation rendered inside its session's grid.
 *
 * Exists because `SessionChat` takes a resolved `AgentInfo` and hooks cannot
 * run inside a render-prop map — each pane resolves its OWN agent identity
 * here, which is also what lets one grid hold conversations with different
 * agents side by side.
 *
 * A null `agentPageId` is the GLOBAL ASSISTANT: no page to resolve, so no
 * resolution step — `AssistantSessionChat` reads its identity from the
 * assistant settings store and rides the global chat pipeline.
 */

import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import AssistantSessionChat from '../chat/AssistantSessionChat';
import SessionChat from '../chat/SessionChat';
import { AgentThread } from '@/imago/ui/metal/imago-thread';
import { useResolvedAgent } from '@/components/agents/useResolvedAgent';

export default function PaneChat({
  sessionId,
  sourceNodeId,
  conversationId,
  agentPageId,
  agentUnnamed = false,
  driveId,
  context = 'console',
  isReadOnly = false,
}: {
  /** The workspace grid hosting this chat. */
  sessionId: string;
  sourceNodeId: string;
  conversationId: string;
  agentPageId: string | null;
  /** Someone else's chat whose agent this viewer is not told, so it cannot be opened here. */
  agentUnnamed?: boolean;
  /** This pane's session's own drive — `null` for a global-assistant session. Only the assistant branch needs it (an agent already carries its own `driveId`). */
  driveId: string | null;
  /** Which message renderer to use — the page grid hosts the full one. */
  context?: 'page' | 'console';
  isReadOnly?: boolean;
}) {
  // Hook order is safe across the branch: the hook itself branches on a null
  // id (null SWR keys), so it runs unconditionally either way.
  const { agent, isLoading, retry } = useResolvedAgent(agentPageId);

  if (agentUnnamed) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
        <p>This chat belongs to someone else, and you can&apos;t open it here.</p>
      </div>
    );
  }

  if (agentPageId === null) {
    return (
      <AssistantSessionChat
        presentationGrid={{ workspaceId: sessionId, nodeId: sourceNodeId }}
        conversationId={conversationId}
        driveId={driveId}
        context={context}
        isReadOnly={isReadOnly}
      />
    );
  }

  // Loading ended with no agent: the page fetch failed or the page is gone. Say so, and let
  // the viewer ask again, rather than spin in a pane that will never fill.
  if (!isLoading && !agent) {
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
        <p>Couldn&apos;t open this agent. It may have been deleted, or you may no longer have access.</p>
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          Retry
        </Button>
      </div>
    );
  }

  if (!agent) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      </div>
    );
  }

  // The pane's agent thinks as its own orb (Imago maintained edit).
  return (
    <AgentThread value={agent.id}>
      <SessionChat
        presentationGrid={{ workspaceId: sessionId, nodeId: sourceNodeId }}
        agent={agent}
        conversationId={conversationId}
        context={context}
        isReadOnly={isReadOnly}
      />
    </AgentThread>
  );
}
