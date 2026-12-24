'use client';

/**
 * Org data for the org surfaces (UI-1, UI-2, UI-7).
 */
import { useEffect, useRef } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import type { OrgChangedPayload } from '@pagespace/lib/realtime/org-wallet-events';
import { useSocketStore } from '@/stores/useSocketStore';
import { useEditingStore } from '@/stores/useEditingStore';
import {
  orgFetcher,
  orgKeys,
  type OrgDetail,
  type OrgSummary,
} from '@/lib/orgs/org-api';
import { orgChangeRefreshes } from '@/lib/orgs/org-realtime';
import { useMyOrganizations } from './useMyOrganizations';

const SWR_OPTIONS = { revalidateOnFocus: false, isPaused: () => useEditingStore.getState().isAnyEditing() };

/** My organizations for the org surfaces: the same GET /api/orgs cache entry the picker reads (useMyOrganizations). */
export function useMyOrgs(): { orgs: OrgSummary[] | undefined; error: unknown; isLoading: boolean; mutate: () => Promise<unknown> } {
  const { loaded, error, isLoading, refresh } = useMyOrganizations();
  return { orgs: loaded, error, isLoading: isLoading, mutate: refresh };
}

export function useOrg(orgId: string | undefined) {
  const { data, error, isLoading, mutate } = useSWR<OrgDetail>(
    orgId ? orgKeys.detail(orgId) : null,
    orgFetcher,
    SWR_OPTIONS,
  );
  return { org: data, error, isLoading: !!orgId && isLoading, mutate };
}

/**
 * X-4: refetch org projections when `org:changed` arrives on the viewer's notifications room. While
 * someone is editing, the refresh is deferred (not dropped) until editing ends, so a form being
 * typed into is never clobbered.
 */
export function useOrgRealtime(viewedOrgId?: string) {
  const connect = useSocketStore((state) => state.connect);
  const socket = useSocketStore((state) => state.socket);
  const { mutate } = useSWRConfig();
  const deferred = useRef<OrgChangedPayload[]>([]);

  useEffect(() => {
    connect();
  }, [connect]);

  useEffect(() => {
    if (!socket) return;
    const refresh = (payload: OrgChangedPayload) => void mutate(orgChangeRefreshes(payload, viewedOrgId));
    const onChanged = (payload: OrgChangedPayload) => {
      if (useEditingStore.getState().isAnyEditing()) {
        deferred.current.push(payload);
        return;
      }
      refresh(payload);
    };
    const unsubscribe = useEditingStore.subscribe((state) => {
      if (deferred.current.length === 0 || state.isAnyEditing()) return;
      const pending = deferred.current;
      deferred.current = [];
      pending.forEach(refresh);
    });
    socket.on('org:changed', onChanged);
    return () => {
      socket.off('org:changed', onChanged);
      unsubscribe();
    };
  }, [socket, mutate, viewedOrgId]);
}
