'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Avatar, AvatarFallback, AvatarImage } from '@/imago/retained/components/ui/avatar';
import { Button } from '@/imago/retained/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/imago/retained/components/ui/card';
import { useOrgLapsed, LAPSED_LOOSEN_NOTE } from '@/imago/retained/hooks/useOrgLapsed';
import { answerDriveJoinRequest, type DriveJoinRequestView } from '@/imago/retained/lib/orgs/org-api';
import { orgErrorMessage } from '@/imago/retained/lib/orgs/org-error-copy';
import { useDriveJoinRequests, type JoinRequestDrive } from './useDriveJoinRequests';

/**
 * Join requests on a Restricted org drive (DRV-6), for whoever answers them: the drive lead and
 * the org Owner and Admins. Nothing renders, and nothing is fetched, for anyone else. Approving
 * admits the person through the org membership sync (their sidebar updates live); while the org is
 * unpaid approving is paused and declining still works (D-OW-33).
 *
 * `viewerId` leaves out the viewer's own request, which somebody else must answer. `onAdmitted` runs
 * after an approval: the server tells only the person admitted, not the approver's open lists.
 */
export function DriveJoinRequests({ drive, viewerId, onAdmitted }: {
  drive: JoinRequestDrive & { name: string };
  viewerId?: string;
  onAdmitted?: () => void;
}) {
  const lapsed = useOrgLapsed(drive.orgId);
  const { requests: pending, error, revalidate } = useDriveJoinRequests(drive);
  const requests = pending.filter((request) => request.userId !== viewerId);
  const [busy, setBusy] = useState<string | null>(null);
  if (error !== undefined) {
    return (
      <div role="alert" className="mb-6 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span>{orgErrorMessage(error, `The join requests for ${drive.name} could not be loaded.`)}</span>
        <Button size="sm" variant="ghost" onClick={() => void revalidate()}>Try again</Button>
      </div>
    );
  }
  if (requests.length === 0) return null;

  const answer = async (request: DriveJoinRequestView, decision: 'approve' | 'deny') => {
    setBusy(request.id);
    const who = request.name ?? request.email;
    try {
      await answerDriveJoinRequest(drive.id, request.id, decision);
      toast.success(decision === 'approve' ? `${who} joined ${drive.name}` : `Declined ${who}'s request`);
      if (decision === 'approve') onAdmitted?.();
    } catch (error) {
      toast.error(orgErrorMessage(error, 'The request could not be answered.'));
    } finally {
      // After a refusal too: somebody else may have answered it first.
      await revalidate();
      setBusy(null);
    }
  };

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle>Join requests</CardTitle>
        <CardDescription>
          People in the organization asking to join {drive.name}. Approving makes them a member with the drive&rsquo;s default role.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {lapsed ? <p className="text-xs text-muted-foreground">{LAPSED_LOOSEN_NOTE}</p> : null}
        <ul className="divide-y rounded-lg border">
          {requests.map((r) => {
            const who = r.name ?? r.email;
            return (
              <li key={r.id} className="flex flex-wrap items-center gap-3 px-3.5 py-3">
                <Avatar className="h-8 w-8">
                  {r.image ? <AvatarImage src={r.image} alt="" /> : null}
                  <AvatarFallback>{who.slice(0, 1).toUpperCase()}</AvatarFallback>
                </Avatar>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium">{who}</span>
                  {r.message ? <span className="line-clamp-2 text-xs text-muted-foreground">&ldquo;{r.message}&rdquo;</span> : <span className="truncate text-xs text-muted-foreground">{r.email}</span>}
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="ghost" onClick={() => void answer(r, 'deny')} disabled={busy !== null} aria-label={`Decline ${who}`}>
                    Decline
                  </Button>
                  <Button size="sm" onClick={() => void answer(r, 'approve')} disabled={busy !== null || lapsed} aria-label={`Approve ${who}`}>
                    Approve
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
