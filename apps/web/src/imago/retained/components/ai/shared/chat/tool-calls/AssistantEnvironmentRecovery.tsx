'use client';

import { useState } from 'react';
import { useSWRConfig } from 'swr';
import type { AssistantEnvironmentRecovery as Recovery } from '@pagespace/lib/drive-envs/env-contract';
import { ApiRequestError, post } from '@/imago/retained/lib/auth/auth-fetch';
import { Button } from '@/imago/retained/components/ui/button';
import { claimConflictWorkspaceId } from '@/imago/retained/components/agents/spawn-refusal';
import { isAgentWorkspacesKey } from '@/imago/retained/components/agents/panes/workspace-conversations';
import type { EnvironmentRecoveryOperation } from './tool-call-dispatch';

const RETRY_LABELS: Record<EnvironmentRecoveryOperation, string> = {
  git: 'Retry the Git request in this chat.',
  copy: 'Retry the file copy in this chat.',
  worker: 'Ask the assistant to retry starting the worker.',
  sandbox: 'Retry your request in this chat.',
};

export function AssistantEnvironmentRecovery({ recovery, operation }: {
  recovery: Recovery;
  operation: EnvironmentRecoveryOperation;
}) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ error: string } | { success: string; workspaceId?: string } | null>(null);
  const separateWorkspace = recovery.kind === 'worker_workspace';

  async function prepareWorkspace(useHomeForSession: boolean) {
    setBusy(true);
    setOutcome(null);
    const placement = recovery.kind === 'conversation'
      ? { firstThing: 'claim', conversationId: recovery.conversationId }
      : { driveId: recovery.driveId, agentPageId: recovery.agentPageId, name: recovery.name };
    try {
      const result = await post<{ session: { workspaceId: string; name: string | null } }>('/api/agent-workspaces', {
        ...placement,
        ...(useHomeForSession && { useHomeForSession: true }),
      });
      setOutcome(separateWorkspace
        ? { success: `Ask the assistant to retry the worker in ${result.session.name ?? 'the prepared workspace'}.`, workspaceId: result.session.workspaceId }
        : { success: `Environment ready. ${RETRY_LABELS[operation]}` });
      void mutate(isAgentWorkspacesKey);
    } catch (error) {
      if (recovery.kind === 'conversation' && error instanceof ApiRequestError && claimConflictWorkspaceId(error.status, error.body)) {
        setOutcome({ success: `This chat already has a session. ${RETRY_LABELS[operation]}` });
      } else {
        setOutcome({ error: error instanceof Error ? error.message : 'Could not prepare the workspace.' });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="my-2 space-y-2 rounded-lg border p-3 text-sm">
      {outcome && 'success' in outcome ? (
        <div role="status" className="space-y-1">
          <p>{outcome.success}</p>
          {outcome.workspaceId && <p>Workspace ID <code className="break-all">{outcome.workspaceId}</code></p>}
        </div>
      ) : (
        <>
          <p>Your default environment is unavailable.</p>
          {separateWorkspace && <p>Prepare a separate workspace for the worker, then retry the worker request.</p>}
          {outcome && 'error' in outcome && <p role="alert" className="text-destructive">{outcome.error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void prepareWorkspace(false)}>Retry default</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void prepareWorkspace(true)}>
              {separateWorkspace ? 'Use Home for the worker workspace' : 'Use Home for this session'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
