'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from '@/imago/retained-adapters/navigation';
import { Button } from '@/imago/retained/components/ui/button';
import { UserPlus } from 'lucide-react';
import { MemberRow } from './MemberRow';
import { AgentMemberRow, type AgentMember } from './AgentMemberRow';
import { InviteAgentDialog } from './InviteAgentDialog';
import { AppMemberRow, type AppMember } from './AppMemberRow';
import { PendingInvitesSection } from './PendingInvitesSection';
import { DriveShareLinkSection } from './DriveShareLinkSection';
import type { PendingInvite } from './PendingInviteRow';
import { toast } from 'sonner';
import { useSocket } from '@/imago/retained/hooks/useSocket';
import { del, fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { isHomeDrive } from '@pagespace/lib/services/drive-guards';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { useMyOrganizations } from '@/imago/retained/hooks/useMyOrganizations';
import { LAPSED_LOOSEN_NOTE, useOrgLapsed } from '@/imago/retained/hooks/useOrgLapsed';
import { MemberSourceLegend, PageLinkGuestsSection, type PageLinkGuest } from './PageLinkGuestsSection';
import { partitionMembers } from '@/imago/ui/tools/members/members-roster';

interface DriveMember {
  source?: 'invite' | 'org' | 'lead';
  isGuest?: boolean;
  id: string;
  userId: string;
  role: string;
  invitedAt: string;
  acceptedAt: string | null;
  user: {
    id: string;
    email: string;
    name?: string;
  };
  profile?: {
    username?: string;
    displayName?: string;
    avatarUrl?: string;
  };
  customRole?: {
    id: string;
    name: string;
    color?: string | null;
  } | null;
  permissionCounts: {
    view: number;
    edit: number;
    share: number;
  };
}

interface DriveMembersProps {
  driveId: string;
  driveKind?: string | null;
  /** Changes when the members should be read again without an event to say so. */
  refreshKey?: number;
}

interface DriveMemberSocketEvent {
  driveId: string;
  userId?: string;
  operation?: string;
}

interface DriveRole {
  id: string;
  name: string;
  color?: string | null;
}

const DRIVE_MEMBER_EVENTS = [
  'drive:member_added',
  'drive:member_removed',
  'drive:member_role_changed',
] as const;

export function DriveMembers({ driveId, driveKind, refreshKey }: DriveMembersProps) {
  const isHome = isHomeDrive({ kind: driveKind });
  const driveOrgId = useDriveStore(state => state.drives.find(drive => drive.id === driveId)?.orgId ?? null);
  const lapsed = useOrgLapsed(driveOrgId);
  const { orgById } = useMyOrganizations();
  const orgLabels = driveOrgId !== null;
  const orgName = orgById(driveOrgId)?.name ?? null;
  const [pageLinkGuests, setPageLinkGuests] = useState<PageLinkGuest[]>([]);
  const [members, setMembers] = useState<DriveMember[]>([]);
  const [agentMembers, setAgentMembers] = useState<AgentMember[]>([]);
  const [appMembers, setAppMembers] = useState<AppMember[]>([]);
  const [driveRoles, setDriveRoles] = useState<DriveRole[]>([]);
  const [pendingInvites, setPendingInvites] = useState<PendingInvite[]>([]);
  const [currentUserRole, setCurrentUserRole] = useState<'OWNER' | 'ADMIN' | 'MEMBER'>('MEMBER');
  const [loading, setLoading] = useState(true);
  const [inviteAgentOpen, setInviteAgentOpen] = useState(false);
  const router = useRouter();
  const socket = useSocket();
  // Sequence guard: socket events can fire fetchMembers while a prior fetch is
  // in flight. Only the latest request commits state to avoid a stale response
  // overwriting a newer one.
  const requestSeqRef = useRef(0);

  const fetchMembers = useCallback(async () => {
    const currentSeq = ++requestSeqRef.current;
    try {
      const [membersRes, agentMembersRes, appMembersRes, rolesRes] = await Promise.all([
        fetchWithAuth(`/api/drives/${driveId}/members`),
        fetchWithAuth(`/api/drives/${driveId}/agents/members`),
        fetchWithAuth(`/api/drives/${driveId}/apps/members`),
        fetchWithAuth(`/api/drives/${driveId}/roles`),
      ]);
      if (!membersRes.ok) throw new Error('Failed to fetch members');
      const data = await membersRes.json();
      if (currentSeq !== requestSeqRef.current) return;
      setMembers(data.members);
      setPageLinkGuests(data.guests ?? []);
      setPendingInvites(data.pendingInvites ?? []);
      setCurrentUserRole(data.currentUserRole || 'MEMBER');

      if (agentMembersRes.ok) {
        const agentData = await agentMembersRes.json();
        setAgentMembers(agentData.agentMembers ?? []);
      }
      if (appMembersRes.ok) {
        const appData = await appMembersRes.json();
        setAppMembers(appData.appMembers ?? []);
      }
      if (rolesRes.ok) {
        const rolesData = await rolesRes.json();
        setDriveRoles(rolesData.roles ?? []);
      }
    } catch (error) {
      if (currentSeq !== requestSeqRef.current) return;
      console.error('Error fetching members:', error);
      toast.error('Failed to load drive members');
    } finally {
      if (currentSeq === requestSeqRef.current) setLoading(false);
    }
  }, [driveId]);

  useEffect(() => {
    fetchMembers();
  }, [fetchMembers, refreshKey]);

  useEffect(() => {
    if (!socket) return;

    const handler = (event: DriveMemberSocketEvent) => {
      if (event?.driveId !== driveId) return;
      fetchMembers();
    };

    DRIVE_MEMBER_EVENTS.forEach((eventName) => {
      socket.on(eventName, handler);
    });

    return () => {
      DRIVE_MEMBER_EVENTS.forEach((eventName) => {
        socket.off(eventName, handler);
      });
    };
  }, [socket, driveId, fetchMembers]);

  const handleRemoveMember = async (userId: string) => {
    if (!confirm('Are you sure you want to remove this member?')) return;

    try {
      await del(`/api/drives/${driveId}/members/${userId}`);

      setMembers((prev) => prev.filter((m) => m.userId !== userId));

      toast.success('Member removed successfully');
    } catch (error) {
      console.error('Error removing member:', error);
      toast.error('Failed to remove member');
    }
  };

  const handleAgentRoleChange = (agentPageId: string, updated: Partial<AgentMember>) => {
    setAgentMembers((prev) =>
      prev.map((a) => (a.agentPageId === agentPageId ? { ...a, ...updated } : a)),
    );
  };

  const handleRemoveAgent = (agentPageId: string) => {
    setAgentMembers((prev) => prev.filter((a) => a.agentPageId !== agentPageId));
    toast.success('Agent member removed successfully');
  };

  const handleAppRoleChange = (tokenId: string, updated: Partial<AppMember>) => {
    setAppMembers((prev) =>
      prev.map((a) => (a.tokenId === tokenId ? { ...a, ...updated } : a)),
    );
  };

  const handleRemoveApp = (tokenId: string) => {
    setAppMembers((prev) => prev.filter((a) => a.tokenId !== tokenId));
    toast.success('App member removed successfully');
  };

  const handleRevokeInvite = async (inviteId: string) => {
    try {
      await del(`/api/drives/${driveId}/pending-invites/${inviteId}`);
      setPendingInvites((prev) => prev.filter((inv) => inv.id !== inviteId));
      toast.success('The invitation link no longer works.');
    } catch (error) {
      console.error('Error revoking invite:', error);
      toast.error('Failed to revoke invitation');
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-8">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900" />
      </div>
    );
  }

  const { people, guests } = partitionMembers(members);
  const canManage = !isHome && (currentUserRole === 'OWNER' || currentUserRole === 'ADMIN');

  return (
    <div className="space-y-8">
      {isHome && (
        <p className="text-sm text-muted-foreground">
          Home is your private drive and can&apos;t be shared.
        </p>
      )}

      {canManage && (
        <div className="flex justify-end">
          <Button onClick={() => router.push(`/dashboard/${driveId}/members/invite`)} disabled={lapsed}>
            <UserPlus className="w-4 h-4 mr-2" />
            Invite
          </Button>
        </div>
      )}

      {canManage && (
        <section id="links" aria-label="Invite links">
          <DriveShareLinkSection driveId={driveId} lapsed={lapsed} />
        </section>
      )}

      {lapsed && canManage && <p className="text-xs text-muted-foreground" data-testid="lapsed-loosen-note">Inviting, new invite links and new agents are paused. {LAPSED_LOOSEN_NOTE}</p>}

      <section id="people" aria-label="People" className="space-y-3">
        <MembersSectionHeading title="People" count={people.length} />
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-200 dark:divide-gray-700">
          {people.length === 0 ? (
            <div className="p-8 text-center text-gray-500 dark:text-gray-400">
              No members yet. Invite someone to collaborate!
            </div>
          ) : (
            people.map((member) => (
              <MemberRow
                key={member.id}
                member={member}
                driveId={driveId}
                orgLabels={orgLabels}
                currentUserRole={currentUserRole}
                onRemove={() => handleRemoveMember(member.userId)}
              />
            ))
          )}
        </div>
      </section>

      {orgLabels && members.length > 0 && <MemberSourceLegend orgName={orgName} />}

      {canManage && (
        <section id="page-link-guests" aria-label="Page-link guests" className="space-y-3">
          <MembersSectionHeading
            title="Page-link guests"
            count={guests.length + pageLinkGuests.length}
            detail="People who joined a single page through a share link appear here. Only the drive lead and admins see this list."
          />
          <PageLinkGuestsSection guests={pageLinkGuests} orgName={orgName} onChanged={() => void fetchMembers()} showHeader={false} />
          {guests.length > 0 && (
            <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-200 dark:divide-gray-700">
              {guests.map((member) => (
                <MemberRow
                  key={member.id}
                  member={member}
                  driveId={driveId}
                  currentUserRole={currentUserRole}
                  onRemove={() => handleRemoveMember(member.userId)}
                />
              ))}
            </div>
          )}
        </section>
      )}

      <section id="agents" aria-label="Agents" className="space-y-3">
        <div className="flex items-start justify-between gap-2">
          <MembersSectionHeading title="Agents" count={agentMembers.length} detail="AI Chat pages acting with a role" />
          {canManage && (
            <Button variant="outline" size="sm" onClick={() => setInviteAgentOpen(true)} disabled={lapsed}>
              <UserPlus className="h-4 w-4 mr-2" />
              Invite Agent
            </Button>
          )}
        </div>
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-200 dark:divide-gray-700">
          {agentMembers.length === 0 ? (
            <div className="p-6 text-center text-gray-500 dark:text-gray-400 text-sm">
              No agents added. Agents can be given drive access to read and write pages.
            </div>
          ) : (
            agentMembers.map((agent) => (
              <AgentMemberRow
                key={agent.id}
                agent={agent}
                driveId={driveId}
                currentUserRole={currentUserRole}
                driveRoles={driveRoles}
                onRoleChange={handleAgentRoleChange}
                onRemove={handleRemoveAgent}
              />
            ))
          )}
        </div>
      </section>

      <section id="apps" aria-label="Apps" className="space-y-3">
        <MembersSectionHeading title="Apps" count={appMembers.length} detail="API tokens scoped to this drive" />
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-200 dark:divide-gray-700">
          {appMembers.length === 0 ? (
            <div className="p-6 text-center text-gray-500 dark:text-gray-400 text-sm">
              No apps added. MCP keys can be given drive access to read and write pages.
            </div>
          ) : (
            appMembers.map((app) => (
              <AppMemberRow
                key={app.id}
                app={app}
                driveId={driveId}
                currentUserRole={currentUserRole}
                driveRoles={driveRoles}
                onRoleChange={handleAppRoleChange}
                onRemove={handleRemoveApp}
              />
            ))
          )}
        </div>
      </section>

      <PendingInvitesSection
        invites={pendingInvites}
        currentUserRole={currentUserRole}
        onRevoke={handleRevokeInvite}
      />

      <InviteAgentDialog
        driveId={driveId}
        open={inviteAgentOpen}
        onOpenChange={setInviteAgentOpen}
        existingAgentPageIds={agentMembers.map((a) => a.agentPageId)}
        onInvited={fetchMembers}
      />
    </div>
  );
}

/** A Members section's heading: its name, its live count, and a line of what it holds. */
function MembersSectionHeading({ title, count, detail }: { title: string; count: number; detail?: string }) {
  return (
    <div>
      <h2 className="text-base font-semibold flex items-baseline gap-2">
        {title}
        <span className="font-mono text-sm font-normal tabular-nums text-gray-500 dark:text-gray-400">{count}</span>
      </h2>
      {detail && <p className="text-sm text-gray-600 dark:text-gray-400">{detail}</p>}
    </div>
  );
}
