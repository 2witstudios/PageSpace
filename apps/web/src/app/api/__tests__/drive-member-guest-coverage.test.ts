/**
 * Drive Member GUEST decision — Query Coverage
 *
 * A GUEST drive_members row (a redeemed page share link, 0308) is accepted but
 * is NOT a drive membership: a guest holds exactly its page_permissions grants
 * and nothing the drive hands its members. Every pre-existing reader of
 * drive_members was written when "an accepted row" meant "a member", so each one
 * had to be re-decided rather than assumed safe — a new row shape changes what
 * old code means without changing a line of it.
 *
 * This ledger records that decision per file, with the EXACT number of
 * drive_members reads in it. A new file that reads drive_members, or a new read
 * in a ledgered file, changes the count and fails here until someone decides
 * what a GUEST means at that read and writes it down.
 *
 *   excludes — the file treats a GUEST row as absent (isGuestRole / role <> 'GUEST', or the one
 *              role map on the org-wallets branch: driveMembershipRole / driveMembershipRow).
 *   upgrades — the file turns a GUEST row into a real membership (invites, drive links).
 *   neutral  — a GUEST row cannot gain anything at these reads; the reason says why.
 */

// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..', '..');
const SCAN_DIRS = [
  join(REPO_ROOT, 'apps', 'web', 'src', 'app'),
  join(REPO_ROOT, 'apps', 'web', 'src', 'lib'),
  join(REPO_ROOT, 'apps', 'web', 'src', 'services'),
  join(REPO_ROOT, 'apps', 'realtime', 'src'),
  join(REPO_ROOT, 'apps', 'processor', 'src'),
  join(REPO_ROOT, 'packages', 'lib', 'src'),
];

