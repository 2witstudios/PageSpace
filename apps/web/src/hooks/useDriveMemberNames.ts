'use client';

import { useMemo } from 'react';
import useSWR from 'swr';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';

interface MemberRow {
  userId: string;
  user: { name: string | null } | null;
  profile: { displayName: string | null } | null;
}

interface MembersResponse {
  members?: MemberRow[];
}

class MembersError extends Error {
  constructor(readonly status: number) {
    super(`Failed to fetch members: ${status}`);
  }
}

const fetcher = async (url: string): Promise<MembersResponse> => {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new MembersError(response.status);
  return response.json();
};

/**
 * Display names of a drive's members by user id (GET /api/drives/[driveId]/members), so the
 * automation surfaces can say whom a workflow spends as (D-OW-34) without a second source of names.
 * The response is cached as the route sent it: other screens read the same SWR key.
 */
export function useDriveMemberNames(driveId: string | null): Record<string, string> {
  const { data } = useSWR<MembersResponse>(driveId ? `/api/drives/${encodeURIComponent(driveId)}/members` : null, fetcher, {
    revalidateOnFocus: false,
    // Someone who may not read the list is not asked again and again; a brief server failure is retried.
    shouldRetryOnError: (error) => !(error instanceof MembersError && error.status < 500),
  });
  return useMemo(() => {
    const names: Record<string, string> = {};
    for (const m of data?.members ?? []) {
      const name = m.profile?.displayName || m.user?.name;
      if (name) names[m.userId] = name;
    }
    return names;
  }, [data]);
}
