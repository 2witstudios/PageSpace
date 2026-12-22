'use client';

import { useState } from 'react';
import Link from '@/imago/retained-adapters/link';
import useSWR from 'swr';
import { format, formatDistanceToNow } from 'date-fns';
import { BookOpen, Loader2, Moon } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/imago/retained/components/ui/badge';
import { Button } from '@/imago/retained/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/imago/retained/components/ui/card';
import { Skeleton } from '@/imago/retained/components/ui/skeleton';
import { ApiRequestError, fetchWithAuth, post } from '@/imago/retained/lib/auth/auth-fetch';

type DreamStatus = 'running' | 'succeeded' | 'failed' | 'skipped';

interface DreamSummary {
  id: string;
  status: DreamStatus;
  trigger: 'scheduled' | 'manual';
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  followUps: { topic: string; reason: string; wakeupId?: string; fireAt?: string }[];
  followUpsWithheld?: boolean;
  journal: { pageId: string; title: string } | null;
}

export interface AgentDreamsResponse {
  dreamEnabled: boolean;
  isOwner: boolean;
  ownerName: string | null;
  entitled: boolean;
  driveId: string;
  dreamNow: { limit: number; used: number; remaining: number };
  lastDream: DreamSummary | null;
  recent: DreamSummary[];
}

/** The Dreams status fetcher, shared with the settings tab's Dreaming switch (one SWR key, one request). */
export const fetchAgentDreams = async (url: string): Promise<AgentDreamsResponse> => {
  const res = await fetchWithAuth(url);
  if (!res.ok) throw new Error(`Failed to load dreams (${res.status})`);
  return res.json();
};

const STATUS_LABEL: Record<DreamStatus, string> = {
  running: 'Dreaming…',
  succeeded: 'Dreamt',
  failed: 'Failed',
  skipped: 'Skipped',
};

const STATUS_VARIANT: Record<DreamStatus, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  running: 'secondary',
  succeeded: 'default',
  failed: 'destructive',
  skipped: 'outline',
};

function when(dream: DreamSummary): string {
  return formatDistanceToNow(new Date(dream.finishedAt ?? dream.startedAt), { addSuffix: true });
}

function JournalLink({ driveId, dream }: { driveId: string; dream: DreamSummary }) {
  if (!dream.journal) return null;
  return (
    <Link
      href={`/dashboard/${driveId}/${dream.journal.pageId}`}
      className="inline-flex items-center gap-1 text-sm font-medium underline underline-offset-2"
    >
      <BookOpen className="h-3.5 w-3.5" />
      Read the journal for {dream.journal.title}
    </Link>
  );
}

interface AgentDreamsPanelProps {
  pageId: string;
}

/**
 * The Dreams section of agent settings (SLP-3.4): the last dream's time and
 * status, a link to its `Dreams/<date>` journal, the follow-ups it proposed,
 * and "Dream now" — which runs a dream immediately on the owner's credits,
 * up to three times a day.
 */
