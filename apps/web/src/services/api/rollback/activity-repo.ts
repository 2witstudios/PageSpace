import { resolvePersonalCapabilityTier } from '@pagespace/lib/billing/deployment-capability';
/**
 * Activity repository shell.
 *
 * Reads activities and version history against the injected deps.db.
 *
 * The `load*` functions return an explicit RepoResult so a failing database is
 * distinguishable from a genuinely empty result — a DB outage must NOT render as
 * an empty history. The `get*` wrappers preserve the pre-refactor null/empty/
 * default contract that the four current callers still rely on; migrating those
 * callers to the explicit error is tracked as a follow-up task.
 */
import { eq, and, desc, count, isNotNull, type SQL } from '@pagespace/db/operators';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { orgEntitlementTier } from '@pagespace/lib/billing/spend-target';
import { isOrgLapsedForDrive } from '@pagespace/lib/organizations/status';
import { countActivities } from '@/lib/activities/count-activities';
import { mapActivityRow, buildHistoryConditions } from './activity-mapping';
import { isActivityEligibleForRollback } from '@pagespace/lib/permissions/rollback-permissions';
import type { RollbackDeps } from './deps';
import type { ActivityHistoryEntry, ActivityLogForRollback } from './types';

/** Explicit success/failure for a repository read. */
export type RepoResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Optional filters for a version-history query. */
export interface VersionHistoryOptions {
  /** The rows the reader may see (activityAccess); part of the count as well as the page. */
  access?: SQL;
  limit?: number;
  offset?: number;
  startDate?: Date;
  endDate?: Date;
  actorId?: string;
  operation?: string;
  includeAiOnly?: boolean;
  resourceType?: string;
}

export interface VersionHistoryPage {
  activities: ActivityHistoryEntry[];
  total: number;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Default retention days by tier (ordered: free < pro < business)
const DEFAULT_RETENTION: Record<string, number> = {
  free: 7,
  pro: 30,
  business: -1, // unlimited
};
const FREE_RETENTION = DEFAULT_RETENTION.free;

// ─── Explicit-Result reads ────────────────────────────────────────────────────

export async function loadActivityById(
  deps: RollbackDeps,
  activityId: string
): Promise<RepoResult<ActivityLogForRollback | null>> {
  deps.logger.debug('[Rollback:Fetch] Fetching activity by ID', { activityId });

  try {
    const result = await deps.db
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.id, activityId))
      .limit(1);

    if (result.length === 0) {
      deps.logger.debug('[Rollback:Fetch] Activity not found', { activityId });
      return { ok: true, value: null };
    }

    return { ok: true, value: mapActivityRow(result[0]) };
  } catch (error) {
    deps.logger.error('[RollbackService] Error fetching activity', { activityId, error: errorMessage(error) });
    return { ok: false, error: errorMessage(error) };
  }
}

/** What a history list shows: never the snapshot or its reference, only whether there is one to restore. */
const HISTORY_COLUMNS = {
  id: activityLogs.id,
  timestamp: activityLogs.timestamp,
  userId: activityLogs.userId,
  actorEmail: activityLogs.actorEmail,
  actorDisplayName: activityLogs.actorDisplayName,
  operation: activityLogs.operation,
  resourceType: activityLogs.resourceType,
  resourceId: activityLogs.resourceId,
  resourceTitle: activityLogs.resourceTitle,
  driveId: activityLogs.driveId,
  pageId: activityLogs.pageId,
  isAiGenerated: activityLogs.isAiGenerated,
  aiProvider: activityLogs.aiProvider,
  aiModel: activityLogs.aiModel,
  updatedFields: activityLogs.updatedFields,
  previousValues: activityLogs.previousValues,
  newValues: activityLogs.newValues,
  changeGroupId: activityLogs.changeGroupId,
  changeGroupType: activityLogs.changeGroupType,
  rollbackFromActivityId: activityLogs.rollbackFromActivityId,
  rollbackSourceOperation: activityLogs.rollbackSourceOperation,
  rollbackSourceTimestamp: activityLogs.rollbackSourceTimestamp,
  rollbackSourceTitle: activityLogs.rollbackSourceTitle,
  hasSnapshot: isNotNull(activityLogs.contentSnapshot),
};

type HistoryRow = Pick<typeof activityLogs.$inferSelect, Exclude<keyof typeof HISTORY_COLUMNS, 'hasSnapshot'>> & { hasSnapshot: unknown };

function toHistoryEntry({ hasSnapshot, ...row }: HistoryRow): ActivityHistoryEntry {
  return {
    ...row,
    resourceType: row.resourceType as ActivityHistoryEntry['resourceType'],
    rollbackSourceOperation: row.rollbackSourceOperation as ActivityHistoryEntry['rollbackSourceOperation'],
    updatedFields: row.updatedFields ?? null,
    previousValues: row.previousValues ?? null,
    newValues: row.newValues ?? null,
    canRollback: isActivityEligibleForRollback({
      operation: row.operation,
      previousValues: row.previousValues ?? null,
      contentSnapshot: hasSnapshot ? '' : null,
    }),
  };
}

