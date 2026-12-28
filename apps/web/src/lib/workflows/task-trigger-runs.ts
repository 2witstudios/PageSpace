import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql, type SQL } from '@pagespace/db/operators';
import { taskTriggers } from '@pagespace/db/schema/task-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { MIN_BETWEEN_RUNS_MINUTES } from './core/due-trigger';

/** The runs these triggers started. */
export const runsOfTriggers = (database: Pick<typeof db, 'select'>, triggerIds: string[]) => database
  .select({ sourceId: workflowRuns.sourceId, status: workflowRuns.status, startedAt: workflowRuns.startedAt, error: workflowRuns.error })
  .from(workflowRuns)
  .where(and(eq(workflowRuns.sourceTable, 'taskTriggers'), inArray(workflowRuns.sourceId, triggerIds)));

/** Holds for a trigger that has not started within the last few minutes. Part of every claim, so nothing starts one faster. */
export const hasRested = (): SQL => sql`NOT EXISTS (
  SELECT 1 FROM ${workflowRuns}
  WHERE ${workflowRuns.sourceTable} = 'taskTriggers'
    AND ${workflowRuns.sourceId} = ${taskTriggers.id}
    AND ${workflowRuns.startedAt} > now() - make_interval(mins => ${MIN_BETWEEN_RUNS_MINUTES})
)`;
