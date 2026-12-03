import { db } from '@pagespace/db/db';
import { and, asc, desc, eq, exists, ilike, inArray, ne, not, sql, type SQL } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { taskDependencies, taskItems, taskLists, taskPlacements, taskStatusConfigs } from '@pagespace/db/schema/tasks';
import { canPrincipalEditPage, canPrincipalViewPage, checkMCPDriveScope, type AuthResult } from '@/lib/auth';
import { alias } from 'drizzle-orm/pg-core';
import { escapeLikePattern } from '@pagespace/lib/db/like-pattern';

const homePage = alias(pages, 'task_home_page');
const dependentItem = alias(taskItems, 'dependent_task_item');

// Read completion from the same vocabulary the board uses. The fallback
// handles older tasks whose home list has yet to initialize status configs.
const doneInHome = () => {
  const homeStatuses = () => db.select({ id: taskStatusConfigs.id }).from(taskLists)
    .innerJoin(taskStatusConfigs, eq(taskStatusConfigs.taskListId, taskLists.id));
  const configuredDone = exists(homeStatuses().where(and(
    eq(taskLists.pageId, homePage.id), eq(taskStatusConfigs.slug, taskItems.status), eq(taskStatusConfigs.group, 'done'),
  )));
  const unconfigured = not(exists(homeStatuses().where(eq(taskLists.pageId, homePage.id))));
  return sql<boolean>`(${configuredDone} or (${eq(taskItems.status, 'completed')} and ${unconfigured}))`;
};

type PlacementQuery = {
  readonly limit: number;
  readonly offset: number;
  readonly sortOrder: 'asc' | 'desc';
  readonly perStatus: boolean;
  readonly status?: string;
  readonly statusGroup?: 'active' | 'completed';
  readonly assigneeId?: string;
  readonly search?: string;
};

const placementBatchSize = 50;

export async function readTaskPlacements(auth: AuthResult, listPageId: string, query: PlacementQuery) {
  const homeDoneStatus = doneInHome();
  const conditions = and(
    eq(taskPlacements.listPageId, listPageId),
    ne(homePage.id, listPageId),
    eq(pages.type, 'TASK_LIST'),
    eq(homePage.type, 'TASK_LIST'),
    eq(pages.isTrashed, false),
    eq(homePage.isTrashed, false),
    query.statusGroup === 'completed' ? homeDoneStatus : query.statusGroup === 'active' ? not(homeDoneStatus) : undefined,
    query.assigneeId ? eq(taskItems.assigneeId, query.assigneeId) : undefined,
    query.search ? ilike(pages.title, `%${escapeLikePattern(query.search)}%`) : undefined,
  );
  const readBatch = (skip: number, statusFilter?: SQL) => db.select({
    taskId: taskItems.id,
    taskPageId: pages.id,
    pageId: homePage.id,
    driveId: homePage.driveId,
    title: homePage.title,
  })
    .from(taskPlacements)
    .innerJoin(taskItems, eq(taskItems.id, taskPlacements.taskId))
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .innerJoin(homePage, eq(homePage.id, pages.parentId))
    .where(and(conditions, statusFilter))
    .orderBy(query.sortOrder === 'desc' ? desc(pages.position) : asc(pages.position), asc(taskItems.id))
    .limit(placementBatchSize)
    .offset(skip);

  const homeAccess = new Map<string, Promise<boolean>>();
  const canViewHome = (id: string) => {
    const access = homeAccess.get(id) ?? canPrincipalViewPage(auth, id);
    homeAccess.set(id, access);
    return access;
  };

  // A local task might sort ahead of any placement, so retain enough placements
  // to cover the full prefix through this page and its hasMore sentinel.
  const needed = query.offset + query.limit + 1;
  const readWindow = async (status?: string) => {
    const visible: Awaited<ReturnType<typeof readBatch>> = [];
    for (let skip = 0; visible.length < needed; skip += placementBatchSize) {
      const batch = await readBatch(skip, status ? eq(taskItems.status, status) : undefined);
      const permitted = await Promise.all(batch.map(async (candidate) =>
        !checkMCPDriveScope(auth, candidate.driveId)
        && await canViewHome(candidate.pageId)
        && await canPrincipalViewPage(auth, candidate.taskPageId)));
      visible.push(...batch.filter((_, index) => permitted[index]));
      if (batch.length < placementBatchSize) break;
    }
    return visible.slice(0, needed);
  };

  if (!query.perStatus || query.status) return readWindow(query.status);

  const groups = await db.selectDistinct({ status: taskItems.status }).from(taskPlacements)
    .innerJoin(taskItems, eq(taskItems.id, taskPlacements.taskId))
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .innerJoin(homePage, eq(homePage.id, pages.parentId))
    .where(conditions);
  const visible: Awaited<ReturnType<typeof readBatch>> = [];
  for (const { status } of groups) visible.push(...await readWindow(status));
  return visible;
}

type PlacementHome = Awaited<ReturnType<typeof readTaskPlacements>>[number];

