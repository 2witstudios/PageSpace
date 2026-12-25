'use client';

// What every Messages surface reads: the current drive's channels, the
// viewer's DMs, and the unread state of both, kept live.
//
// Lists load through the imago client and SWR. Realtime's inbox:* events then
// update a loaded list in place, the way classic's useInboxSocket does: a new
// post counts one more unread and moves its thread up, reading a thread clears
// its count. An event about a thread the list has not loaded (or before it has
// loaded at all) refetches the list instead. The unread totals are the
// server's: any inbox event, and any notification (mentions, task assignments
// and RSVPs reach the other totals only that way), refetches
// /api/sidebar/badges, debounced so a busy channel does not cost a request
// per post.
//
// Events sent while the socket was down are lost, so a connect after a list
// or the totals loaded refetches them. A connect before they load needs
// nothing: the load in flight is the server's answer.

import { useCallback, useEffect, useMemo, useRef } from 'react';
import useSWR, { type KeyedMutator } from 'swr';
import { useApiClient } from '@/imago/api/swr-provider';
import { useThreadInboxStore, type ThreadInboxSource } from '@/stores/useThreadInboxStore';
import { useSocketEvent } from '@/imago/realtime/realtime-provider';
import type { ChannelThread, DirectThread, MessageThread, SidebarBadges } from '../message-model/message';
import { applyInboxEvent, concerns, inboxEventOf, type ThreadScope } from '../inbox-event/inbox-event';
import { fetchChannels, fetchDirectThreads, fetchDriveChannels, messagePaths } from '../messages-api/messages-api';

/** How long a burst of inbox events waits before the totals are refetched (classic's useSidebarBadges). */
export const BADGES_DEBOUNCE_MS = 250;

/** Refetches a loaded entry whenever the socket connects, since what it missed while down is gone. */
const useRefetchOnReconnect = (data: unknown, mutate: () => Promise<unknown>) => {
  const loaded = useRef(data);
  useEffect(() => {
    loaded.current = data;
  });
  useSocketEvent('connect', () => {
    if (loaded.current !== undefined) void mutate();
  });
};

/** Applies inbox:* events to one loaded list in the SWR cache. */
const useLiveThreads = <T extends MessageThread>(
  data: readonly T[] | undefined,
  mutate: KeyedMutator<readonly T[]>,
  scope: ThreadScope | null,
) => {
  const loaded = useRef(data);
  useEffect(() => {
    loaded.current = data;
  });

  const onEvent = (payload: unknown) => {
    const event = inboxEventOf(payload);
    if (event === null || scope === null || !concerns(event, scope)) return;
    // Writing into an entry that is still loading would discard the load
    // (SWR drops a fetch a mutation overtook): fetch again instead, so the
    // list starts from an answer given after the event.
    if (loaded.current === undefined) {
      void mutate();
      return;
    }
    let refetch = false;
    // The updater runs at once, on the cache as it is now, so a second list
    // sharing this entry sees the first one's write.
    void mutate(
      (rows) => {
        if (rows === undefined) return rows;
        const applied = applyInboxEvent(rows, event, scope);
        refetch = applied.refetch;
        return applied.rows;
      },
      { revalidate: false },
    );
    if (refetch) void mutate();
  };

  useSocketEvent('inbox:channel_updated', onEvent);
  useSocketEvent('inbox:dm_updated', onEvent);
  useSocketEvent('inbox:read_status_changed', onEvent);
  useRefetchOnReconnect(data, mutate);
};

/** The drive's CHANNEL pages the viewer can see, with unread counts, live. */
export const useDriveChannels = (driveId: string | null) => {
  const client = useApiClient();
  const { data, error, isLoading, mutate } = useSWR(
    driveId === null ? null : (['imago:drive-channels', driveId] as const),
    ([, id]) => fetchDriveChannels(client, id),
  );
  useLiveThreads<ChannelThread>(data, mutate, driveId === null ? null : { kind: 'channel', driveId });
  /** Void action: asks the server again after a failure. */
  const retry = useCallback(() => void mutate(), [mutate]);
  return { channels: data, error: error as unknown, isLoading, retry };
};