async function loadVersionHistory(
  deps: RollbackDeps,
  scope: 'page' | 'drive',
  scopeId: string,
  userId: string,
  options: VersionHistoryOptions
): Promise<RepoResult<VersionHistoryPage>> {
  const { access, limit = 50, offset = 0, startDate, endDate, actorId, operation, includeAiOnly, resourceType } = options;

  deps.logger.debug('[History:Fetch] Fetching version history', {
    scope,
    scopeId,
    userId,
    limit,
    offset,
    hasFilters: !!(startDate || endDate || actorId || operation || includeAiOnly || resourceType),
  });

  try {
    const base = scope === 'page' ? eq(activityLogs.pageId, scopeId) : eq(activityLogs.driveId, scopeId);
    // Page history ignores resourceType; drive history ignores includeAiOnly (as before).
    const conditions = scope === 'page'
      ? buildHistoryConditions(base, { startDate, endDate, actorId, operation, includeAiOnly })
      : buildHistoryConditions(base, { startDate, endDate, actorId, operation, resourceType });

    if (access) conditions.push(access);

    const [activities, total] = await Promise.all([
      deps.db
        .select(HISTORY_COLUMNS)
        .from(activityLogs)
        .where(and(...conditions))
        .orderBy(desc(activityLogs.timestamp))
        .limit(limit)
        .offset(offset),
      access
        ? countActivities(and(...conditions))
        : deps.db.select({ value: count() }).from(activityLogs).where(and(...conditions)).then((rows) => rows[0]?.value ?? 0),
    ]);

    return {
      ok: true,
      value: {
        activities: activities.map(toHistoryEntry),
        total,
      },
    };
  } catch (error) {
    deps.logger.error('[RollbackService] Error fetching version history', { scope, scopeId, error: errorMessage(error) });
    return { ok: false, error: errorMessage(error) };
  }
}

export function loadPageVersionHistory(
  deps: RollbackDeps,
  pageId: string,
  userId: string,
  options: VersionHistoryOptions = {}
): Promise<RepoResult<VersionHistoryPage>> {
  return loadVersionHistory(deps, 'page', pageId, userId, options);
}

export function loadDriveVersionHistory(
  deps: RollbackDeps,
  driveId: string,
  userId: string,
  options: VersionHistoryOptions = {}
): Promise<RepoResult<VersionHistoryPage>> {
  return loadVersionHistory(deps, 'drive', driveId, userId, options);
}

export type RetentionResource = { driveId: string } | { pageId: string };

export async function loadUserRetentionDays(deps: RollbackDeps, userId: string, resource?: RetentionResource): Promise<RepoResult<number>> {
  try {
    if (resource) {
      const driveId = 'driveId' in resource ? resource.driveId : (await deps.db.query.pages.findFirst({
        where: eq(pages.id, resource.pageId), columns: { driveId: true },
      }))?.driveId;
      if (!driveId) return { ok: true, value: FREE_RETENTION };
      const drive = await deps.db.query.drives.findFirst({ where: eq(drives.id, driveId), columns: { orgId: true } });
      if (!drive) return { ok: true, value: FREE_RETENTION };
      if (drive.orgId) return { ok: true, value: DEFAULT_RETENTION[orgEntitlementTier(await isOrgLapsedForDrive(drive))] };
    }
    const user = await deps.db
      .select({ subscriptionTier: users.subscriptionTier })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (user.length === 0) {
      return { ok: true, value: FREE_RETENTION };
    }

    const tier = resolvePersonalCapabilityTier(user[0].subscriptionTier);
    return { ok: true, value: DEFAULT_RETENTION[tier] || FREE_RETENTION };
  } catch (error) {
    deps.logger.error('[RollbackService] Error getting user retention days', { userId, error: errorMessage(error) });
    return { ok: false, error: errorMessage(error) };
  }
}

// ─── Legacy null/empty/default wrappers (frozen public contract) ──────────────

export async function getActivityById(deps: RollbackDeps, activityId: string): Promise<ActivityLogForRollback | null> {
  const result = await loadActivityById(deps, activityId);
  return result.ok ? result.value : null;
}

export async function getPageVersionHistory(
  deps: RollbackDeps,
  pageId: string,
  userId: string,
  options: VersionHistoryOptions = {}
): Promise<VersionHistoryPage> {
  const result = await loadPageVersionHistory(deps, pageId, userId, options);
  return result.ok ? result.value : { activities: [], total: 0 };
}

export async function getDriveVersionHistory(
  deps: RollbackDeps,
  driveId: string,
  userId: string,
  options: VersionHistoryOptions = {}
): Promise<VersionHistoryPage> {
  const result = await loadDriveVersionHistory(deps, driveId, userId, options);
  return result.ok ? result.value : { activities: [], total: 0 };
}

export async function getUserRetentionDays(deps: RollbackDeps, userId: string, resource?: RetentionResource): Promise<number> {
  const result = await loadUserRetentionDays(deps, userId, resource);
  return result.ok ? result.value : FREE_RETENTION;
}
