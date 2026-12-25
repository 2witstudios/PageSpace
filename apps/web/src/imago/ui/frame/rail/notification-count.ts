'use client';

import { useEffect, useRef } from 'react';
import useSWR from 'swr';
import { useSocketEvent } from '@/imago/realtime/realtime-provider';

/** apps/web's unread-notification count, the bell's badge (CANON: "3" on every board). */
export const NOTIFICATION_COUNT = '/api/notifications?countOnly=true';

/** The count from `{ count }`, or 0 for anything that is not one. */
export const notificationCount = (body: unknown): number => {
  if (typeof body !== 'object' || body === null) return 0;
  const { count } = body as { readonly count?: unknown };
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0;
};

/**
 * Refetches the count once it has loaded whenever the socket connects, since the
 * notification:new events it missed while down are gone (use-messages's reconnect hook).
 */
const useRefetchOnReconnect = (data: unknown, mutate: () => Promise<unknown>) => {
  const loaded = useRef(data);
  useEffect(() => {
    loaded.current = data;
  });
  useSocketEvent('connect', () => {
    if (loaded.current !== undefined) void mutate();
  });
};

/**
 * The bell's unread count, refetched whenever a notification arrives or the socket
 * reconnects (realtime emits only notification:new; marking read refreshes it from the
 * notifications popover, phase 9).
 */
export const useNotificationCount = (): number => useNotificationCountState().count;

/**
 * The same count, with whether it has loaded (the app-icon badge must not write the default 0
 * before it has) and a refetch that resolves with the fresh count, or null when none has ever loaded.
 */
export const useNotificationCountState = (): {
  readonly count: number;
  readonly loaded: boolean;
  readonly refresh: () => Promise<number | null>;
} => {
  const { data, mutate } = useSWR<unknown>(NOTIFICATION_COUNT);
  useSocketEvent('notification:new', () => void mutate());
  useRefetchOnReconnect(data, mutate);
  const refresh = async () => {
    const fresh = await mutate();
    return fresh === undefined ? null : notificationCount(fresh);
  };
  return { count: notificationCount(data), loaded: data !== undefined, refresh };
};