export async function readPlacementHomes(auth: AuthResult, placements: readonly PlacementHome[]) {
  if (placements.length === 0) return new Map();
  const homeIds = [...new Set(placements.map(({ pageId }) => pageId))];
  const configs = await db.select({ pageId: taskLists.pageId, status: taskStatusConfigs })
    .from(taskLists)
    .innerJoin(taskStatusConfigs, eq(taskStatusConfigs.taskListId, taskLists.id))
    .where(inArray(taskLists.pageId, homeIds));
  const homeEdits = new Map(await Promise.all(homeIds.map(async (id) => [id, await canPrincipalEditPage(auth, id)] as const)));

  return new Map(await Promise.all(placements.map(async ({ taskId, taskPageId, pageId, driveId, title }) => [taskId, {
    pageId,
    driveId,
    title,
    canEdit: homeEdits.get(pageId) === true && await canPrincipalEditPage(auth, taskPageId),
    statuses: configs.filter((entry) => entry.pageId === pageId).map((entry) => entry.status),
  }] as const)));
}

/** Destination lists visible to the viewer, grouped by task and excluding the current list. */
export async function readOtherTaskPlacements(auth: AuthResult, listPageId: string, taskIds: readonly string[]) {
  const placements = new Map<string, { pageId: string; driveId: string; title: string }[]>();
  if (taskIds.length === 0) return placements;
  const candidates = await db.select({
    taskId: taskPlacements.taskId,
    taskPageId: taskItems.pageId,
    pageId: pages.id,
    driveId: pages.driveId,
    title: pages.title,
  }).from(taskPlacements)
    .innerJoin(taskItems, eq(taskItems.id, taskPlacements.taskId))
    .innerJoin(pages, eq(pages.id, taskPlacements.listPageId))
    .where(and(
      inArray(taskPlacements.taskId, taskIds),
      ne(pages.id, listPageId),
      eq(pages.type, 'TASK_LIST'),
      eq(pages.isTrashed, false),
    ))
    .orderBy(asc(pages.title), asc(pages.id));

  const accessByPage = new Map<string, Promise<boolean>>();
  const canView = (id: string) => {
    const access = accessByPage.get(id) ?? canPrincipalViewPage(auth, id);
    accessByPage.set(id, access);
    return access;
  };
  const visible = await Promise.all(candidates.map(async (entry) => {
    if (checkMCPDriveScope(auth, entry.driveId)) return null;
    const access = await Promise.all([entry.taskPageId, entry.pageId].map(canView));
    return access.every(Boolean) ? entry : null;
  }));
  for (const entry of visible) {
    if (entry === null) continue;
    const { taskId, pageId, driveId, title } = entry;
    const destinations = placements.get(taskId) ?? [];
    destinations.push({ pageId, driveId, title });
    placements.set(taskId, destinations);
  }
  return placements;
}

export async function readTaskBlockers(auth: AuthResult, taskIds: readonly string[]) {
  const blockers = new Map<string, {
    taskId: string;
    pageId: string;
    listPageId: string;
    driveId: string;
    title: string;
    complete: boolean;
  }[]>();
  if (taskIds.length === 0) return blockers;
  const candidates = await db.select({
    dependentId: taskDependencies.taskId,
    dependentPageId: dependentItem.pageId,
    taskId: taskDependencies.prerequisiteId,
    pageId: pages.id,
    listPageId: homePage.id,
    driveId: pages.driveId,
    title: pages.title,
    complete: doneInHome().mapWith(Boolean),
  }).from(taskDependencies)
    .innerJoin(dependentItem, eq(dependentItem.id, taskDependencies.taskId))
    .innerJoin(taskItems, eq(taskItems.id, taskDependencies.prerequisiteId))
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .innerJoin(homePage, eq(homePage.id, pages.parentId))
    .where(and(
      inArray(taskDependencies.taskId, taskIds),
      eq(pages.isTrashed, false),
      eq(homePage.isTrashed, false),
    ));
  const accessByPage = new Map<string, Promise<boolean>>();
  const canView = (pageId: string) => {
    const access = accessByPage.get(pageId) ?? canPrincipalViewPage(auth, pageId);
    accessByPage.set(pageId, access);
    return access;
  };
  const visible = await Promise.all(candidates.map(async (entry) => {
    if (checkMCPDriveScope(auth, entry.driveId)) return null;
    const access = await Promise.all([entry.dependentPageId, entry.pageId, entry.listPageId].map(canView));
    return access.every(Boolean) ? entry : null;
  }));
  for (const entry of visible) {
    if (entry === null) continue;
    const children = blockers.get(entry.dependentId) ?? [];
    children.push({
      taskId: entry.taskId,
      pageId: entry.pageId,
      listPageId: entry.listPageId,
      driveId: entry.driveId,
      title: entry.title,
      complete: entry.complete,
    });
    blockers.set(entry.dependentId, children);
  }
  return blockers;
}
