/**
 * Production wiring for callable tools: the database store behind the
 * management tools, the per-turn loader, and the run recorder.
 * The logic lives in `callable-tool-tools.ts` and
 * `../core/callable-tool-surface.ts`; this file only binds IO.
 */
import { createHash } from 'crypto';
import { db } from '@pagespace/db/db';
import { and, desc, eq, inArray, isNull, or, sql } from '@pagespace/db/operators';
import { callableTools, callableToolVersions } from '@pagespace/db/schema/callable-tools';
import type { SelectCallableTool } from '@pagespace/db/schema/callable-tools';
import { pages } from '@pagespace/db/schema/core';
import { isDriveOwnerOrAdmin, isUserDriveMember } from '@pagespace/lib/permissions/permissions';
import { getMemberDriveIds } from '@pagespace/lib/permissions/member-drives';
import {
  CALLABLE_TOOL_RUNTIMES,
  MAX_CALLABLE_TOOLS_PER_TURN,
  type CallableToolRuntime,
} from '@pagespace/lib/callable-tools/callable-tool-core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { canActorViewPage, driveDeniedByAppToken, filterDriveIdsByAppTokenScope, toolActor } from './actor-permissions';
import {
  createCallableToolManagementTools,
  type CallableToolAccess,
  type CallableToolRecord,
  type CallableToolStore,
} from './callable-tool-tools';
import type { LoadedCallableTool, RecordCallableToolRun } from '../core/callable-tool-surface';

const LAST_ERROR_MAX = 500;

function toRecord(row: SelectCallableTool): CallableToolRecord {
  return {
    id: row.id,
    userId: row.userId,
    driveId: row.driveId,
    name: row.name,
    description: row.description,
    sourcePageId: row.sourcePageId,
    environmentId: row.environmentId,
    timeoutMs: row.timeoutMs,
    accounts: row.accounts ?? null,
    currentVersion: row.currentVersion,
    enabled: row.enabled,
    runCount: row.runCount,
    failureCount: row.failureCount,
    lastRunAt: row.lastRunAt,
    lastError: row.lastError,
  };
}

function asRuntime(value: string): CallableToolRuntime {
  return (CALLABLE_TOOL_RUNTIMES as readonly string[]).includes(value) ? (value as CallableToolRuntime) : 'bash';
}

export const callableToolStore: CallableToolStore = {
  async findTool(id) {
    const row = await db.query.callableTools.findFirst({ where: eq(callableTools.id, id) });
    return row ? toRecord(row) : null;
  },

  async nameTaken(scope, name) {
    const row = await db.query.callableTools.findFirst({
      where: and(
        scope.driveId !== null ? eq(callableTools.driveId, scope.driveId) : eq(callableTools.userId, scope.userId),
        eq(callableTools.name, name),
      ),
      columns: { id: true },
    });
    return Boolean(row);
  },

  async createTool(tool, version) {
    return db.transaction(async (tx) => {
      const [created] = await tx
        .insert(callableTools)
        .values({ ...tool, currentVersion: 1 })
        .returning();
      await tx.insert(callableToolVersions).values({ ...version, toolId: created.id, version: 1 });
      return toRecord(created);
    });
  },

  async publishVersion(toolId, version, patch, basedOn) {
    return db.transaction(async (tx) => {
      // Lock the tool row so two publishes cannot pick the same number, and refuse when the
      // version this publish inherited its schema/runtime from is no longer current.
      const [locked] = await tx
        .select({ currentVersion: callableTools.currentVersion })
        .from(callableTools)
        .where(eq(callableTools.id, toolId))
        .for('update');
      if (!locked || locked.currentVersion !== basedOn) {
        throw new Error('This tool changed while you were publishing; check list_tools and try again');
      }
      const [{ next }] = await tx
        .select({ next: sql<number>`COALESCE(MAX(${callableToolVersions.version}), 0) + 1` })
        .from(callableToolVersions)
        .where(eq(callableToolVersions.toolId, toolId));
      await tx.insert(callableToolVersions).values({ ...version, toolId, version: next });
      const [updated] = await tx
        .update(callableTools)
        .set({ ...patch, currentVersion: next })
        .where(eq(callableTools.id, toolId))
        .returning();
      return { tool: toRecord(updated), version: next };
    });
  },

  async updateTool(id, patch) {
    const [updated] = await db.update(callableTools).set(patch).where(eq(callableTools.id, id)).returning();
    return toRecord(updated);
  },

  async deleteTool(id) {
    await db.delete(callableTools).where(eq(callableTools.id, id));
  },

  async findVersion(toolId, version) {
    const row = await db.query.callableToolVersions.findFirst({
      where: and(eq(callableToolVersions.toolId, toolId), eq(callableToolVersions.version, version)),
    });
    return row
      ? { ...row, runtime: asRuntime(row.runtime) }
      : null;
  },

  async listVersions(toolId) {
    const rows = await db
      .select({
        version: callableToolVersions.version,
        runtime: callableToolVersions.runtime,
        codeSha256: callableToolVersions.codeSha256,
        sourcePageId: callableToolVersions.sourcePageId,
        createdAt: callableToolVersions.createdAt,
      })
      .from(callableToolVersions)
      .where(eq(callableToolVersions.toolId, toolId))
      .orderBy(desc(callableToolVersions.version))
      .limit(50);
    return rows.map((row) => ({ ...row, runtime: asRuntime(row.runtime) }));
  },

  async listTools({ userId, driveIds }) {
    const rows = await db
      .select()
      .from(callableTools)
      .where(
        driveIds.length > 0
          ? or(eq(callableTools.userId, userId), inArray(callableTools.driveId, [...driveIds]))
          : eq(callableTools.userId, userId),
      )
      .orderBy(callableTools.name)
      .limit(200);
    return rows.map(toRecord);
  },

  async loadSourcePage(pageId) {
    const page = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      columns: { id: true, driveId: true, title: true, type: true, content: true, isTrashed: true },
    });
    return page ? { ...page, content: page.content ?? '' } : null;
  },
};

