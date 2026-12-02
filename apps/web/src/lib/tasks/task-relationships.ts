import { db } from '@pagespace/db/db';
import { and, eq, inArray, ne } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { taskDependencies, taskItems, taskLists, taskPlacements, taskStatusConfigs } from '@pagespace/db/schema/tasks';
import { canPrincipalEditPage, canPrincipalViewPage, checkMCPDriveScope, type AuthResult } from '@/lib/auth';
import { alias } from 'drizzle-orm/pg-core';

const homePage = alias(pages, 'task_home_page');
const dependentItem = alias(taskItems, 'dependent_task_item');

export async function readTaskPlacements(auth: AuthResult, listPageId: string) {
  const candidates = await db.select({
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
    .where(and(
      eq(taskPlacements.listPageId, listPageId),
      ne(homePage.id, listPageId),
      eq(pages.type, 'TASK_LIST'),
      eq(homePage.type, 'TASK_LIST'),
      eq(pages.isTrashed, false),
      eq(homePage.isTrashed, false),
    ));

  const homeAccess = new Map<string, Promise<boolean>>();
  const canViewHome = (id: string) => {
    const access = homeAccess.get(id) ?? canPrincipalViewPage(auth, id);
    homeAccess.set(id, access);
    return access;
  };

  const visible = await Promise.all(candidates.map(async (candidate) => {
    if (checkMCPDriveScope(auth, candidate.driveId)) return null;
    if (!await canViewHome(candidate.pageId) || !await canPrincipalViewPage(auth, candidate.taskPageId)) return null;
    return candidate;
  }));
  return visible.filter((candidate) => candidate !== null);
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
    completedAt: taskItems.completedAt,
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
      complete: entry.completedAt !== null,
    });
    blockers.set(entry.dependentId, children);
  }
  return blockers;
}
