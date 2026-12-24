/** GitHub pull requests over the API (every gh_pr_* tool that needs no working tree). */
import { GitHubApiError, type GitHubClient } from './github-client';
import { addComment } from './issues';
import { found, json, line, removeLabels, repoPath, repoVariables, requireLabels, runSteps, type ApiOutput } from './shared';

interface PullRef {
  repo: string;
  number: number;
}

const LIST_PULLS_QUERY = `query($owner: String!, $name: String!, $limit: Int!, $states: [PullRequestState!]) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: $limit, states: $states, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { number title state url headRefName createdAt }
    }
  }
}`;

const VIEW_PULL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number title body state url headRefName headRefOid baseRefName mergeable
      additions deletions changedFiles reviewDecision isDraft
    }
  }
}`;

const CHECKS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100, after: $after) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name status conclusion startedAt completedAt detailsUrl
                    checkSuite { workflowRun { event workflow { name } } }
                  }
                  ... on StatusContext { context state targetUrl createdAt }
                }
                pageInfo { hasNextPage endCursor }
              }
            }
          }
        }
      }
    }
  }
}`;

const MERGE_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id url state mergeStateStatus isMergeQueueEnabled }
  }
}`;

const PULL_ID_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id url isDraft }
  }
}`;

const MERGE_MUTATION = `mutation($id: ID!, $method: PullRequestMergeMethod!) {
  mergePullRequest(input: {pullRequestId: $id, mergeMethod: $method}) { clientMutationId }
}`;

const AUTO_MERGE_MUTATION = `mutation($id: ID!, $method: PullRequestMergeMethod!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: $method}) { clientMutationId }
}`;

const READY_MUTATION = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: {pullRequestId: $id}) { clientMutationId }
}`;

const LIST_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 10) { nodes { databaseId author { login } body } }
        }
      }
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: {threadId: $threadId}) {
    thread { id isResolved }
  }
}`;

async function readPull<T>(gh: GitHubClient, query: string, { repo, number }: PullRef, variables: Record<string, unknown> = {}): Promise<T> {
  const data = await gh.graphql<{ repository: { pullRequest: T | null } | null }>(query, { ...repoVariables(repo), number, ...variables });
  return found(found(data.repository, `repository ${repo}`).pullRequest, `pull request ${repo}#${number}`);
}

// ── Checks ─────────────────────────────────────────────────────────────────

interface CheckRun {
  __typename: 'CheckRun';
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  detailsUrl: string | null;
  checkSuite: { workflowRun: { event: string; workflow: { name: string } } | null } | null;
}

interface StatusContext {
  __typename: 'StatusContext';
  context: string;
  state: string;
  targetUrl: string | null;
  createdAt: string;
}

type CheckContext = CheckRun | StatusContext;

