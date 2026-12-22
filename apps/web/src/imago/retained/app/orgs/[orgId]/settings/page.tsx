'use client';

import Link from '@/imago/retained-adapters/link';
import { useState } from 'react';
import { useParams, useRouter } from '@/imago/retained-adapters/navigation';
import { Skeleton } from '@/imago/retained/components/ui/skeleton';
import { useBillingVisibility } from '@/imago/retained/hooks/useBillingVisibility';
import { useMyOrgs, useOrg, useOrgHubCounts, useOrgRealtime, useOrgSeats } from '@/imago/retained/hooks/useOrgs';
import { OrgPageContainer, OrgPageHeader } from '@/imago/retained/components/orgs/OrgPageHeader';
import { OrgMark } from '@/imago/retained/components/orgs/OrgMark';
import { OrgBadge, OrgRoleBadge } from '@/imago/retained/components/orgs/OrgBadge';
import { LeaveOrgDialog } from '@/imago/retained/components/orgs/LeaveOrgDialog';
import { PendingSetupCard } from '@/imago/retained/components/orgs/PendingSetupCard';
import { ORG_HUB_ICONS } from '@/imago/retained/components/orgs/org-hub-icons';
import { SettingsRow } from '@/imago/retained/app/settings/SettingsRow';
import { orgHubSections, type OrgHubRow } from '@/imago/retained/lib/orgs/org-hub';
import { orgErrorMessage } from '@/imago/retained/lib/orgs/org-error-copy';
import { formatOrgShortDate } from '@/imago/retained/lib/orgs/org-format';
import { orgRoleAtLeast } from '@pagespace/lib/organizations/org-roles';

function HubRow({ row, index, onAction }: { row: OrgHubRow; index: number; onAction: (action: 'leave') => void }) {
  // UI-1: the shared SettingsRow, so the hub keeps the hover contrast settings-row.test pins.
  const body = (
    <SettingsRow
      item={{ title: row.title, description: row.description, icon: ORG_HUB_ICONS[row.icon], available: row.available }}
      index={index}
      badge={row.badge ? <OrgBadge tone={row.icon === 'guests' || row.icon === 'automation' ? 'restricted' : 'outline'}>{row.badge}</OrgBadge> : undefined}
      chevron={Boolean(row.href)}
      destructive={row.action === 'leave'}
    />
  );
  if (!row.available) return <div aria-disabled="true">{body}</div>;
  if (row.action) {
    return (
      <button type="button" className="block w-full" onClick={() => onAction(row.action as 'leave')}>
        {body}
      </button>
    );
  }
  return <Link href={row.href ?? '#'}>{body}</Link>;
}

export default function OrgSettingsPage() {
  const params = useParams();
  const router = useRouter();
  const orgId = params.orgId as string;
  const { showBilling } = useBillingVisibility();
  const { org, isLoading, error, mutate: refreshOrg } = useOrg(orgId);
  const { mutate: refreshMyOrgs } = useMyOrgs();
  const role = org?.viewer.role;
  const hubCounts = useOrgHubCounts(orgId, role);
  const seats = useOrgSeats(orgId, role, showBilling).data?.seats;
  // SEAT-3: pending invitations come from the server's seat count wherever seats are loaded (one source).
  const counts = { ...hubCounts, pendingInvites: seats?.pendingInvites ?? hubCounts.pendingInvites };
  const [leaveOpen, setLeaveOpen] = useState(false);
  useOrgRealtime(orgId);

  if (isLoading) {
    return (
      <OrgPageContainer>
        <Skeleton className="mb-2 h-8 w-48" />
        <Skeleton className="mb-8 h-4 w-64" />
        <Skeleton className="h-64 w-full" />
      </OrgPageContainer>
    );
  }

  if (!org || !role) {
    return (
      <OrgPageContainer>
        <OrgPageHeader backHref="/dashboard" backLabel="Back to Dashboard" title="Organization Settings" />
        <p className="text-muted-foreground">{orgErrorMessage(error, 'This organization could not be loaded.')}</p>
      </OrgPageContainer>
    );
  }

  const { name, slug, avatarUrl } = org.organization;
  const renewal = formatOrgShortDate(seats?.currentPeriodEnd);
  const sections = orgHubSections({
    orgId,
    orgName: name,
    role,
    counts,
    billingEnabled: showBilling,
    renewalLabel: renewal ? `Renews ${renewal}` : undefined,
  });
  const planLine = showBilling && seats && orgRoleAtLeast(role, 'ADMIN') ? `Business plan · ${seats.members} of ${seats.purchased} seats` : null;

  return (
    <OrgPageContainer>
      <OrgPageHeader backHref="/dashboard" backLabel="Back to Dashboard" title="Organization Settings" description={`Configure ${name}`} />
      <div className="-mt-4 mb-8 flex items-center gap-3">
        <OrgMark name={name} avatarUrl={avatarUrl} size="lg" decorative />
        <div className="flex min-w-0 flex-col gap-1">
          <div className="truncate text-base font-semibold">{name}</div>
          <div className="truncate text-xs text-muted-foreground">{[slug, planLine].filter(Boolean).join(' · ')}</div>
        </div>
        <span className="ml-auto">
          <OrgRoleBadge role={role} />
        </span>
      </div>

      {orgRoleAtLeast(role, 'ADMIN') ? <PendingSetupCard orgId={orgId} orgName={name} notice={org.billingNotice} onDone={() => void refreshOrg()} /> : null}

      <div className="space-y-8">
        {sections.map((section) => (
          <section key={section.title}>
            <h2 className="mb-2 px-1 text-sm font-medium text-muted-foreground">{section.title}</h2>
            <div className="overflow-hidden rounded-lg border bg-card">
              {section.rows.map((row, index) => (
                <HubRow key={row.title} row={row} index={index} onAction={() => setLeaveOpen(true)} />
              ))}
            </div>
          </section>
        ))}
      </div>

      <LeaveOrgDialog
        orgId={orgId}
        orgName={name}
        open={leaveOpen}
        onOpenChange={setLeaveOpen}
        onLeft={() => {
          void refreshMyOrgs();
          router.push('/dashboard');
        }}
      />
    </OrgPageContainer>
  );
}
