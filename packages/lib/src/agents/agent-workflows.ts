/**
 * The workflows an agent leaves behind when it moves to another drive. They are switched off with a reason, never
 * deleted: whoever looks after one can give it another agent, or bring the agent back. Workflows of other drives that
 * use the agent are not touched.
 */
import { db } from '@pagespace/db/db';
import { and, asc, eq, inArray, isNotNull, sql, type SQL } from '@pagespace/db/operators';
import { taskItems } from '@pagespace/db/schema/tasks';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { webhookTriggers } from '@pagespace/db/schema/webhook-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows, type WorkflowStep } from '@pagespace/db/schema/workflows';
import { isAgentInDrive } from '../permissions/agent-permissions';
import { AGENT_LEFT_DRIVE_ERROR } from '../permissions/automation-ownership';
import type { AgentPlace } from './agent-drive-reach';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, 'select'>;

/** Ids per statement: bounds each bind list. */
const CHUNK = 500;

const chunksOf = <T>(items: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / CHUNK) }, (_, i) => items.slice(i * CHUNK, (i + 1) * CHUNK));

/** The agents a workflow runs: those its ai steps name, and its own where a step names none or it has no steps. */
export function workflowAgentIds({ agentPageId, steps }: { agentPageId: string | null; steps: WorkflowStep[] | null }): string[] {
  const ids = steps && steps.length > 0
    ? steps.map((step) => (step.kind === 'ai' ? step.agentPageId ?? agentPageId : null))
    : [agentPageId];
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}

/** Whether every agent a workflow runs is in its drive now, by living there or as a member. */
export async function workflowAgentsAreIn(driveId: string, workflow: Parameters<typeof workflowAgentIds>[0]): Promise<boolean> {
  return (await Promise.all(workflowAgentIds(workflow).map((id) => isAgentInDrive(id, driveId)))).every(Boolean);
}

/** The workflows of a drive that may run one of these agents. A row that names one but does not run it is sorted out by its caller. */
const naming = (driveId: string, agentIds: string[]): SQL | undefined => {
  const ids = sql.join(agentIds.map((id) => sql`${id}`), sql`, `);
  return and(eq(workflows.driveId, driveId), sql`(${workflows.agentPageId} IN (${ids}) OR (jsonb_typeof(${workflows.steps}) = 'array'
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(${workflows.steps}) step WHERE step->>'agentPageId' IN (${ids}))))`);
};

/**
 * Whether something would still start it: its schedule, a task, a day of its calendar event that has not come, or Zoom.
 * The tables are named in the text: a selected column is written without its table, which would mean the inner one here.
 */
const WOULD_RUN = sql<boolean>`(workflows."ownerLeftAt" IS NULL AND (
  (workflows."isEnabled" AND (
    workflows."cronExpression" IS NOT NULL
    OR EXISTS (SELECT 1 FROM task_triggers t WHERE t."workflowId" = workflows.id AND t."isEnabled" AND t."lastFiredAt" IS NULL)
    OR EXISTS (SELECT 1 FROM calendar_triggers c WHERE c."workflowId" = workflows.id AND NOT EXISTS (
      SELECT 1 FROM workflow_runs r WHERE r."sourceTable" = 'calendarTriggers' AND r."sourceId" = c.id))
  ))
  OR EXISTS (SELECT 1 FROM webhook_triggers h WHERE h."workflowId" = workflows.id AND h."isEnabled" AND h."connectionId" IS NOT NULL)
))`;

/** A workflow that was left behind, and the moved agents it runs. */
export interface LeftWorkflow {
  id: string;
  agentIds: string[];
  /** Whether it would still have run. */
  wouldRun: boolean;
}

/** The agents by the drive each one leaves. One that is in the new drive already leaves nothing. */
const byDriveLeft = (agents: readonly AgentPlace[], toDriveId: string): Map<string, string[]> => {
  const groups = new Map<string, string[]>();
  for (const { id, driveId } of agents) if (driveId !== toDriveId) groups.set(driveId, [...(groups.get(driveId) ?? []), id]);
  return groups;
};

async function workflowsNaming(executor: Executor, driveId: string, agentIds: string[]) {
  const rows = await executor
    .select({ id: workflows.id, agentPageId: workflows.agentPageId, steps: workflows.steps, cronExpression: workflows.cronExpression, wouldRun: WOULD_RUN })
    .from(workflows).where(naming(driveId, agentIds)).orderBy(asc(workflows.id));
  const moved = new Set(agentIds);
  return rows.flatMap((row) => {
    const runs = workflowAgentIds(row).filter((id) => moved.has(id));
    return runs.length === 0 ? [] : [{ ...row, agentIds: runs }];
  });
}