export function AgentDreamsPanel({ pageId }: AgentDreamsPanelProps) {
  const url = `/api/pages/${pageId}/dreams`;
  const { data, error, isLoading, mutate } = useSWR<AgentDreamsResponse>(url, fetchAgentDreams, {
    revalidateOnFocus: false,
    // While a dream runs (Dream now answers as soon as it starts), check back until it settles.
    refreshInterval: (latest) => (latest?.lastDream?.status === 'running' ? 4000 : 0),
  });
  const [dreaming, setDreaming] = useState(false);

  const dreamNow = async () => {
    setDreaming(true);
    try {
      const result = await post<{ status?: 'running'; outcome?: { status: DreamStatus; message?: string } }>(url);
      if (result.status === 'running') toast.info('Dreaming… the journal will appear here when it is done.');
      else if (result.outcome?.status === 'succeeded') toast.success('Dream complete. The journal is ready to read.');
      else toast.info(result.outcome?.message ?? 'The dream was skipped.');
    } catch (err) {
      const message = err instanceof ApiRequestError && typeof err.body === 'object' && err.body !== null && 'error' in err.body
        ? String((err.body as { error: unknown }).error)
        : 'The dream could not be started.';
      toast.error(message);
    } finally {
      setDreaming(false);
      void mutate();
    }
  };

  if (isLoading) {
    return (
      <Card>
        <CardContent className="space-y-3 pt-6">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
        </CardContent>
      </Card>
    );
  }

  if (error || !data) {
    return (
      <Card>
        <CardContent className="pt-6 text-sm text-muted-foreground">Dreams could not be loaded. Try again in a moment.</CardContent>
      </Card>
    );
  }

  const last = data.lastDream;
  const earlier = data.recent.slice(1);
  const running = dreaming || last?.status === 'running';
  const blockedReason = !data.isOwner
    ? `Only ${data.ownerName ?? 'the owner of this drive'} can start a dream: it reads their conversations with this agent and uses their credits.`
    : !data.entitled
      ? 'Dreams need a plan that includes Memory.'
      : data.dreamNow.remaining === 0
        ? `You have started ${data.dreamNow.limit} dreams in the past 24 hours, the most allowed. One frees up 24 hours after the earliest.`
        : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg">
          <Moon className="h-5 w-5" />
          Dreams
        </CardTitle>
        <CardDescription>
          {data.dreamEnabled
            ? 'This agent dreams once a night, between 2 and 6 a.m. your time, after a day you have talked with it.'
            : 'Dreaming is off. You can still start a dream by hand.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {last ? (
          <div className="space-y-2 rounded-md border p-3" data-testid="last-dream">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={STATUS_VARIANT[last.status]}>{STATUS_LABEL[last.status]}</Badge>
              <span className="text-sm text-muted-foreground">
                {when(last)} · {last.trigger === 'manual' ? 'Dream now' : 'Nightly'}
              </span>
            </div>
            {last.error && last.status !== 'succeeded' && <p className="text-sm text-muted-foreground">{last.error}</p>}
            <JournalLink driveId={data.driveId} dream={last} />
            {last.followUpsWithheld && (
              <p className="text-xs text-muted-foreground">This dream&apos;s check-ins are visible only to {data.ownerName ?? 'the owner of this drive'} when signed in as their organizations require.</p>
            )}
            {last.followUps.length > 0 && (
              <div className="space-y-1">
                <p className="text-sm font-medium">Morning check-ins</p>
                <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                  {last.followUps.map((followUp) => (
                    <li key={followUp.topic}>
                      {followUp.topic}
                      {followUp.fireAt && (
                        <span className="text-xs"> · {format(new Date(followUp.fireAt), 'EEE HH:mm')} in Dream check-ins</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No dreams yet. After a night&apos;s dream you&apos;ll find its journal here and in the agent&apos;s Dreams folder.
          </p>
        )}

        {earlier.length > 0 && (
          <div className="space-y-1">
            <p className="text-sm font-medium">Earlier dreams</p>
            <ul className="space-y-1 text-sm">
              {earlier.map((dream) => (
                <li key={dream.id} className="flex flex-wrap items-center gap-2">
                  <Badge variant={STATUS_VARIANT[dream.status]} className="text-xs">{STATUS_LABEL[dream.status]}</Badge>
                  <span className="text-muted-foreground">{when(dream)}</span>
                  {dream.journal && (
                    <Link href={`/dashboard/${data.driveId}/${dream.journal.pageId}`} className="underline underline-offset-2">
                      {dream.journal.title}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex flex-col gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-muted-foreground">
            {blockedReason ?? `Runs a dream right away. ${data.dreamNow.remaining} of ${data.dreamNow.limit} left in any 24 hours.`}
          </p>
          <Button type="button" variant="outline" onClick={dreamNow} disabled={running || blockedReason !== null}>
            {running ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Moon className="mr-2 h-4 w-4" />}
            {running ? 'Dreaming…' : 'Dream now'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
