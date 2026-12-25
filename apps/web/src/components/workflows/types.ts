import type { WorkflowStep } from './WorkflowStepsEditor';

/**
 * JSON-serialized workflow from the API (dates are strings, not Date objects).
 *
 * `lastRun` is a denormalized projection of the most recent workflow_runs row
 * for this workflow. It's null when the workflow has never fired. The cron
 * status badge / last-run column reads from this rather than from columns on
 * the workflow row itself.
 */
export interface WorkflowLastRun {
  status: 'running' | 'success' | 'error' | 'cancelled';
  /** Someone pressed Run, so a refusal is about them, not the workflow's creator. */
  pressedByHand?: boolean;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
  durationMs: number | null;
}

export interface Workflow {
  id: string;
  driveId: string;
  createdBy: string;
  name: string;
  /** Null for step-based workflows whose ai steps carry their own agent. */
  agentPageId: string | null;
  /** The page whose content is the agent's standing instructions; null when none is linked. */
  instructionPageId: string | null;
  prompt: string;
  /** Null = legacy single-AI-prompt workflow; the form synthesizes one ai step. */
  steps: WorkflowStep[] | null;
  contextPageIds: string[];
  triggerType: 'cron';
  cronExpression: string | null;
  timezone: string;
  isEnabled: boolean;
  /** Creator departure disables execution until ownership is reassigned. */
  ownerLeftAt?: string | null;
  nextRunAt: string | null;
  lastRun: WorkflowLastRun | null;
  createdAt: string;
  updatedAt: string;
}

/** Whether a workflow runs, and as someone other than the person looking at it. */
export const workflowRunsAsSomeoneElse = (workflow: Pick<Workflow, 'createdBy' | 'ownerLeftAt'>, userId: string | undefined): boolean =>
  Boolean(userId && workflow.createdBy && !workflow.ownerLeftAt && workflow.createdBy !== userId);