/** Every drive's CHANNEL pages the viewer can see (newest first), with unread counts, live. */
export const useAllChannels = () => {
  const client = useApiClient();
  const { data, error, isLoading, mutate } = useSWR(['imago:channels'] as const, () => fetchChannels(client));
  useLiveThreads<ChannelThread>(data, mutate, { kind: 'channel', driveId: null });
  /** Void action: asks the server again after a failure. */
  const retry = useCallback(() => void mutate(), [mutate]);
  return { channels: data, error: error as unknown, isLoading, retry };
};

/** The viewer's DM conversations (user-level, not per drive), with unread counts, live. */
/** The SWR key the viewer's DM list lives under, so a guard can ask for it again. */
export const DIRECT_THREADS_KEY = ['imago:direct-threads'] as const;

export const useDirectThreads = () => {
  const client = useApiClient();
  const { data, error, isLoading, mutate } = useSWR(DIRECT_THREADS_KEY, () =>
    fetchDirectThreads(client),
  );
  useLiveThreads<DirectThread>(data, mutate, { kind: 'dm' });
  /** Void action: asks the server again after a failure. */
  const retry = useCallback(() => void mutate(), [mutate]);
  /** Asks the server again and resolves once the list has its answer (a failed load leaves the list as it was). */
  const refresh = useCallback(() => mutate().catch(() => undefined), [mutate]);
  return { threads: data, error: error as unknown, isLoading, retry, refresh };
};

/**
 * Marks a thread as holding a reply the viewer has not opened (realtime sends these only to a
 * thread's followers, never to the reply's author). Opening the thread clears it (ThreadPanel).
 */
const noteThreadReply = (payload: unknown) => {
  const event = inboxEventOf(payload);
  if (event?.operation !== 'thread_updated' || !event.rootMessageId) return;
  useThreadInboxStore.getState().bump({ source: event.type, contextId: event.id, rootMessageId: event.rootMessageId });
};

/** How many threads in a channel or DM hold replies the viewer has not opened since this page loaded. */
export const useThreadReplyCount = (): ((source: ThreadInboxSource, contextId: string) => number) => {
  const contexts = useThreadInboxStore((state) => state.contexts);
  return (source, contextId) => Object.keys(contexts[`${source}:${contextId}`]?.byRoot ?? {}).length;
};

/**
 * The viewer's unread totals from /api/sidebar/badges, refetched on inbox events and notifications.
 * Mounted on every stage, so it also notes thread replies that arrive while Messages is closed.
 */
export const useUnreadBadges = () => {
  const { data, error, isLoading, mutate } = useSWR<SidebarBadges>(messagePaths.badges);
  // A count missing from an answer could not be read: the last one stays.
  const last = useRef<SidebarBadges | undefined>(undefined);
  const badges = useMemo(() => (data ? { ...last.current, ...data } : undefined), [data]);
  useEffect(() => {
    last.current = badges;
  }, [badges]);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const refresh = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void mutate();
    }, BADGES_DEBOUNCE_MS);
  };

  useSocketEvent('inbox:channel_updated', refresh);
  useSocketEvent('inbox:dm_updated', refresh);
  useSocketEvent('inbox:read_status_changed', refresh);
  useSocketEvent('inbox:thread_updated', (payload: unknown) => {
    noteThreadReply(payload);
    refresh();
  });
  useSocketEvent('notification:new', refresh);
  useRefetchOnReconnect(data, mutate);

  return { badges, error: error as unknown, isLoading };
};

/** Everything the Messages section reads for a drive. */
export const useMessages = (driveId: string | null) => {
  const channels = useDriveChannels(driveId);
  const direct = useDirectThreads();
  const unread = useUnreadBadges();
  return {
    channels: channels.channels,
    threads: direct.threads,
    badges: unread.badges,
    error: channels.error ?? direct.error ?? unread.error,
    isLoading: channels.isLoading || direct.isLoading || unread.isLoading,
  };
};
