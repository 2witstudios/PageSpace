/** GitHub Actions over the API (gh_run_*, gh_workflow_*). */
import type { GitHubClient } from './github-client';
import { json, line, repoPath, segment, type ApiOutput } from './shared';

interface WorkflowRun {
  id: number;
  status: string | null;
  conclusion: string | null;
  name: string | null;
  head_branch: string | null;
  event: string;
  created_at: string;
  display_title: string;
}

interface WorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  started_at: string | null;
  completed_at: string | null;
  steps?: { name: string; status: string; conclusion: string | null; number: number; started_at?: string | null; completed_at?: string | null }[];
}

const FAILED = ['failure', 'timed_out', 'startup_failure', 'action_required'];
const PAGE_SIZE = 100;
/** Logs are downloaded in turn; past this many the rest are only named. */
const MAX_LOGGED_JOBS = 10;

const describeRun = (run: WorkflowRun) => ({
  databaseId: run.id, status: run.status, conclusion: run.conclusion, name: run.name, headBranch: run.head_branch, displayTitle: run.display_title,
});

/** Read every page of a REST list that answers `{ [key]: [...] }`. */
async function readAll<T>(gh: GitHubClient, path: string, key: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page += 1) {
    const items = (await gh.rest<Record<string, T[]>>('GET', path, { query: { per_page: PAGE_SIZE, page } }))[key];
    all.push(...items);
    if (items.length < PAGE_SIZE) return all;
  }
}

export async function listRuns(
  gh: GitHubClient,
  { repo, branch, limit = 10, status, event }: { repo: string; branch?: string; limit?: number; status?: string; event?: string },
): Promise<ApiOutput> {
  const { workflow_runs } = await gh.rest<{ workflow_runs: WorkflowRun[] }>('GET', `${repoPath(repo)}/actions/runs`, {
    query: { per_page: limit, branch, status, event },
  });
  return json(workflow_runs.map((run) => ({ ...describeRun(run), event: run.event, createdAt: run.created_at })));
}

export async function viewRun(gh: GitHubClient, { repo, runId, log }: { repo: string; runId: number; log?: boolean }, maxBytes: number): Promise<ApiOutput> {
  const runPath = `${repoPath(repo)}/actions/runs/${runId}`;
  if (log) return failedLogs(gh, repo, await readAll<WorkflowJob>(gh, `${runPath}/jobs`, 'jobs'), maxBytes);
  const [run, jobs] = await Promise.all([gh.rest<WorkflowRun>('GET', runPath), readAll<WorkflowJob>(gh, `${runPath}/jobs`, 'jobs')]);
  return json({
    ...describeRun(run),
    jobs: jobs.map((job) => ({
      databaseId: job.id, name: job.name, status: job.status, conclusion: job.conclusion, url: job.html_url, startedAt: job.started_at, completedAt: job.completed_at,
      steps: (job.steps ?? []).map((step) => ({
        name: step.name, number: step.number, status: step.status, conclusion: step.conclusion, startedAt: step.started_at, completedAt: step.completed_at,
      })),
    })),
  });
}

/** The end of each failed job's log, where the failure is, sharing one output budget. */
async function failedLogs(gh: GitHubClient, repo: string, jobs: readonly WorkflowJob[], maxBytes: number): Promise<ApiOutput> {
  const failed = jobs.filter((job) => job.conclusion !== null && FAILED.includes(job.conclusion));
  if (failed.length === 0) {
    const running = jobs.some((job) => job.status !== 'completed');
    return line(running ? 'No job has failed so far; the run is still going.' : 'No job in this run failed.');
  }
  const logged = failed.slice(0, MAX_LOGGED_JOBS);
  const headerRoom = 1024;
  const share = Math.floor(maxBytes / logged.length) - headerRoom;
  const parts: string[] = [];
  let truncated = false;
  for (const job of logged) {
    const steps = (job.steps ?? []).filter((step) => step.conclusion !== null && FAILED.includes(step.conclusion)).map((step) => step.name);
    const log = await gh.text(`${repoPath(repo)}/actions/jobs/${job.id}/logs`, { maxBytes: share, keep: 'tail' });
    truncated ||= log.truncated;
    parts.push(`=== ${job.name}${steps.length ? ` (failed step: ${steps.join(', ')})` : ''}${log.truncated ? ' (end of the log only)' : ''} ===\n${log.text}`);
  }
  if (failed.length > logged.length) parts.push(`Also failed, without logs here: ${failed.slice(MAX_LOGGED_JOBS).map((job) => job.name).join(', ')}`);
  return { stdout: parts.join('\n'), truncated: truncated || failed.length > logged.length };
}

export async function rerunRun(gh: GitHubClient, { repo, runId, failed_only }: { repo: string; runId: number; failed_only?: boolean }): Promise<ApiOutput> {
  await gh.rest('POST', `${repoPath(repo)}/actions/runs/${runId}/${failed_only ? 'rerun-failed-jobs' : 'rerun'}`);
  return line(`Requested a rerun of ${failed_only ? 'the failed jobs of ' : ''}run ${runId}.`);
}

export async function listWorkflows(gh: GitHubClient, { repo, limit = 50 }: { repo: string; limit?: number }): Promise<ApiOutput> {
  const workflows = await readAll<{ id: number; name: string; path: string; state: string }>(gh, `${repoPath(repo)}/actions/workflows`, 'workflows');
  return json(workflows.filter(({ state }) => state === 'active').slice(0, limit).map(({ id, name, path, state }) => ({ id, name, path, state })));
}

export async function runWorkflow(
  gh: GitHubClient,
  { repo, workflow, ref, inputs }: { repo: string; workflow: string; ref: string; inputs?: Record<string, string> },
): Promise<ApiOutput> {
  // GitHub addresses a workflow by its file name or id, not its path.
  const file = workflow.slice(workflow.lastIndexOf('/') + 1);
  await gh.rest('POST', `${repoPath(repo)}/actions/workflows/${segment(file)}/dispatches`, { body: { ref, ...(inputs && { inputs }) } });
  return line(`Dispatched ${file} on ${ref}. Use gh_run_list to follow it.`);
}
