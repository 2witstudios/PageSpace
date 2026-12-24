import React, { useCallback, useEffect, useState } from 'react';
import { Server, ServerOff } from 'lucide-react';
import { mutate } from 'swr';
import {
  environmentChangeOutcomeSchema,
  type EnvironmentChangeClick,
  type EnvironmentChangeOutcome,
  type EnvironmentChangeToolName,
  type EnvironmentChangeView,
} from '@pagespace/lib/drive-envs/environment-change-wire';
import { Button } from '@/components/ui/button';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { driveEnvsKey } from '@/imago/retained/hooks/drive-envs/useDriveEnvs';
import { isAgentWorkspacesKey } from '@/components/agents/panes/workspace-conversations';
import { useAskUserAnswerContext } from '../ask-user/AskUserAnswerContext';
import { followConversationFromConsole } from './follow-moved-conversation';

/**
 * An environment change the assistant proposed, for the person to allow or deny.
 *
 * One card for every such change: the words come from the server's view of the
 * stored tool call, so nothing here is the assistant's paraphrase and a new kind
 * of change needs no new card. The click is the approval; the server makes the
 * change, records the outcome on the call, and only then does this resume the
 * assistant with what was recorded.
 */
interface EnvironmentChangeCardProps {
  part: { toolCallId?: string; state?: string; output?: unknown };
  tool: EnvironmentChangeToolName;
}

type Load = { kind: 'loading' } | { kind: 'open'; view: EnvironmentChangeView } | { kind: 'failed'; message: string };

const HEADLINE: Record<EnvironmentChangeOutcome['outcome'], string> = { allowed: 'Allowed', denied: 'Denied', refused: 'Not allowed' };

