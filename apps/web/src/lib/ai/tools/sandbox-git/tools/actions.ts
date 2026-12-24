/**
 * Declarative rows for the GitHub Actions tools (gh_run_*, gh_workflow_*).
 * API-only: none needs a sandbox. gh_workflow_run's workflow and input-name
 * checks become a single validator wired into both the schema and execute.
 */
import { z } from 'zod';
import { SANDBOX_MAX_OUTPUT_BYTES } from '@pagespace/lib/services/sandbox/execution-policy';
import { defineApiRow, type GitToolRow } from './types';
import { repoField, withRepo } from './fields';
import { validateFlagSafe, validateWorkflowInputNames } from '../core/validators';
import { listRuns, listWorkflows, rerunRun, runWorkflow, viewRun } from '../api/actions';

export const ACTIONS_TOOL_ROWS: GitToolRow[] = [
  defineApiRow({
    key: 'gh_run_list',
    group: 'actions',
    description:
      'List GitHub Actions workflow runs. Use to check CI status after pushing or to find failing runs. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        branch: z.string().optional(),
        limit: z.number().int().positive().max(50).optional(),
        status: z.enum(['queued', 'in_progress', 'completed']).optional(),
        event: z.string().optional().describe('Filter by trigger event (e.g. "pull_request", "push")'),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => listRuns(gh, input),
  }),
  defineApiRow({
    key: 'gh_run_view',
    group: 'actions',
    description:
      'View details of a specific GitHub Actions run including job-level pass/fail status. Pass log: true to include logs for failed jobs (can be large). Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        runId: z.number().int().positive().describe('Run databaseId from gh_run_list'),
        log: z.boolean().optional().describe('Return the end of each failed job’s log instead of the job list'),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => viewRun(gh, input, SANDBOX_MAX_OUTPUT_BYTES),
  }),
  defineApiRow({
    key: 'gh_run_rerun',
    group: 'actions',
    description:
      'Re-run a GitHub Actions workflow run. Pass failed_only: true to re-run only the failed jobs (the usual choice for flaky CI). Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        runId: z.number().int().positive().describe('Run databaseId from gh_run_list'),
        failed_only: z.boolean().optional().describe('Re-run only the failed jobs'),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => rerunRun(gh, input),
  }),
  defineApiRow({
    key: 'gh_workflow_list',
    group: 'actions',
    description: 'List GitHub Actions workflows in the repository. Requires a connected GitHub account.',
    schema: z
      .object({ repo: repoField, limit: z.number().int().positive().max(100).optional() })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => listWorkflows(gh, input),
  }),
  defineApiRow({
    key: 'gh_workflow_run',
    group: 'actions',
    description:
      'Dispatch a GitHub Actions workflow run on a ref. WARNING: this triggers real automation (deploys, releases, jobs) — only dispatch workflows you understand. The workflow must have a workflow_dispatch trigger. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        workflow: z.string().min(1).describe('Workflow file name (e.g. "ci.yml") or ID'),
        ref: z.string().min(1).describe('Branch or tag to run the workflow on'),
        inputs: z
          .record(z.string(), z.string())
          .optional()
          .describe('workflow_dispatch inputs as key/value pairs'),
      })
      .strict(),
    validate: withRepo(({ workflow, ref, inputs }) => {
      if (!workflow || !ref) return { ok: false, error: 'workflow and ref are required' };
      const safe = validateFlagSafe(workflow, 'workflow');
      if (!safe.ok) return safe;
      return validateWorkflowInputNames(inputs);
    }),
    run: (gh, input) => runWorkflow(gh, input),
  }),
];
