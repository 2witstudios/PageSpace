'use client';

import { useCallback, useEffect } from 'react';
import useSWR from 'swr';
import { toast } from 'sonner';
import { fetchWithAuth, del } from '@/imago/retained/lib/auth/auth-fetch';
import type { WakeupListItem } from '@/imago/retained/lib/wakeups/wakeup-shared';

const fetchWakeups = async (url: string): Promise<WakeupListItem[]> => {
  const res = await fetchWithAuth(url);
  if (!res.ok) throw new Error(`Failed to load scheduled wakeups (${res.status})`);
  const body = (await res.json()) as { wakeups: WakeupListItem[] };
  return body.wakeups;
};

export interface WakeupsQuery {
  agentPageId?: string | null;
  conversationId?: string | null;
}

function keyFor(query: WakeupsQuery): string | null {
  if (query.conversationId) return `/api/wakeups?conversationId=${encodeURIComponent(query.conversationId)}`;
  if (query.agentPageId) return `/api/wakeups?agentPageId=${encodeURIComponent(query.agentPageId)}`;
  return null;
}

/**
 * The signed-in person's pending wakeups and active watches, for one agent or
 * one conversation, with a Cancel action. Refreshes every 30s and whenever
 * `revalidateOn` changes (a new message — the agent may just have scheduled one).
 */
export function useWakeups(query: WakeupsQuery, options: { revalidateOn?: unknown } = {}) {
  const key = keyFor(query);
  const { data, error, isLoading, mutate } = useSWR<WakeupListItem[]>(key, fetchWakeups, {
    refreshInterval: 30_000,
    revalidateOnFocus: true,
  });

  useEffect(() => {
    if (key && options.revalidateOn !== undefined) void mutate();
  }, [key, options.revalidateOn, mutate]);

  const cancel = useCallback(
    async (item: WakeupListItem) => {
      const optimistic = (data ?? []).filter((w) => w.id !== item.id);
      try {
        await mutate(
          async () => {
            await del(`/api/wakeups/${item.id}`);
            return optimistic;
          },
          { optimisticData: optimistic, rollbackOnError: true, revalidate: true },
        );
        toast.success(item.kind === 'watch' ? 'Watch cancelled' : 'Wakeup cancelled');
      } catch {
        toast.error('Could not cancel. Please try again.');
      }
    },
    [data, mutate],
  );

  return { items: data ?? [], error, isLoading, cancel };
}