const ORM_READ_SITE = /(?:\.from|\.(?:left|inner|right|full)Join)\(\s*driveMembers\b|\bquery\.driveMembers\.find(?:First|Many)\(/g;
const SQL_READ_SITE = /\b(?:JOIN|FROM)\s+drive_members\b/g;
// A file handles GUEST when it names it, or reads rows through the one role map
// (permissions/drive-member-role.ts), which classifies GUEST as no membership.
const GUEST_MENTION = /isGuestRole\(|holdsAcceptedGuestRow\(|'GUEST'|driveMembershipRole\(|driveMembershipRow\(|DRIVE_MEMBERSHIP_ROLES/;

type Decision = 'excludes' | 'upgrades' | 'neutral';
type Entry = { reads: number; decision: Decision; reason: string };

const LEDGER = new Map<string, Entry>([
  // ── packages/lib/src ────────────────────────────────────────────────────
  ['packages/lib/src/permissions/led-drives-sharing.ts', {
    reads: 1, decision: 'excludes',
    reason: "listLedDrivesWithSharing (for parkUserSites) asks whether an org drive has members other than the suspended owner, to decide whether its sites are the owner's alone to lose. A GUEST row is not a member (role <> 'GUEST', alongside the acceptedAt gate), so a drive whose only other row is a guest is still parked.",
  }],
  ['packages/lib/src/permissions/permissions.ts', {
    reads: 6, decision: 'excludes',
    reason: 'canAnyoneViewAnyOf (who would lose access in a move into Home) gives the answer of the page-viewer join for many pages, through the same withEffectiveMembership and resolvePagePermissionRow: a GUEST row gives no custom role and no rule 4, only the person\'s own grants; in an open drive of their organization they count as the implicit member they are. resolveDriveIdsForUser (a GUEST row reaches the drive only through its page grants; the org-aware form reads the row through driveMembershipRow), both usersShareDrive reads, and the batch page-permission and page-viewer joins, which resolvePagePermissionRow decides (no custom role, no rule 4 for a GUEST) after withEffectiveMembership re-reads each row through driveMembershipRow. Every other door (rule 4, custom roles, drive-root access, isUserDriveMember, getUserDriveAccess, getUserDrivePermissions, both accessible-pages listings) goes through loadEffectiveDriveMembership, which reads a GUEST row as none.',
  }],
  ['packages/lib/src/services/drive-envs/drive-envs-store.ts', {
    reads: 1, decision: 'neutral',
    reason: "listSpriteEnvsInUserDrives builds the global assistant's CANDIDATE cloud environments; a GUEST row can make a candidate but grants nothing, because every candidate is put to the actor-aware canRunCode for its own drive (which reads a GUEST row as no edit access) before it is listed or reached.",
  }],
  ['packages/lib/src/permissions/role-holders.ts', {
    reads: 2, decision: 'neutral',
    reason: "countRoleHolders and listPeopleWithRoles read only rows with role = 'MEMBER' that have the custom role, so a GUEST row is never among them. They are asked before a role is deleted or a backup restored, and grant nothing.",
  }],
  ['packages/lib/src/permissions/lock-actor-access.ts', {
    reads: 1, decision: 'neutral',
    reason: "lockActorAccess holds the person's own row, whatever its role, until a rollback's transaction ends. It returns nothing: the permission check right after it reads a GUEST row as none.",
  }],
  ['packages/lib/src/permissions/org-lapse-guard.ts', {
    reads: 1, decision: 'neutral',
    reason: '[D-OW-33] snapshotDriveAccess compares a drive before and after a write; a GUEST row is compared as a GUEST (page grants only), so a guest made a member is a loosening and a member made a guest is not. It grants nothing.',
  }],
  ['packages/lib/src/permissions/membership-queries.ts', {
    reads: 2, decision: 'excludes',
    reason: 'holdsAcceptedGuestRow is the one read that asks for the GUEST row itself, for the callers that also admit page collaborators (the page-tree gate, the agent-binding granter). getMemberCustomRoleId now reads drive_roles, not drive_members (the always-on cutover). acceptedInvitationTo says who added a new member, to greet them there: a GUEST was shared a page, not added to the drive, so it answers null.',
  }],
  ['packages/lib/src/services/drive-member-service.ts', {
    reads: 3, decision: 'excludes',
    reason: 'The Members listing and member detail leave guests out; updateMemberRole is a writer. checkDriveAccess, member id lists, broadcast recipients, custom-role holders and isMemberOfDrive go through loadEffectiveDriveMembership / listDriveAudience, which read a GUEST row as none.',
  }],
  ['packages/lib/src/services/drive-service.ts', {
    reads: 1, decision: 'excludes',
    reason: 'listAccessibleDrivesWithOrgs (the one org-aware form since the always-on cutover) reaches a guest drive only as a page collaborator (not token-scopable, no drive-wide create), reading each row through driveMembershipRow. getDriveAccess/getDriveAccessWithDrive go through loadEffectiveDriveMembership.',
  }],
  ['packages/lib/src/services/app-shell-service.ts', {
    reads: 2, decision: 'excludes',
    reason: 'Guests are left off every roster sent to members. The per-caller lastAccessedAt read is display-only and scoped to the drive set listMemberDrives already decided (which reads a GUEST row as no membership).',
  }],
  ['packages/lib/src/repositories/account-repository.ts', {
    reads: 2, decision: 'excludes',
    reason: 'Account deletion does not count guests, so a drive shared only with guests is solo.',
  }],
  ['packages/lib/src/compliance/export/gdpr-export.ts', {
    reads: 1, decision: 'excludes',
    reason: "A guest drive is not one of the subject's drives: a listed drive has the pages the subject can open exported, and a guest is no member.",
  }],
  // ── the org-wallets resolver layer (the one role map) ─────────────────────
  ['packages/lib/src/permissions/org-drive-membership.ts', {
    reads: 5, decision: 'excludes',
    reason: 'Every read goes through driveMembershipRow / driveMembershipRole (drive-member-role.ts), which classifies GUEST as no membership: the effective membership, explicit-scope authority, accepted rows for the relationship and spend-standing loaders, org-deletion member pairs, and the join-request row state.',
  }],
  ['packages/lib/src/permissions/member-drives.ts', {
    reads: 3, decision: 'excludes',
    reason: 'listMemberDrivesOf, getAdministeredDriveIdsOf and memberOfAnyDriveCondition read rows through driveMembershipRole or restrict to DRIVE_MEMBERSHIP_ROLES, so a GUEST drive is no member drive (commands, activity, discovery, pulse, visibility all use it).',
  }],
  ['packages/lib/src/permissions/drive-audience.ts', {
    reads: 1, decision: 'excludes',
    reason: 'A drive\'s audience (recipients, member ids, custom-role holders, isMemberOfDrive) reads each row through driveMembershipRow: a GUEST is never in it.',
  }],
  ['packages/lib/src/permissions/guest-holds.ts', {
    reads: 4, decision: 'excludes',
    reason: 'memberOutsiders and takeOutsider exist to FIND GUEST and outside-member rows and take them out (park or queue), so they include GUEST rows on purpose; they only remove access and grant nothing. The one read that lets access through, admitReentry\'s admitted-guest check, excludes GUEST (role <> \'GUEST\', accepted only): a page-link guest holds one page, not the drive, so a restored grant or a member upsert for them is asked like any outsider\'s. The page-move exemption in grantOutsiders (an ORM not-exists, so this ledger counts it; review #2762) excludes GUEST the same way and counts accepted rows only.',
  }],
  ['packages/lib/src/permissions/drive-member-labels.ts', {
    reads: 1, decision: 'neutral',
    reason: 'listDrivePageLinkGuests exists to LIST the GUEST rows (D-OW-24) apart from members on the Members page, for the lead and admins only; it is a display list behind the route\'s access check and grants nothing.',
  }],
  ['packages/lib/src/permissions/org-guest-footprint.ts', {
    reads: 2, decision: 'neutral',
    reason: 'isOrgGuest and listOrgPeople exist to FIND guest and outside-member rows on an org\'s drives, so they must not exclude them: isOrgGuest only withholds verified-domain auto-join (SEC-1) from a guest; listOrgPeople feeds countOrgSignInBlocked (POL-1, D-OW-45), which counts the guests a sign-in policy binds. Neither grants anything.',
  }],
  ['packages/lib/src/permissions/reachable-orgs.ts', {
    reads: 1, decision: 'neutral',
    reason: "listReachableOrgIds names every org whose content a person may hold; a GUEST holds pages of the drive, so their row counts. Its caller only withholds the skill router's model call because of it. It grants nothing.",
  }],
  ['packages/lib/src/permissions/org-read-models.ts', {
    reads: 2, decision: 'excludes',
    reason: 'Member counts exclude GUEST: memberRowsIn (drive usage, member drive counts) keeps DRIVE_MEMBERSHIP_ROLES only, because a GUEST row holds pages, not the drive (D-OW-24). The org Guests list (listOrgGuests) reads GUEST rows ON PURPOSE: it is the org admin\'s one view of every outsider with access (DRV-8), so a page-link guest is listed by source (isGuestRole: "page link", with its live page count) beside invited guests. It is a display behind the Admin+ route and grants nothing.',
  }],
  ['packages/lib/src/permissions/org-drive-directory.ts', {
    reads: 1, decision: 'excludes',
    reason: 'The org Drives directory reads each row through driveMembershipRole: a GUEST drive is not joined and stays requestable.',
  }],
  ['packages/lib/src/permissions/drive-join-request-closure.ts', {
    reads: 1, decision: 'excludes',
    reason: 'A requester holding a GUEST row is still a requester (driveMembershipRole): the row does not close their join request as already-a-member.',
  }],
  ['packages/lib/src/services/org-membership-sync.ts', {
    reads: 1, decision: 'upgrades',
    reason: 'The org sync reads rows through driveMembershipRole; admitting an org member who holds only a GUEST row upgrades that row in place, and a GUEST row is otherwise left alone.',
  }],
  // ── apps/web/src/app ────────────────────────────────────────────────────
  ['apps/web/src/app/api/drives/[driveId]/assignees/route.ts', {
    reads: 1, decision: 'excludes',
    reason: 'Guests are not assignable members of the drive.',
  }],
  ['apps/web/src/app/api/pulse/generate/route.ts', {
    reads: 1, decision: 'excludes',
    reason: 'The co-member roster sent to the model leaves guests out. The drive set itself is getMemberDriveIds (a GUEST row is no membership).',
  }],
  ['apps/web/src/app/api/pulse/cron/route.ts', {
    reads: 1, decision: 'excludes',
    reason: 'Same roster read as pulse/generate.',
  }],
  ['apps/web/src/app/api/users/messageable/route.ts', {
    reads: 2, decision: 'excludes',
    reason: "A guest does not see the drive's people as messageable, and they do not see the guest.",
  }],
  ['apps/web/src/app/api/account/drives-status/route.ts', {
    reads: 2, decision: 'excludes',
    reason: 'The member count matches accountRepository (guests excluded); the transfer-target read is ADMIN-only.',
  }],
  ['apps/web/src/app/api/drives/[driveId]/backups/[backupId]/restore/route.ts', {
    reads: 1, decision: 'neutral',
    reason: 'Restore replaces every row; a snapshotted guest is restored as a guest.',
  }],
  ['apps/web/src/app/api/admin/global-prompt/route.ts', {
    reads: 1, decision: 'neutral',
    reason: 'Platform-admin debug picker; grants nothing.',
  }],
  // ── apps/web/src/lib ────────────────────────────────────────────────────
  ['apps/web/src/lib/repositories/drive-invite-repository.ts', {
    reads: 2, decision: 'upgrades',
    reason: 'Accepting a drive invite upgrades a GUEST row in place (setWhere role = GUEST, an insert, not a counted read); any other existing row stays ALREADY_MEMBER. findExistingMember returns the raw row with its role for the pipe to decide; the pending-by-email read matches unaccepted rows only.',
  }],
  ['apps/web/src/lib/repositories/page-invite-repository.ts', {
    reads: 1, decision: 'neutral',
    reason: 'Page-invite acceptance leaves an existing row as it is when accepted. OPEN DECISION (PR body): it still CREATES a MEMBER row for a newcomer and promotes a pending row.',
  }],
  // ── apps/web/src/services ───────────────────────────────────────────────
  ['apps/web/src/services/api/drive-backup-service.ts', {
    reads: 1, decision: 'neutral',
    reason: 'Snapshot copies every row faithfully (a guest stays a guest).',
  }],
  ['apps/web/src/services/api/rollback/preview.ts', {
    reads: 1, decision: 'neutral',
    reason: 'Displays the target row\'s current values; the caller is authorized separately.',
  }],
  ['apps/web/src/services/api/rollback/rollback-executors.ts', {
    reads: 1, decision: 'neutral',
    reason: 'Collects holders of a deleted custom role to revalidate them; a guest carries no usable custom role.',
  }],
  ['apps/web/src/services/api/rollback/redo-executors.ts', {
    reads: 1, decision: 'neutral',
    reason: 'Collects holders of a deleted custom role to revalidate them; a guest carries no usable custom role.',
  }],
]);

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (entry === 'node_modules' || entry === '.next' || entry === '__tests__' || entry === 'dist') continue;
    if (/\.test\.tsx?$/.test(entry)) continue;
    if (statSync(full).isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.tsx?$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

const toRepoPath = (absolutePath: string) => absolutePath.replace(REPO_ROOT + '/', '');

function readCounts(): Map<string, { reads: number; source: string }> {
  const counts = new Map<string, { reads: number; source: string }>();
  for (const dir of SCAN_DIRS) {
    for (const file of collectSourceFiles(dir)) {
      const source = readFileSync(file, 'utf8');
      const reads = [...source.matchAll(ORM_READ_SITE)].length + [...source.matchAll(SQL_READ_SITE)].length;
      if (reads > 0) counts.set(toRepoPath(file), { reads, source });
    }
  }
  return counts;
}

describe('Drive Member GUEST decision coverage', () => {
  const counts = readCounts();

  it('scans a real tree (guards against a vacuous pass from a wrong REPO_ROOT)', () => {
    expect(counts.size).toBeGreaterThan(20);
  });

  it('every file that reads drive_members has a recorded GUEST decision for exactly its reads', () => {
    const undecided = [...counts.entries()]
      .filter(([path, { reads }]) => LEDGER.get(path)?.reads !== reads)
      .map(([path, { reads }]) => `${path}: ${reads} read(s), ledger says ${LEDGER.get(path)?.reads ?? 'nothing'}`);
    expect(undecided).toEqual([]);
  });

  it('every ledger entry still names a file that reads drive_members', () => {
    const stale = [...LEDGER.keys()].filter((path) => !counts.has(path));
    expect(stale).toEqual([]);
  });

  it('every file recorded as excluding or upgrading guests actually handles the GUEST role', () => {
    const unhandled = [...LEDGER.entries()]
      .filter(([, entry]) => entry.decision !== 'neutral')
      .filter(([path]) => !GUEST_MENTION.test(counts.get(path)?.source ?? ''))
      .map(([path]) => path);
    expect(unhandled).toEqual([]);
  });
});
