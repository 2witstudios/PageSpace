/** What each API-only gh tool asks of GitHub and what it reports, through the real tool rows. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SANDBOX_GIT_TOOL_ROWS } from '../../tools/registry';
import { GitHubApiError, type GitHubClient } from '../github-client';

type RestCall = [method: string, path: string, options?: { query?: unknown; body?: unknown }];

const rest = vi.fn();
const text = vi.fn();
const graphql = vi.fn();
const gh = { rest, text, graphql } as unknown as GitHubClient;

async function run(key: string, input: unknown): Promise<string> {
  const row = SANDBOX_GIT_TOOL_ROWS.find((candidate) => candidate.key === key);
  if (row?.exec !== 'api') throw new Error(`${key} is not an API-only row`);
  return (await row.run(gh, row.schema.parse(input))).stdout;
}
const parsed = async (key: string, input: unknown) => JSON.parse(await run(key, input)) as unknown;
const calls = () => (rest.mock.calls as RestCall[]).map(([method, path]) => `${method} ${path}`);
const notFound = () => new GitHubApiError('GitHub returned 404: Not Found', 404);

/** Answer REST calls by "METHOD path"; anything else is a test mistake. */
function answerRest(answers: Record<string, unknown>) {
  rest.mockImplementation(async (method: string, path: string) => {
    const answer = answers[`${method} ${path}`];
    if (answer === undefined) throw new Error(`unexpected ${method} ${path}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

beforeEach(() => vi.resetAllMocks());

describe('issues', () => {
  it('create refuses a label the repository does not have, before creating anything', async () => {
    answerRest({ 'GET /repos/o/r/labels/bug': {}, 'GET /repos/o/r/labels/typo%20here': notFound() });
    await expect(run('gh_issue_create', { repo: 'o/r', title: 't', body: 'b', labels: ['bug', 'typo here'] })).rejects.toThrow('no label "typo here"');
    expect(calls()).not.toContain('POST /repos/o/r/issues');
  });

  it('list reads issues only, newest first, with flat labels', async () => {
    graphql.mockResolvedValue({ repository: { issues: { nodes: [{ number: 1, labels: { nodes: [{ name: 'bug' }] } }] } } });
    expect(await parsed('gh_issue_list', { repo: 'o/r', state: 'closed', limit: 5 })).toEqual([{ number: 1, labels: [{ name: 'bug' }] }]);
    expect(graphql).toHaveBeenCalledWith(expect.any(String), { owner: 'o', name: 'r', limit: 5, states: ['CLOSED'] });
  });

  it('view reads every page of comments', async () => {
    const page = (body: string, hasNextPage: boolean) => ({
      repository: { issue: { number: 1, labels: { nodes: [] }, assignees: { nodes: [] }, comments: { nodes: [{ body }], pageInfo: { hasNextPage, endCursor: 'c1' } } } },
    });
    graphql.mockResolvedValueOnce(page('one', true)).mockResolvedValueOnce(page('two', false));
    expect(await parsed('gh_issue_view', { repo: 'o/r', number: 1 })).toEqual({ number: 1, labels: [], assignees: [], comments: [{ body: 'one' }, { body: 'two' }] });
    expect(graphql.mock.calls[1][1]).toMatchObject({ after: 'c1' });
  });

  it('view says when the issue is not there', async () => {
    graphql.mockResolvedValue({ repository: { issue: null } });
    await expect(run('gh_issue_view', { repo: 'o/r', number: 9 })).rejects.toThrow('no issue o/r#9');
  });

  it('edit makes each change, and a label that is not on the issue is already removed', async () => {
    answerRest({
      'GET /repos/o/r/labels/a': {}, 'GET /repos/o/r/labels/b': {}, 'GET /user': { login: 'Me' },
      'GET /repos/o/r/issues/1': { html_url: 'https://github.com/o/r/issues/1' },
      'PATCH /repos/o/r/issues/1': {}, 'POST /repos/o/r/issues/1/labels': [], 'DELETE /repos/o/r/issues/1/labels/b': notFound(),
      'POST /repos/o/r/issues/1/assignees': { assignees: [{ login: 'Me' }] }, 'DELETE /repos/o/r/issues/1/assignees': {},
    });
    expect(await run('gh_issue_edit', { repo: 'o/r', number: 1, body: '', add_labels: ['a'], remove_labels: ['b'], add_assignees: ['@me'], remove_assignees: ['x'] }))
      .toBe('https://github.com/o/r/issues/1\n');
    expect(rest).toHaveBeenCalledWith('PATCH', '/repos/o/r/issues/1', { body: { title: undefined, body: '' } });
    expect(rest).toHaveBeenCalledWith('DELETE', '/repos/o/r/issues/1/assignees', { body: { assignees: ['x'] } });
  });

  it('edit reports an assignee GitHub silently skipped, and what was already done', async () => {
    answerRest({
      'GET /repos/o/r/issues/1': { html_url: 'u' }, 'PATCH /repos/o/r/issues/1': {}, 'POST /repos/o/r/issues/1/assignees': { assignees: [] },
    });
    await expect(run('gh_issue_edit', { repo: 'o/r', number: 1, title: 't', add_assignees: ['stranger'] }))
      .rejects.toThrow(/did not assign stranger.*failed at: adding assignees\. Already done: title and body/);
  });

  it('close comments first, then closes with the reason', async () => {
    answerRest({ 'POST /repos/o/r/issues/1/comments': { html_url: 'c' }, 'PATCH /repos/o/r/issues/1': { html_url: 'i' } });
    expect(await run('gh_issue_close', { repo: 'o/r', number: 1, comment: 'done', reason: 'not_planned' })).toBe('Closed i\n');
    expect(rest.mock.calls).toEqual([
      ['POST', '/repos/o/r/issues/1/comments', { body: { body: 'done' } }],
      ['PATCH', '/repos/o/r/issues/1', { body: { state: 'closed', state_reason: 'not_planned' } }],
    ]);
  });

  it('close says the comment is already posted when closing fails', async () => {
    answerRest({ 'POST /repos/o/r/issues/1/comments': { html_url: 'c' }, 'PATCH /repos/o/r/issues/1': notFound() });
    await expect(run('gh_issue_close', { repo: 'o/r', number: 1, comment: 'done' })).rejects.toThrow('Already done: the comment');
  });

  it('reopen and comment', async () => {
    answerRest({ 'PATCH /repos/o/r/issues/1': { html_url: 'i' }, 'POST /repos/o/r/issues/1/comments': { html_url: 'c' } });
    expect(await run('gh_issue_reopen', { repo: 'o/r', number: 1 })).toBe('Reopened i\n');
    expect(await run('gh_issue_comment', { repo: 'o/r', number: 1, body: 'hi' })).toBe('c\n');
  });
});

describe('pull requests', () => {
  const pull = { repo: 'o/r', number: 3 };
  const onPull = (fields: unknown) => ({ repository: { pullRequest: fields } });
  const checksPage = (nodes: unknown[], endCursor: string | null = null) =>
    onPull({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } } } }] } });
  const checkRun = (name: string, over: Record<string, unknown> = {}) => ({
    __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z', detailsUrl: 'l',
    checkSuite: { workflowRun: { event: 'pull_request', workflow: { name: 'CI' } } }, ...over,
  });

  it.each([['closed', ['CLOSED', 'MERGED']], ['merged', ['MERGED']], ['open', ['OPEN']], ['all', null]])('list %s asks for %j', async (state, states) => {
    graphql.mockResolvedValue({ repository: { pullRequests: { nodes: [{ number: 3 }] } } });
    expect(await parsed('gh_pr_list', { repo: 'o/r', state })).toEqual([{ number: 3 }]);
    expect(graphql.mock.calls[0][1]).toMatchObject({ states, limit: 30 });
  });

  it('checks reads every page, keeps the newest of a re-run check, and reports a running one as running', async () => {
    graphql
      .mockResolvedValueOnce(checksPage([checkRun('unit', { conclusion: 'FAILURE' }), checkRun('lint', { status: 'IN_PROGRESS', conclusion: null })], 'next'))
      .mockResolvedValueOnce(checksPage([
        checkRun('unit', { startedAt: '2026-01-02T00:00:00Z' }),
        { __typename: 'StatusContext', context: 'deploy', state: 'PENDING', targetUrl: 'd', createdAt: '2026-01-01T00:00:00Z' },
      ]));
    expect(await parsed('gh_pr_checks', pull)).toEqual([
      expect.objectContaining({ name: 'unit', state: 'SUCCESS' }),
      expect.objectContaining({ name: 'lint', state: 'IN_PROGRESS' }),
      expect.objectContaining({ name: 'deploy', state: 'PENDING', link: 'd' }),
    ]);
  });

  it('checks answers an empty list when nothing has reported', async () => {
    graphql.mockResolvedValue(onPull({ commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }));
    expect(await parsed('gh_pr_checks', pull)).toEqual([]);
  });

  it('view carries the head sha and the checks', async () => {
    graphql.mockImplementation(async (query: string) =>
      query.includes('statusCheckRollup') ? checksPage([checkRun('unit')]) : onPull({ number: 3, headRefOid: 'abc' }));
    expect(await parsed('gh_pr_view', pull)).toMatchObject({ number: 3, headRefOid: 'abc', statusCheckRollup: [{ name: 'unit', workflowName: 'CI' }] });
  });

  it('diff asks GitHub for the diff itself', async () => {
    text.mockResolvedValue({ text: 'diff --git', truncated: false });
    expect(await run('gh_pr_diff', pull)).toBe('diff --git');
    expect(text).toHaveBeenCalledWith('/repos/o/r/pulls/3', expect.objectContaining({ accept: 'application/vnd.github.diff' }));
  });

  describe('merge does what gh pr merge --auto does', () => {
    const merge = async (state: Record<string, unknown>) => {
      graphql.mockResolvedValueOnce(onPull({ id: 'PR_1', url: 'u', state: 'OPEN', isMergeQueueEnabled: false, ...state })).mockResolvedValue({});
      const out = await run('gh_pr_merge', { ...pull, strategy: 'squash' });
      return { out, mutation: graphql.mock.calls[1]?.[0] as string | undefined, variables: graphql.mock.calls[1]?.[1] };
    };

    it.each(['CLEAN', 'HAS_HOOKS', 'UNSTABLE'])('merges now when %s', async (mergeStateStatus) => {
      const { out, mutation, variables } = await merge({ mergeStateStatus });
      expect(out).toBe('Merged u\n');
      expect(mutation).toContain('mergePullRequest(');
      expect(variables).toEqual({ id: 'PR_1', method: 'SQUASH' });
    });

    it.each([{ mergeStateStatus: 'BLOCKED' }, { mergeStateStatus: 'CLEAN', isMergeQueueEnabled: true }])('waits, and says it has not merged, for %j', async (state) => {
      const { out, mutation } = await merge(state);
      expect(out).toContain('Not merged yet');
      expect(mutation).toContain('enablePullRequestAutoMerge(');
    });

    it('does nothing to a merged pull request', async () => {
      const { out, mutation } = await merge({ state: 'MERGED', mergeStateStatus: 'UNKNOWN' });
      expect(out).toBe('Already merged: u\n');
      expect(mutation).toBeUndefined();
    });
  });

  it('review submits the verdict', async () => {
    answerRest({ 'POST /repos/o/r/pulls/3/reviews': { state: 'CHANGES_REQUESTED', html_url: 'v' } });
    expect(await run('gh_pr_review', { ...pull, action: 'request_changes', body: 'no' })).toBe('CHANGES_REQUESTED v\n');
    expect(rest.mock.calls[0][2]).toEqual({ body: { event: 'REQUEST_CHANGES', body: 'no' } });
  });

  it('a review comment sends its position and not the repo or number', async () => {
    answerRest({ 'POST /repos/o/r/pulls/3/comments': { id: 1, html_url: 'v', user: 'dropped' } });
    expect(await parsed('gh_pr_review_comment', { ...pull, body: 'b', path: 'a.ts', line: 2, side: 'RIGHT', commit_id: 'abc' })).toEqual({ id: 1, html_url: 'v' });
    expect(rest.mock.calls[0][2]).toEqual({ body: { body: 'b', path: 'a.ts', line: 2, side: 'RIGHT', commit_id: 'abc' } });
  });

  it('edit asks people and teams for review', async () => {
    answerRest({ 'GET /repos/o/r/pulls/3': { html_url: 'p' }, 'PATCH /repos/o/r/pulls/3': {}, 'POST /repos/o/r/pulls/3/requested_reviewers': {} });
    expect(await run('gh_pr_edit', { ...pull, base: 'main', add_reviewers: ['ann', 'org/core'] })).toBe('p\n');
    expect(rest).toHaveBeenCalledWith('POST', '/repos/o/r/pulls/3/requested_reviewers', { body: { reviewers: ['ann'], team_reviewers: ['core'] } });
  });

  it('edit never labels an issue that shares the number', async () => {
    answerRest({ 'GET /repos/o/r/labels/a': {}, 'GET /repos/o/r/pulls/3': notFound() });
    await expect(run('gh_pr_edit', { ...pull, add_labels: ['a'] })).rejects.toThrow('404');
    expect(calls().some((call) => call.startsWith('POST'))).toBe(false);
  });

  it('update_branch treats an up-to-date branch as done, and nothing else', async () => {
    const path = 'PUT /repos/o/r/pulls/3/update-branch';
    answerRest({ [path]: new GitHubApiError('GitHub returned 422: There are no new commits on the base branch.', 422) });
    expect(await run('gh_pr_update_branch', pull)).toContain('already up to date');
    answerRest({ [path]: new GitHubApiError('GitHub returned 422: merge conflict', 422) });
    await expect(run('gh_pr_update_branch', pull)).rejects.toThrow('merge conflict');
  });

  it('close, reopen and comment', async () => {
    answerRest({ 'PATCH /repos/o/r/pulls/3': { html_url: 'p' }, 'POST /repos/o/r/issues/3/comments': { html_url: 'c' } });
    expect(await run('gh_pr_close', { ...pull, comment: 'bye' })).toBe('Closed p\n');
    expect(await run('gh_pr_reopen', pull)).toBe('Reopened p\n');
    expect(await run('gh_pr_comment', { ...pull, body: 'hi' })).toBe('c\n');
    expect(rest.mock.calls.filter(([method]) => method === 'PATCH').map(([, , options]) => options)).toEqual([{ body: { state: 'closed' } }, { body: { state: 'open' } }]);
  });

  it('ready marks a draft, and leaves a ready one alone', async () => {
    graphql.mockResolvedValueOnce(onPull({ id: 'PR_1', url: 'u', isDraft: true })).mockResolvedValueOnce({});
    expect(await run('gh_pr_ready', pull)).toBe('Ready for review: u\n');
    expect(graphql.mock.calls[1][1]).toEqual({ id: 'PR_1' });
    graphql.mockReset().mockResolvedValueOnce(onPull({ id: 'PR_1', url: 'u', isDraft: false }));
    expect(await run('gh_pr_ready', pull)).toBe('Already ready for review: u\n');
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it('threads pass their input as variables, never inside the query', async () => {
    graphql.mockResolvedValue({ thread: 1 });
    expect(await parsed('gh_pr_thread_list', { owner: 'o"', repo: 'r}', number: 3 })).toEqual({ data: { thread: 1 } });
    expect(await parsed('gh_pr_thread_resolve', { thread_id: 'T_"x' })).toEqual({ data: { thread: 1 } });
    expect(graphql.mock.calls[0]).toEqual([expect.not.stringContaining('o"'), { owner: 'o"', name: 'r}', number: 3 }]);
    expect(graphql.mock.calls[1]).toEqual([expect.not.stringContaining('T_"x'), { threadId: 'T_"x' }]);
  });
});

describe('actions', () => {
  const job = (id: number, conclusion: string | null, status = 'completed') => ({ id, name: `job-${id}`, status, conclusion, html_url: 'j', started_at: null, completed_at: null, steps: [{ name: 'Test', number: 1, status, conclusion }] });

  it('run_list passes the filters', async () => {
    rest.mockResolvedValue({ workflow_runs: [{ id: 5, status: 'completed', conclusion: 'success', name: 'CI', head_branch: 'b', event: 'push', created_at: 'c', display_title: 'd' }] });
    expect(await parsed('gh_run_list', { repo: 'o/r', branch: 'b', status: 'completed' })).toEqual([
      { databaseId: 5, status: 'completed', conclusion: 'success', name: 'CI', headBranch: 'b', displayTitle: 'd', event: 'push', createdAt: 'c' },
    ]);
    expect(rest).toHaveBeenCalledWith('GET', '/repos/o/r/actions/runs', { query: { per_page: 10, branch: 'b', status: 'completed', event: undefined } });
  });

  it('run_view reads every page of jobs', async () => {
    rest.mockImplementation(async (_method: string, path: string, options?: { query: { page: number } }) => {
      if (!path.endsWith('/jobs')) return { id: 5, name: 'CI' };
      return { jobs: options!.query.page === 1 ? Array.from({ length: 100 }, (_, i) => job(i, 'success')) : [job(100, 'failure')] };
    });
    const view = (await parsed('gh_run_view', { repo: 'o/r', runId: 5 })) as { databaseId: number; jobs: { conclusion: string }[] };
    expect(view.databaseId).toBe(5);
    expect(view.jobs).toHaveLength(101);
    expect(view.jobs[100].conclusion).toBe('failure');
  });

  it('run_view with log reads the end of the failed jobs\' logs only', async () => {
    rest.mockResolvedValue({ jobs: [job(1, 'success'), job(2, 'failure')] });
    text.mockResolvedValue({ text: 'boom', truncated: true });
    const out = await run('gh_run_view', { repo: 'o/r', runId: 5, log: true });
    expect(out).toContain('job-2 (failed step: Test) (end of the log only)');
    expect(out).toContain('boom');
    expect(text.mock.calls).toEqual([['/repos/o/r/actions/jobs/2/logs', expect.objectContaining({ keep: 'tail' })]]);
  });

  it('run_view with log downloads at most ten logs and names the rest', async () => {
    rest.mockResolvedValue({ jobs: Array.from({ length: 12 }, (_, i) => job(i, 'failure')) });
    text.mockResolvedValue({ text: 'x', truncated: false });
    expect(await run('gh_run_view', { repo: 'o/r', runId: 5, log: true })).toContain('Also failed, without logs here: job-10, job-11');
    expect(text).toHaveBeenCalledTimes(10);
  });

  it('run_view with log says when nothing failed, and when the run is not over', async () => {
    rest.mockResolvedValue({ jobs: [job(1, 'success')] });
    expect(await run('gh_run_view', { repo: 'o/r', runId: 5, log: true })).toBe('No job in this run failed.\n');
    rest.mockResolvedValue({ jobs: [job(1, null, 'in_progress')] });
    expect(await run('gh_run_view', { repo: 'o/r', runId: 5, log: true })).toContain('still going');
  });

  it('run_rerun chooses all jobs or the failed ones', async () => {
    rest.mockResolvedValue(null);
    await run('gh_run_rerun', { repo: 'o/r', runId: 5 });
    await run('gh_run_rerun', { repo: 'o/r', runId: 5, failed_only: true });
    expect(calls()).toEqual(['POST /repos/o/r/actions/runs/5/rerun', 'POST /repos/o/r/actions/runs/5/rerun-failed-jobs']);
  });

  it('workflow_list leaves out disabled workflows', async () => {
    rest.mockResolvedValue({ workflows: [{ id: 1, name: 'CI', path: 'p', state: 'active', extra: 1 }, { id: 2, name: 'Old', path: 'q', state: 'disabled_manually' }] });
    expect(await parsed('gh_workflow_list', { repo: 'o/r' })).toEqual([{ id: 1, name: 'CI', path: 'p', state: 'active' }]);
  });

  it('workflow_run dispatches by file name, and refuses a name that would change the path', async () => {
    rest.mockResolvedValue(null);
    await run('gh_workflow_run', { repo: 'o/r', workflow: '.github/workflows/ci.yml', ref: 'main', inputs: { env: 'x' } });
    expect(rest.mock.calls).toEqual([['POST', '/repos/o/r/actions/workflows/ci.yml/dispatches', { body: { ref: 'main', inputs: { env: 'x' } } }]]);
    await expect(run('gh_workflow_run', { repo: 'o/r', workflow: '..', ref: 'main' })).rejects.toThrow('not a name');
    expect(rest).toHaveBeenCalledTimes(1);
  });
});

describe('repositories, labels and search', () => {
  it('repo_view and repo_list', async () => {
    graphql.mockResolvedValueOnce({ repository: { nameWithOwner: 'o/r' } });
    expect(await parsed('gh_repo_view', { repo: 'o/r' })).toEqual({ nameWithOwner: 'o/r' });
    graphql.mockResolvedValueOnce({ viewer: { repositories: { nodes: [1] } } });
    expect(await parsed('gh_repo_list', {})).toEqual([1]);
    graphql.mockResolvedValueOnce({ repositoryOwner: null });
    await expect(run('gh_repo_list', { owner: 'ghost' })).rejects.toThrow('user or organization ghost');
  });

  it('repo_create is private unless public was chosen; repo_fork forks', async () => {
    rest.mockResolvedValue({ html_url: 'u' });
    await run('gh_repo_create', { name: 'a', visibility: 'private' });
    await run('gh_repo_create', { name: 'b', visibility: 'public', description: 'd' });
    await run('gh_repo_fork', { repo: 'o/r' });
    expect(rest.mock.calls).toEqual([
      ['POST', '/user/repos', { body: { name: 'a', private: true } }],
      ['POST', '/user/repos', { body: { name: 'b', private: false, description: 'd' } }],
      ['POST', '/repos/o/r/forks'],
    ]);
  });

  it('label_list keeps name, description and color', async () => {
    rest.mockResolvedValue([{ id: 1, name: 'bug', description: null, color: 'red' }]);
    expect(await parsed('gh_label_list', { repo: 'o/r' })).toEqual([{ name: 'bug', description: null, color: 'red' }]);
  });

  it('search tells issues from pull requests and shapes each kind of hit', async () => {
    const hit = { number: 1, title: 't', state: 'closed', html_url: 'u', repository_url: 'https://api.github.com/repos/o/r' };
    rest.mockResolvedValueOnce({ items: [{ ...hit, pull_request: { merged_at: 'x' } }] });
    expect(await parsed('gh_search', { type: 'prs', query: 'repo:o/r fix' })).toEqual([{ number: 1, title: 't', state: 'merged', url: 'u', repository: { name: 'r', nameWithOwner: 'o/r' } }]);
    rest.mockResolvedValueOnce({ items: [hit] });
    expect(await parsed('gh_search', { type: 'issues', query: 'fix', limit: 3 })).toMatchObject([{ state: 'closed' }]);
    rest.mockResolvedValueOnce({ items: [{ path: 'a.ts', html_url: 'u', repository: { name: 'r', full_name: 'o/r' } }] });
    expect(await parsed('gh_search', { type: 'code', query: 'x' })).toEqual([{ repository: { name: 'r', nameWithOwner: 'o/r' }, path: 'a.ts', url: 'u' }]);
    expect((rest.mock.calls as RestCall[]).map(([, path, options]) => [path, options?.query])).toEqual([
      ['/search/issues', { q: 'repo:o/r fix type:pr', per_page: 20 }],
      ['/search/issues', { q: 'fix type:issue', per_page: 3 }],
      ['/search/code', { q: 'x', per_page: 20 }],
    ]);
  });
});