interface ChecksPage {
  commits: {
    nodes: {
      commit: {
        statusCheckRollup: { contexts: { nodes: CheckContext[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null;
      };
    }[];
  };
}

const workflowOf = (check: CheckRun): string => check.checkSuite?.workflowRun?.workflow.name ?? '';

async function readChecks(gh: GitHubClient, pull: PullRef): Promise<CheckContext[]> {
  const contexts: CheckContext[] = [];
  let after: string | null = null;
  do {
    const page: ChecksPage = await readPull(gh, CHECKS_QUERY, pull, { after });
    const rollup = page.commits.nodes[0]?.commit.statusCheckRollup;
    if (!rollup) break;
    contexts.push(...rollup.contexts.nodes);
    after = rollup.contexts.pageInfo.hasNextPage ? rollup.contexts.pageInfo.endCursor : null;
  } while (after !== null);
  return latestOfEach(contexts);
}

/** A re-run leaves the old check beside the new one. Only the newest of each says where the pull request stands. */
function latestOfEach(contexts: readonly CheckContext[]): CheckContext[] {
  const latest = new Map<string, CheckContext>();
  const startedAt = (check: CheckContext) => (check.__typename === 'CheckRun' ? check.startedAt : check.createdAt) ?? '';
  for (const check of contexts) {
    const key = check.__typename === 'CheckRun'
      ? `run/${workflowOf(check)}/${check.checkSuite?.workflowRun?.event ?? ''}/${check.name}`
      : `status/${check.context}`;
    const seen = latest.get(key);
    if (!seen || startedAt(check) >= startedAt(seen)) latest.set(key, check);
  }
  return [...latest.values()];
}

export async function pullChecks(gh: GitHubClient, pull: PullRef): Promise<ApiOutput> {
  const checks = await readChecks(gh, pull);
  return json(checks.map((check) =>
    check.__typename === 'CheckRun'
      ? {
          name: check.name,
          state: check.status === 'COMPLETED' ? check.conclusion : check.status,
          startedAt: check.startedAt,
          completedAt: check.completedAt,
          link: check.detailsUrl,
        }
      : { name: check.context, state: check.state, startedAt: check.createdAt, completedAt: null, link: check.targetUrl },
  ));
}

// ── Reading ────────────────────────────────────────────────────────────────

export async function listPulls(
  gh: GitHubClient,
  { repo, state = 'open', limit = 30 }: { repo: string; state?: 'open' | 'closed' | 'merged' | 'all'; limit?: number },
): Promise<ApiOutput> {
  // A merged pull request is a closed one, as in the gh CLI.
  const states = { open: ['OPEN'], closed: ['CLOSED', 'MERGED'], merged: ['MERGED'], all: null }[state];
  const data = await gh.graphql<{ repository: { pullRequests: { nodes: unknown[] } } | null }>(LIST_PULLS_QUERY, { ...repoVariables(repo), limit, states });
  return json(found(data.repository, `repository ${repo}`).pullRequests.nodes);
}

export async function viewPull(gh: GitHubClient, pull: PullRef): Promise<ApiOutput> {
  const [view, checks] = await Promise.all([readPull<Record<string, unknown>>(gh, VIEW_PULL_QUERY, pull), readChecks(gh, pull)]);
  const statusCheckRollup = checks.map((check) => {
    if (check.__typename === 'StatusContext') return check;
    const { checkSuite: _suite, ...run } = check;
    return { ...run, workflowName: workflowOf(check) };
  });
  return json({ ...view, statusCheckRollup });
}

export async function pullDiff(gh: GitHubClient, { repo, number }: PullRef, maxBytes: number): Promise<ApiOutput> {
  const { text, truncated } = await gh.text(`${repoPath(repo)}/pulls/${number}`, { accept: 'application/vnd.github.diff', maxBytes, keep: 'head' });
  return { stdout: text, truncated };
}

export async function listThreads(gh: GitHubClient, { owner, repo, number }: { owner: string; repo: string; number: number }): Promise<ApiOutput> {
  return json({ data: await gh.graphql(LIST_THREADS_QUERY, { owner, name: repo, number }) });
}

// ── Changing ───────────────────────────────────────────────────────────────

/** The states GitHub merges from at once; anything else waits for its requirements. */
const MERGEABLE_NOW = ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'];

/** What `gh pr merge --auto` does: merge now when nothing blocks it, else merge once the requirements pass. */
export async function mergePull(gh: GitHubClient, { repo, number, strategy }: PullRef & { strategy: 'merge' | 'squash' | 'rebase' }): Promise<ApiOutput> {
  const pull = await readPull<{ id: string; url: string; state: string; mergeStateStatus: string; isMergeQueueEnabled: boolean }>(gh, MERGE_STATE_QUERY, { repo, number });
  if (pull.state === 'MERGED') return line(`Already merged: ${pull.url}`);
  const variables = { id: pull.id, method: strategy.toUpperCase() };
  if (!pull.isMergeQueueEnabled && MERGEABLE_NOW.includes(pull.mergeStateStatus)) {
    await gh.graphql(MERGE_MUTATION, variables);
    return line(`Merged ${pull.url}`);
  }
  await gh.graphql(AUTO_MERGE_MUTATION, variables);
  return line(`Not merged yet: ${pull.url} will merge by itself once its requirements are met.`);
}

const REVIEW_EVENTS = { approve: 'APPROVE', request_changes: 'REQUEST_CHANGES', comment: 'COMMENT' } as const;

export async function reviewPull(
  gh: GitHubClient,
  { repo, number, action, body }: PullRef & { action: keyof typeof REVIEW_EVENTS; body?: string },
): Promise<ApiOutput> {
  const review = await gh.rest<{ state: string; html_url: string }>('POST', `${repoPath(repo)}/pulls/${number}/reviews`, {
    body: { event: REVIEW_EVENTS[action], ...(body && { body }) },
  });
  return line(`${review.state} ${review.html_url}`);
}

export interface ReviewComment extends PullRef {
  body: string;
  path?: string;
  line?: number;
  side?: 'LEFT' | 'RIGHT';
  commit_id?: string;
  start_line?: number;
  start_side?: 'LEFT' | 'RIGHT';
  in_reply_to?: number;
  subject_type?: 'line' | 'file';
}

export async function commentOnReview(gh: GitHubClient, { repo, number, ...comment }: ReviewComment): Promise<ApiOutput> {
  const { id, html_url, path, line: at, commit_id, in_reply_to_id } = await gh.rest<Record<string, unknown>>(
    'POST', `${repoPath(repo)}/pulls/${number}/comments`, { body: comment },
  );
  return json({ id, html_url, path, line: at, commit_id, in_reply_to_id });
}

export interface PullEdit extends PullRef {
  title?: string;
  body?: string;
  base?: string;
  add_labels?: string[];
  remove_labels?: string[];
  add_reviewers?: string[];
}

export async function editPull(gh: GitHubClient, edit: PullEdit): Promise<ApiOutput> {
  const { repo, number, title, body, base, add_labels = [], remove_labels = [], add_reviewers = [] } = edit;
  const pullPath = `${repoPath(repo)}/pulls/${number}`;
  // "org/team" asks a team, as in the gh CLI.
  const teams = add_reviewers.filter((name) => name.includes('/')).map((name) => name.slice(name.indexOf('/') + 1));
  const people = add_reviewers.filter((name) => !name.includes('/'));
  await requireLabels(gh, repo, [...add_labels, ...remove_labels]);
  // Read first: labels go through the issue path, where a wrong number could name an issue.
  const pull = await gh.rest<{ html_url: string }>('GET', pullPath);
  await runSteps([
    (title !== undefined || body !== undefined || base !== undefined) && {
      name: 'title, body and base', run: () => gh.rest('PATCH', pullPath, { body: { title, body, base } }),
    },
    add_labels.length > 0 && { name: 'adding labels', run: () => gh.rest('POST', `${repoPath(repo)}/issues/${number}/labels`, { body: { labels: add_labels } }) },
    remove_labels.length > 0 && { name: 'removing labels', run: () => removeLabels(gh, repo, number, remove_labels) },
    add_reviewers.length > 0 && {
      name: 'requesting reviews', run: () => gh.rest('POST', `${pullPath}/requested_reviewers`, { body: { reviewers: people, team_reviewers: teams } }),
    },
  ]);
  return line(pull.html_url);
}

export async function updatePullBranch(gh: GitHubClient, { repo, number }: PullRef): Promise<ApiOutput> {
  try {
    await gh.rest('PUT', `${repoPath(repo)}/pulls/${number}/update-branch`);
    return line(`Updating the branch of ${repo}#${number} from its base.`);
  } catch (error) {
    if (error instanceof GitHubApiError && error.status === 422 && /no new commits/i.test(error.message)) {
      return line(`The branch of ${repo}#${number} is already up to date.`);
    }
    throw error;
  }
}

export async function setPullState(
  gh: GitHubClient,
  { repo, number, state, comment }: PullRef & { state: 'open' | 'closed'; comment?: string },
): Promise<ApiOutput> {
  let url = '';
  await runSteps([
    !!comment && { name: 'the comment', run: () => addComment(gh, { repo, number, body: comment }) },
    {
      name: state === 'closed' ? 'closing' : 'reopening',
      run: async () => {
        url = (await gh.rest<{ html_url: string }>('PATCH', `${repoPath(repo)}/pulls/${number}`, { body: { state } })).html_url;
      },
    },
  ]);
  return line(`${state === 'closed' ? 'Closed' : 'Reopened'} ${url}`);
}

export async function markPullReady(gh: GitHubClient, pull: PullRef): Promise<ApiOutput> {
  const { id, url, isDraft } = await readPull<{ id: string; url: string; isDraft: boolean }>(gh, PULL_ID_QUERY, pull);
  if (!isDraft) return line(`Already ready for review: ${url}`);
  await gh.graphql(READY_MUTATION, { id });
  return line(`Ready for review: ${url}`);
}

export async function resolveThread(gh: GitHubClient, threadId: string): Promise<ApiOutput> {
  return json({ data: await gh.graphql(RESOLVE_THREAD_MUTATION, { threadId }) });
}
