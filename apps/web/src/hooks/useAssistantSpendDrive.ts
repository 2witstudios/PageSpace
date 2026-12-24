'use client';

import useSWR from 'swr';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';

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
  if (!response.ok) throw new Error(`Failed to fetch: ${response.status}`);
  return response.json();
};

/**
 * The drive a message to the global assistant spends in from here, as the server resolves it for the message itself:
 * a channel counts as its drive, and a drive the assistant is kept out of as none. While `isResolving`, no source is
 * known yet, so none should be named or spent.
 */
export function useAssistantSpendDrive(contextRef: ContextRef | null): { driveId: string | null; isResolving: boolean } {
  const key = assistantLocationKey(contextRef);
  const { data } = useSWR(key, fetcher);
  return { driveId: data?.driveId ?? null, isResolving: key !== null && data === undefined };
}
