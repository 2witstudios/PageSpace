'use client';

import useSWR from 'swr';
import type { Drive } from '@/imago/retained/hooks/useDrive';
import { useMyOrganizations } from '@/imago/retained/hooks/useMyOrganizations';
import { driveJoinRequestsKey, orgFetcher, type DriveJoinRequestView } from '@/imago/retained/lib/orgs/org-api';
import { mayAnswerJoinRequests } from '@/imago/retained/lib/orgs/org-drives';

const NONE: readonly DriveJoinRequestView[] = [];

/**
 * A Restricted org drive's pending join requests, for whoever answers them (DRV-6): its lead and the
 * org's Owner and Admins. For anyone else nothing is fetched and the list is empty. The Members pane
 * counts them and the Members screen answers them from this one read.
 */
export function useDriveJoinRequests(drive: Pick<Drive, 'id' | 'orgId' | 'orgVisibility' | 'isOwned'> | undefined): {
  readonly requests: readonly DriveJoinRequestView[];
  readonly revalidate: () => void;
} {
  const { orgById } = useMyOrganizations();
  const answers = drive !== undefined && mayAnswerJoinRequests(drive, orgById(drive.orgId)?.role);
  const { data, mutate } = useSWR<{ requests: DriveJoinRequestView[] }>(answers ? driveJoinRequestsKey(drive.id) : null, orgFetcher, { revalidateOnFocus: true });
  return { requests: answers ? (data?.requests ?? NONE) : NONE, revalidate: () => void mutate() };
}
