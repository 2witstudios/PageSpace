'use client';

import { useEffect, type ReactNode } from 'react';
import useSWR from 'swr';
import { Skeleton } from '@/components/ui/skeleton';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { formatWholeCredits } from '@/lib/subscription/credits';
import { useSocketStore } from '@/stores/useSocketStore';
import { formatRuntime } from './AgentSessionUsageCard';

interface EnvironmentRow {
  envId: string | null;
  label: string;
  spendCents: number;
  calls: number;
  sharePct: number;
}

interface MachineTimeRow {
  holderId: string | null;
  label: string;
  activeSeconds: number;
  spendCents: number;
  sharePct: number;
}

interface EnvironmentUsageResponse {
  byEnvironment: EnvironmentRow[];
  /** Absent from a server that has not been updated yet. */
  byPreview?: MachineTimeRow[];
  byFiles?: MachineTimeRow[];
}

const fetcher = async (url: string): Promise<EnvironmentUsageResponse> => {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`Failed to fetch: ${response.status}`);
  return response.json();
};

/**
 * Per-environment persistence cost, preview time and file time this billing period — reads the same
 * `GET /api/credits/breakdown` payload as `UsageBreakdownCard` and
 * `AgentSessionUsageCard` (its `byEnvironment` field), so all three share one
 * SWR cache entry rather than issuing three requests.
 *
 * It is a SEPARATE card from "Agent sessions" for the reason the aggregator
 * splits the rows at all: an environment is a drive's shared machine, kept
 * because someone deliberately made it, and its charge is for a disk that
 * exists whether or not anyone ran anything. Folded into the agent list it
 * showed up as "Unattributed agent", which named the wrong thing entirely.
 *
 * No runtime on the storage rows, unlike previews and files: those charges are metered
 * per GB-month against a window, not a wall clock, so every one of them carries
 * a zero duration.
 */
export function EnvironmentUsageCard() {
  const socket = useSocketStore((state) => state.socket);
  const connect = useSocketStore((state) => state.connect);

  const { data, error, isLoading, mutate } = useSWR<EnvironmentUsageResponse>(
    '/api/credits/breakdown',
    fetcher,
    { refreshInterval: 0, revalidateOnFocus: false },
  );

  useEffect(() => {
    connect();
  }, [connect]);

  useEffect(() => {
    if (!socket) return;
    const onUpdate = () => mutate();
    socket.on('credits:updated', onUpdate);
    return () => {
      socket.off('credits:updated', onUpdate);
    };
  }, [socket, mutate]);

  if (isLoading) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-full" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <p className="text-sm text-muted-foreground">
        Could not load your environment usage. Please refresh and try again.
      </p>
    );
  }

  const { byEnvironment, byPreview = [], byFiles = [] } = data;
  if (byEnvironment.length === 0 && byPreview.length === 0 && byFiles.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No environment usage yet this period. Environments you create in a drive keep their files
        between sessions, and appear here once they do.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {byEnvironment.length > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Stored environments</h3>
          {byEnvironment.map((environment) => (
            <UsageRow key={environment.envId ?? environment.label} label={environment.label}>
              {formatWholeCredits(environment.spendCents)} credits · {environment.sharePct}%
            </UsageRow>
          ))}
        </div>
      )}
      <MachineTime title="Previews" about="Sandbox time while a preview was open and nothing else was already paying for it." rows={byPreview} />
      <MachineTime title="Files" about="Sandbox time while files and changes were opened or saved and nothing else was already paying for it." rows={byFiles} />
    </div>
  );
}

function MachineTime({ title, about, rows }: { title: string; about: string; rows: MachineTimeRow[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{title}</h3>
      <p className="text-xs text-muted-foreground">{about}</p>
      {rows.map((row) => (
        <UsageRow key={row.holderId ?? row.label} label={row.label}>
          {formatRuntime(row.activeSeconds)} · {formatWholeCredits(row.spendCents)} credits
        </UsageRow>
      ))}
    </div>
  );
}

function UsageRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 text-sm">
      <span className="truncate font-medium">{label}</span>
      <span className="shrink-0 tabular-nums text-muted-foreground">{children}</span>
    </div>
  );
}