function outcomeOf(output: unknown): EnvironmentChangeOutcome | null {
  const parsed = environmentChangeOutcomeSchema.safeParse(typeof output === 'string' ? safeJson(output) : output);
  return parsed.success ? parsed.data : null;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readBody(response: Response): Promise<{ view?: EnvironmentChangeView; outcome?: unknown; error?: string; reason?: string }> {
  return (await response.json().catch(() => null)) ?? {};
}

export function EnvironmentChangeCard({ part, tool }: EnvironmentChangeCardProps) {
  const answering = useAskUserAnswerContext();
  const { toolCallId } = part;
  const conversationId = answering?.conversationId ?? null;
  const answered = outcomeOf(part.output);
  const answerable = Boolean(toolCallId && conversationId && part.state === 'input-available' && answering?.answerableToolCallIds.has(toolCallId));

  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [busy, setBusy] = useState<EnvironmentChangeClick['decision'] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const path = `/api/ai/environment-changes/${encodeURIComponent(toolCallId ?? '')}`;

  const finish = useCallback(
    (outcome: EnvironmentChangeOutcome, follow: ((workspaceId: string) => void) | null) => {
      if (!toolCallId) return;
      if (outcome.outcome === 'allowed') void mutate(driveEnvsKey(outcome.environment.driveId));
      // Resume first: following the chat to its new workspace unmounts this card.
      answering?.submitAnswers(toolCallId, outcome, tool);
      if (outcome.outcome === 'allowed' && outcome.workspaceId) {
        void mutate(isAgentWorkspacesKey);
        follow?.(outcome.workspaceId);
      }
    },
    [answering, toolCallId, tool],
  );

  const read = useCallback(async (): Promise<Load> => {
    const response = await fetchWithAuth(`${path}?conversationId=${encodeURIComponent(conversationId ?? '')}`, { method: 'GET' });
    const body = await readBody(response);
    if (response.ok && body.view) return { kind: 'open', view: body.view };
    // Answered already (another tab, or a reply that never resumed): the click below returns that outcome and does nothing more.
    const recorded = outcomeOf(body.outcome);
    if (response.ok && recorded) return { kind: 'failed', message: recorded.message };
    return { kind: 'failed', message: body.error ?? 'The request could not be loaded.' };
  }, [path, conversationId]);

  useEffect(() => {
    if (!answerable) return;
    let current = true;
    read()
      .catch((): Load => ({ kind: 'failed', message: 'The request could not be loaded.' }))
      .then((next) => {
        if (current) setLoad(next);
      });
    return () => {
      current = false;
    };
  }, [answerable, read]);

  const click = async (decision: EnvironmentChangeClick['decision']) => {
    if (!conversationId || busy !== null) return;
    const shown = load.kind === 'open' ? load.view : null;
    if (decision === 'allow' && (!shown || shown.driveId === null)) return;
    const body: EnvironmentChangeClick =
      decision === 'allow' && shown && shown.driveId !== null
        ? { decision, conversationId, shown: { name: shown.name, driveId: shown.driveId, ...(shown.environmentId && { environmentId: shown.environmentId }) } }
        : { decision: 'deny', conversationId };
    const follow = followConversationFromConsole(conversationId);
    setBusy(decision);
    setFailure(null);
    try {
      const response = await fetchWithAuth(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const answer = await readBody(response);
      const outcome = response.ok ? outcomeOf(answer.outcome) : null;
      if (outcome) {
        finish(outcome, follow);
        return;
      }
      setFailure(answer.error ?? 'Your answer could not be saved. Try again.');
      if (answer.reason === 'changed') setLoad(await read());
    } catch {
      setFailure('Your answer could not be saved. Try again.');
    } finally {
      setBusy(null);
    }
  };

  if (answered !== null) {
    const Icon = answered.outcome === 'allowed' ? Server : ServerOff;
    return (
      <div className="my-2 rounded-lg border border-muted bg-muted/30 p-3 text-sm" data-testid="environment-change-answered">
        <div className="flex items-center gap-2">
          <Icon className="h-4 w-4" aria-hidden />
          <span className="font-medium">
            {HEADLINE[answered.outcome]}
            {answered.outcome === 'allowed' ? `: ${answered.environment.label}` : ''}
          </span>
        </div>
        {answered.outcome === 'refused' ? <p className="mt-1 text-xs text-muted-foreground">{answered.message}</p> : null}
      </div>
    );
  }

  if (!answerable) {
    return (
      <div className="my-2 rounded-lg border border-muted bg-muted/30 p-3 text-sm text-muted-foreground" data-testid="environment-change-closed">
        {part.state === 'input-streaming' || busy !== null ? 'Preparing an environment request…' : 'Environment request, not answered. Nothing was changed.'}
      </div>
    );
  }

  const view = load.kind === 'open' ? load.view : null;
  return (
    <div className="my-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm" data-testid="environment-change-card">
      <div className="flex items-center gap-2">
        <Server className="h-4 w-4 text-amber-600" aria-hidden />
        <span className="font-medium">{view?.title ?? 'Your assistant wants to change an environment'}</span>
      </div>
      {load.kind === 'loading' ? <p className="mt-2 text-xs text-muted-foreground">Loading the request…</p> : null}
      {load.kind === 'failed' ? <p className="mt-2 text-xs" role="alert">{load.message}</p> : null}
      {view ? (
        <>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">Environment</dt>
            <dd className="break-all font-medium">{view.name}</dd>
            {view.driveName !== null ? (
              <>
                <dt className="text-muted-foreground">Drive</dt>
                <dd className="break-all font-medium">{view.driveName}</dd>
              </>
            ) : null}
          </dl>
          <p className="mt-2 text-xs text-muted-foreground">{view.blocked ?? view.consequence}</p>
        </>
      ) : null}
      {failure ? <p className="mt-2 text-xs text-destructive" role="alert">{failure}</p> : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {view && view.blocked === null ? (
          <Button size="sm" onClick={() => void click('allow')} disabled={busy !== null}>
            {busy === 'allow' ? 'Working…' : 'Allow'}
          </Button>
        ) : null}
        {load.kind !== 'loading' ? (
          <Button size="sm" variant="secondary" onClick={() => void click('deny')} disabled={busy !== null}>
            {view && view.blocked === null ? 'Deny' : 'Tell the assistant'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