/**
 * Drive checks for the management tools. Each applies the caller's whole ceiling, not only the
 * user's own rights: a drive the user keeps the agent out of, a scoped token's drives and role
 * (managing needs an OWNER/ADMIN token role), the org's sign-in policy, and the model policy (on
 * the person's own key an org drive's tools are neither listed nor changed).
 */
export const callableToolAccess: CallableToolAccess = {
  canViewPage: (context, pageId) => canActorViewPage(context, pageId),
  canManageDrive: async (context, driveId) =>
    !(await driveDeniedByAppToken(context, driveId, 'view')) &&
    !(await driveDeniedByAppToken(context, driveId, 'manage')) &&
    isDriveOwnerOrAdmin(toolActor(context), driveId),
  driveDenied: (context, driveId) => driveDeniedByAppToken(context, driveId, 'view'),
  memberDriveIds: async (context) =>
    filterDriveIdsByAppTokenScope(context, await getMemberDriveIds(toolActor(context), { includeTrashed: false })),
};

export const callableToolManagementTools = createCallableToolManagementTools({
  store: callableToolStore,
  access: callableToolAccess,
  hashCode: (code) => createHash('sha256').update(code, 'utf8').digest('hex'),
});

const loadedToolColumns = {
  id: callableTools.id,
  userId: callableTools.userId,
  name: callableTools.name,
  description: callableTools.description,
  // The source of the version that RUNS (after a rollback it can differ from the tool's
  // publishing pointer), and null once that page is gone, so a failure's repair hint is true.
  sourcePageId: pages.id,
  environmentId: callableTools.environmentId,
  timeoutMs: callableTools.timeoutMs,
  accounts: callableTools.accounts,
  version: callableToolVersions.version,
  runtime: callableToolVersions.runtime,
  code: callableToolVersions.code,
  inputSchema: callableToolVersions.inputSchema,
};

/** Enabled tools this caller can reach: their own, plus `driveId`'s when they are a member (verified here). */
async function reachableToolsWhere(actor: AccessActor, driveId: string | null) {
  const memberDrive = driveId && (await isUserDriveMember(actor, driveId)) ? driveId : null;
  return and(
    eq(callableTools.enabled, true),
    memberDrive
      ? or(and(eq(callableTools.userId, actor.userId), isNull(callableTools.driveId)), eq(callableTools.driveId, memberDrive))
      : eq(callableTools.userId, actor.userId),
  );
}

function selectLoadedTools() {
  return db
    .select(loadedToolColumns)
    .from(callableTools)
    .innerJoin(
      callableToolVersions,
      and(eq(callableToolVersions.toolId, callableTools.id), eq(callableToolVersions.version, callableTools.currentVersion)),
    )
    .leftJoin(pages, eq(pages.id, callableToolVersions.sourcePageId));
}

