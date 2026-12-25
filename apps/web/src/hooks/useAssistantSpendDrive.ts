'use client';

import { useEffect } from 'react';
import type { Socket } from 'socket.io-client';
import useSWR from 'swr';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { notePageOutdated, useIsPageOutdated } from '@/lib/ai/shared/page-outdated';
import { SPEND_PREFERENCES_EVENT } from './useConversationSpend';

const LOCATION_PATH = '/api/ai/global/location';

export const isAssistantLocationKey = (key: unknown): boolean => typeof key === 'string' && key.startsWith(`${LOCATION_PATH}?`);

/** Null for a place that names no page or drive: there is nothing to ask then. */
export function assistantLocationKey(contextRef: ContextRef | null): string | null {
  if (!contextRef) return null;
  const { routeType, pageId, driveId } = contextRef;
  if (routeType === 'drive' ? !driveId : (routeType !== 'page' && routeType !== 'channel') || !pageId) return null;
  return `${LOCATION_PATH}?${new URLSearchParams({ routeType, ...(pageId && { pageId }), ...(driveId && { driveId }) })}`;
}

const fetcher = async (url: string): Promise<{ driveId: string | null }> => {
  const response = await fetchWithAuth(url);
  if (!response.ok) {
    notePageOutdated(response.status);
    throw new Error(`Failed to fetch: ${response.status}`);
  }
  return response.json();
};

export interface AssistantSpendDrive {
  driveId: string | null;
  /** The drive is not known, or no longer certain: no source should be named or spent until it is. */
  isResolving: boolean;
  /** Set only when the read failed: asks again. */
  retry?: () => void;
  /** This page is outdated, so the drive stays unknown until it is reloaded. */
  isOutdated?: true;
}

/**
 * The drive a message to the global assistant spends in from here, as the server resolves it for the message itself:
 * a channel counts as its drive, and a drive the assistant is kept out of as none.
 * `socket` is the caller's own connection: only that one hears a change made in
 * another window.
 */
export function useAssistantSpendDrive(contextRef: ContextRef | null, socket: Pick<Socket, 'on' | 'off'> | null): AssistantSpendDrive {
  const key = assistantLocationKey(contextRef);
  const isPageOutdated = useIsPageOutdated();
  const { data, error, isValidating, mutate } = useSWR(key, fetcher, { revalidateOnFocus: false });

  // The person let the assistant into a drive, or kept it out, in any of their windows.
  useEffect(() => {
    if (!socket || !key) return;
    const reread = () => void mutate();
    socket.on(SPEND_PREFERENCES_EVENT, reread);
    return () => { socket.off(SPEND_PREFERENCES_EVENT, reread); };
  }, [socket, key, mutate]);

  if (key === null) return { driveId: null, isResolving: false };
  // Asking again cannot help, and an answer from before may no longer hold.
  if (isPageOutdated) return { driveId: null, isResolving: true, isOutdated: true };
  if (error && !isValidating) return { driveId: null, isResolving: true, retry: () => void mutate() };
  // SWR keeps the last answer while it reads again; it must not authorize a message meanwhile.
  if (error || isValidating || !data) return { driveId: null, isResolving: true };
  return { driveId: data.driveId, isResolving: false };
}
