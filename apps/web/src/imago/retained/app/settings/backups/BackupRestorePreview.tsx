'use client';

import useSWR from 'swr';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import type { RestoreDiff } from '@/imago/retained-adapters/ui-contracts';
import { buildDiffSummary } from '@/imago/retained/components/BackupDiffPreview';
import { describeRoleHolders, type HeldRole } from '@pagespace/lib/permissions/role-holders-core';
import type { SerializedBackup } from './utils';

interface RestorePreview {
  diff: RestoreDiff;
  /** Roles in use that the backup doesn't have. */
  removedRoles?: HeldRole[];
  /** An organization drive that is open to all its members. */
  openToOrg?: boolean;
}

export const restorePreviewUrl = (driveId: string, backupId: string) => `/api/drives/${driveId}/backups/${backupId}/diff`;

const fetchPreview = async (url: string): Promise<RestorePreview> => {
  const r = await fetchWithAuth(url);
  if (!r.ok) throw new Error('Failed to load restore preview');
  return (await r.json()) as RestorePreview;
};

export type BackupRestorePreviewProps = {
  readonly driveId: string;
  readonly backup: SerializedBackup;
  readonly restoring: boolean;
  /** `rolesConfirmed`: the preview showed roles in use that will be removed. */
  readonly onRestore: (backupId: string, rolesConfirmed: boolean) => void;
  readonly onCancel: () => void;
};

/**
 * The inline "Restore preview" for the backup being restored: the page counts from the diff route,
 * then Restore now (the restore route, through `onRestore`) and Cancel.
 */
export function BackupRestorePreview({ driveId, backup, restoring, onRestore, onCancel }: BackupRestorePreviewProps) {
  const { data: preview, error, isLoading } = useSWR<RestorePreview>(
    restorePreviewUrl(driveId, backup.id),
    fetchPreview,
    { revalidateOnFocus: false },
  );
  const removedRoles = preview?.removedRoles ?? [];

  return (
    <div
      role="region"
      aria-label="Restore preview"
      className="flex flex-col gap-3 rounded-xl border border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/30 p-4 text-sm"
    >
      {error ? (
        <p className="text-muted-foreground">Failed to load the restore preview.</p>
      ) : isLoading || preview === undefined ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading restore preview…</span>
        </div>
      ) : (
        <>
          <PreviewCounts diff={preview.diff} />
          <RemovedRoles roles={removedRoles} openToOrg={preview.openToOrg === true} />
        </>
      )}
      <p className="text-xs text-muted-foreground">A safety snapshot of the current state is taken first, so you can undo this.</p>
      <div className="flex gap-2">
        <Button variant="destructive" size="sm" disabled={restoring || preview === undefined} onClick={() => onRestore(backup.id, removedRoles.length > 0)}>
          {restoring && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {removedRoles.length > 0 ? 'Restore and remove these roles' : 'Restore now'}
        </Button>
        <Button variant="outline" size="sm" disabled={restoring} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The roles in use that the backup doesn't have, who holds them and what happens to them. */
function RemovedRoles({ roles, openToOrg }: { readonly roles: readonly HeldRole[]; readonly openToOrg: boolean }) {
  if (roles.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <p>These roles are in use but not in this backup, and will be removed:</p>
      <ul className="flex list-disc flex-col gap-1 pl-5">
        {roles.map(({ name, holders }) => (
          <li key={name}><strong className="font-medium">{name}</strong>: {describeRoleHolders(holders)}</li>
        ))}
      </ul>
      <p>
        Agents and API keys with one of these roles leave the drive, and their invites and share links are closed. People get their
        membership from the backup back only if it gives them no more access than they have now.
      </p>
      {openToOrg && (
        <p>
          This drive is open to the whole organization. Its members always have the default role here, or can open every page that
          isn’t private when the backup has no default role. For some of them that can be more than they have now.
        </p>
      )}
    </div>
  );
}

/** The three counts the board shows: restored, soft-deleted and unchanged. */
export function PreviewCounts({ diff }: { readonly diff: RestoreDiff }) {
  const summary = buildDiffSummary(diff);
  return (
    <ul className="flex list-disc flex-col gap-1 pl-5">
      <li>
        <span className="font-mono">{summary.total}</span> pages will be restored from the snapshot
      </li>
      <li className={summary.orphanCount > 0 ? 'text-amber-600' : 'text-muted-foreground'}>
        <span className="font-mono">{summary.orphanCount}</span> pages added since the backup will be soft-deleted
      </li>
      <li className="text-muted-foreground">
        <span className="font-mono">{summary.unchangedCount}</span> pages unchanged
      </li>
    </ul>
  );
}