/** How many workflows a move of these agents into `toDriveId` would switch off. Those of tasks among `movingPageIds` move along, and go on. */
export async function countWorkflowsLeftBy(agents: readonly AgentPlace[], movingPageIds: readonly string[], toDriveId: string): Promise<number> {
  const left = new Set<string>();
  for (const [driveId, ids] of byDriveLeft(agents, toDriveId)) {
    for (const batch of chunksOf(ids)) {
      for (const { id, wouldRun } of await workflowsNaming(db, driveId, batch)) if (wouldRun) left.add(id);
    }
  }
  if (left.size === 0) return 0;
  const moving = new Set(movingPageIds);
  for (const batch of chunksOf([...left])) {
    const tasks = await db.select({ workflowId: taskTriggers.workflowId, pageId: taskItems.pageId })
      .from(taskTriggers).innerJoin(taskItems, eq(taskItems.id, taskTriggers.taskItemId)).where(inArray(taskTriggers.workflowId, batch));
    for (const { workflowId, pageId } of tasks) if (pageId !== null && moving.has(pageId)) left.delete(workflowId);
  }
  return left.size;
}

/**
 * Switch off the workflows these agents leave behind, given with the drive each one leaves, in the transaction that moves
 * them and after its tasks have taken their own workflows along. A task and a Zoom trigger have a switch of their own.
 * Each workflow gets a skipped run that says why. A run that has started, or that the scheduler has already read as due, may still happen once.
 */
export async function switchOffWorkflowsLeftBy(tx: Tx, agents: readonly AgentPlace[], toDriveId: string): Promise<LeftWorkflow[]> {
  const left = new Map<string, LeftWorkflow & { cronExpression: string | null }>();
  for (const [driveId, ids] of byDriveLeft(agents, toDriveId)) {
    for (const batch of chunksOf(ids)) {
      for (const row of await workflowsNaming(tx, driveId, batch)) {
        left.set(row.id, { ...row, agentIds: [...(left.get(row.id)?.agentIds ?? []), ...row.agentIds] });
      }
    }
  }
  for (const rows of chunksOf([...left.values()])) {
    const ids = rows.map(({ id }) => id);
    await tx.update(workflows).set({ isEnabled: false, nextRunAt: null }).where(inArray(workflows.id, ids));
    const ofTasks = new Set((await tx.select({ id: taskTriggers.workflowId }).from(taskTriggers).where(inArray(taskTriggers.workflowId, ids))).map(({ id }) => id));
    await tx.update(taskTriggers).set({ isEnabled: false, nextRunAt: null, lastFireError: AGENT_LEFT_DRIVE_ERROR })
      .where(and(inArray(taskTriggers.workflowId, ids), eq(taskTriggers.isEnabled, true)));
    // A page webhook asks for itself where the agent lives.
    await tx.update(webhookTriggers).set({ isEnabled: false, lastFireError: AGENT_LEFT_DRIVE_ERROR })
      .where(and(inArray(webhookTriggers.workflowId, ids), eq(webhookTriggers.isEnabled, true), isNotNull(webhookTriggers.connectionId)));
    await tx.insert(workflowRuns).values(rows.map(({ id, cronExpression }) => ({
      workflowId: id, status: 'cancelled' as const, endedAt: new Date(), error: AGENT_LEFT_DRIVE_ERROR,
      sourceTable: cronExpression !== null ? 'cron' as const : ofTasks.has(id) ? 'taskTriggers' as const : 'calendarTriggers' as const,
    })));
  }
  return [...left.values()].map(({ id, agentIds, wouldRun }) => ({ id, agentIds, wouldRun }));
}

/** Whether a move switched this workflow off and an agent it runs is still not in its drive, so it has to stay off. */
export async function staysOffSinceItsAgentLeft(executor: Executor, workflowId: string): Promise<boolean> {
  const [workflow] = await executor
    .select({ driveId: workflows.driveId, agentPageId: workflows.agentPageId, steps: workflows.steps })
    .from(workflows)
    .innerJoin(workflowRuns, and(eq(workflowRuns.workflowId, workflows.id), eq(workflowRuns.error, AGENT_LEFT_DRIVE_ERROR)))
    .where(eq(workflows.id, workflowId)).limit(1);
  return workflow !== undefined && !(await workflowAgentsAreIn(workflow.driveId, workflow));
}
