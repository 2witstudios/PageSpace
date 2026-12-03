'use client';

import { useState } from 'react';
import { useSWRConfig } from 'swr';
import { ApiRequestError, post } from '@/retained/lib/auth/auth-fetch';
import { Button } from '@/retained/components/ui/button';
import { claimConflictWorkspaceId } from '@/retained/components/agents/spawn-refusal';
import { isAgentWorkspacesKey } from '@/retained/components/agents/panes/workspace-conversations';

export function AssistantEnvironmentRecovery({ conversationId }: { conversationId: string }) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ error: string } | { success: string } | null>(null);

  async function claim(useHomeForSession: boolean) {
    setBusy(true);
    setOutcome(null);
    try {
      await post('/api/agent-workspaces', {
        firstThing: 'claim', conversationId,
        ...(useHomeForSession && { useHomeForSession: true }),
      });
      setOutcome({ success: 'Environment ready. Retry your request in this chat.' });
      void mutate(isAgentWorkspacesKey);
    } catch (error) {
      if (error instanceof ApiRequestError && claimConflictWorkspaceId(error.status, error.body)) {
        setOutcome({ success: 'This chat already has a session. Retry your request in this chat.' });
      } else {
        setOutcome({ error: error instanceof Error ? error.message : 'Could not start the session.' });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="my-2 space-y-2 rounded-lg border p-3 text-sm">
      {outcome && 'success' in outcome ? <p role="status">{outcome.success}</p> : (
        <>
          <p>Your default environment is unavailable.</p>
          {outcome && 'error' in outcome && <p role="alert" className="text-destructive">{outcome.error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void claim(false)}>Retry default</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void claim(true)}>Use Home for this session</Button>
          </div>
        </>
      )}
    </div>
  );
}
