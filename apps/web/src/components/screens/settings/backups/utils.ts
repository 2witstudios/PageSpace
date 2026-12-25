import { describeHeldRoles, describeRoleHolders, type HeldRole } from '@pagespace/lib/permissions/role-holders-core';
import type { DriveBackupWithDriveName, RestoreDiff } from '@/imago/retained-adapters/ui-contracts';

/** A backup as the backups list returns it, with its dates as ISO strings. */
export type SerializedBackup = Omit<DriveBackupWithDriveName, 'createdAt' | 'completedAt' | 'failedAt'> & {
  createdAt: string;
  completedAt: string | null;
  failedAt: string | null;
};

export function getExportFilename(
  backupId: string,
  label: string | null | undefined,
  driveSlug?: string | null,
): string {
  const slug = driveSlug ? `${driveSlug}-` : '';
  return label ? `${slug}${label}.zip` : `${slug}backup-${backupId}.zip`;
}

/** What a restore would change, in numbers: pages it writes, pages it moves to the trash, pages it leaves. */
export function buildDiffSummary(diff: RestoreDiff): { total: number; orphanCount: number; unchangedCount: number } {
  return {
    total: diff.toCreate.length + diff.toOverwrite.length,
    orphanCount: diff.toOrphan.length,
    unchangedCount: diff.unchanged.length,
  };
}

/** The board's source pill: Manual, Scheduled, Safety snapshot (pre-restore) or System. */
export function sourceLabel(source: string): string {
  if (source === 'manual') return 'Manual';
  if (source === 'pre_restore') return 'Safety snapshot';
  if (source === 'scheduled') return 'Scheduled';
  if (source === 'system') return 'System';
  return source;
}

/** Status pill copy: ready, pending or failed. */
export function statusVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'ready') return 'default';
  if (status === 'failed') return 'destructive';
  return 'secondary';
}

/** The roles a restore removed that someone held, like "Readers (2 people)", or null when there were none. */
export function removedByRestore(answer: unknown): string | null {
  return describeHeldRoles((answer as { counts?: { removedRoles?: HeldRole[] } } | null)?.counts?.removedRoles ?? []);
}

/** Who did not get their membership back in a restore, like "2 people (Ana, Ben)", or null when everyone did. The names can be missing. */
export function notPutBackByRestore(answer: unknown): string | null {
  const { counts, notPutBackNames: names = [] } = (answer ?? {}) as { counts?: { notPutBack?: string[] }; notPutBackNames?: string[] };
  const people = counts?.notPutBack?.length ?? 0;
  if (people === 0) return null;
  return names.length > 0 ? `${describeRoleHolders({ people })} (${names.join(', ')})` : describeRoleHolders({ people });
}