function toLoaded(row: { userId: string | null; runtime: string } & Omit<LoadedCallableTool, 'runtime'>): LoadedCallableTool {
  const { userId: _userId, ...rest } = row;
  return { ...rest, runtime: asRuntime(row.runtime) };
}

/**
 * The tools this caller may call in this turn: their own, plus the enabled
 * tools of `driveId` when they are a member of it (verified here — the id is
 * caller knowledge). A personal tool shadows a drive tool of the same name.
 * Newest first, capped, so a busy drive cannot flood a turn's tool set.
 */
export async function loadCallableToolsForTurn(actor: AccessActor, driveId: string | null): Promise<LoadedCallableTool[]> {
  const rows = await selectLoadedTools()
    .where(await reachableToolsWhere(actor, driveId))
    // Personal rows first IN THE QUERY, so the limit can never cut a personal tool that
    // shadows a newer drive tool of the same name; newest first within each scope.
    .orderBy(sql`${callableTools.userId} is null`, desc(callableTools.updatedAt))
    .limit(MAX_CALLABLE_TOOLS_PER_TURN * 2);

  const byName = new Map<string, LoadedCallableTool>();
  // Rows arrive personal-first, so a personal tool wins a name collision with a drive tool.
  for (const row of rows) {
    if (byName.has(row.name) || byName.size >= MAX_CALLABLE_TOOLS_PER_TURN) continue;
    byName.set(row.name, toLoaded(row));
  }
  return [...byName.values()];
}

/**
 * One tool's CURRENT version, re-checked against the same reach rule as the
 * turn's load — so a republish mid-turn runs at once, and a tool deleted,
 * disabled or put out of reach since the turn began does not run (`null`).
 */
export async function loadCurrentCallableTool(
  actor: AccessActor,
  driveId: string | null,
  toolId: string,
): Promise<LoadedCallableTool | null> {
  const [row] = await selectLoadedTools()
    .where(and(eq(callableTools.id, toolId), await reachableToolsWhere(actor, driveId)))
    .limit(1);
  return row ? toLoaded(row) : null;
}

/** Best-effort health counters for list_tools; never awaited by anything that matters. */
export const recordCallableToolRun: RecordCallableToolRun = async (toolId, outcome) => {
  try {
    await db
      .update(callableTools)
      .set({
        runCount: sql`${callableTools.runCount} + 1`,
        lastRunAt: new Date(),
        ...(outcome.success
          ? {}
          : {
              failureCount: sql`${callableTools.failureCount} + 1`,
              lastError: (outcome.error ?? 'failed').slice(0, LAST_ERROR_MAX),
            }),
        // Health writes must not reorder the per-turn list (which sorts by updatedAt).
        updatedAt: sql`${callableTools.updatedAt}`,
      })
      .where(eq(callableTools.id, toolId));
  } catch (error) {
    loggers.ai.warn('Callable tool run could not be recorded', { error: error instanceof Error ? error.message : String(error) });
  }
};

/**
 * The saved tools a CODE page is the source of, as the reader may see them:
 * their own personal tools and the tools of the page's drive. For read_page's
 * "this script is already a tool" note; any failure means no note.
 */
export async function findCallableToolsForSourcePage(
  userId: string,
  page: { id: string; driveId: string },
): Promise<{ id: string; name: string; currentVersion: number; enabled: boolean; shadowed: boolean }[]> {
  try {
    const rows = await db
      .select({
        id: callableTools.id,
        name: callableTools.name,
        currentVersion: callableTools.currentVersion,
        enabled: callableTools.enabled,
        driveId: callableTools.driveId,
      })
      .from(callableTools)
      .where(
        and(
          eq(callableTools.sourcePageId, page.id),
          or(eq(callableTools.userId, userId), eq(callableTools.driveId, page.driveId)),
        ),
      )
      .limit(5);
    // A drive tool is shadowed when this user has an enabled personal tool of the same name:
    // `tool__<name>` then runs the personal one, so read_page must not send the agent there.
    const driveNames = rows.filter((r) => r.driveId !== null).map((r) => r.name);
    const personal = driveNames.length === 0 ? [] : await db
      .select({ name: callableTools.name })
      .from(callableTools)
      .where(and(eq(callableTools.userId, userId), eq(callableTools.enabled, true), inArray(callableTools.name, driveNames)))
      .limit(driveNames.length);
    const shadowedNames = new Set(personal.map((p) => p.name));
    return rows.map(({ driveId, ...rest }) => ({ ...rest, shadowed: driveId !== null && shadowedNames.has(rest.name) }));
  } catch {
    return [];
  }
}
