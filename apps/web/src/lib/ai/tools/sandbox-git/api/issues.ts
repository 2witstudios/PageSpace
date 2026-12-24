/** GitHub issues over the API (gh_issue_*). Pure sequencing over the injected client. */
import type { GitHubClient } from './github-client';
import { GitHubApiError } from './github-client';
import { found, json, line, removeLabels, repoPath, repoVariables, requireLabels, runSteps, type ApiOutput } from './shared';

const LABEL_FIELDS = 'labels(first: 100) { nodes { id name description color } }';

const LIST_ISSUES_QUERY = `query($owner: String!, $name: String!, $limit: Int!, $states: [IssueState!]) {
  repository(owner: $owner, name: $name) {
    issues(first: $limit, states: $states, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { number title state url createdAt ${LABEL_FIELDS} }
    }
  }
}`;

const VIEW_ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number title body state url ${LABEL_FIELDS}
      assignees(first: 100) { nodes { id login name } }
      comments(first: 100, after: $after) {
        nodes { id author { login } authorAssociation body createdAt url }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

/** 1000 comments is far past what one tool result can hold. */
const MAX_COMMENT_PAGES = 10;

interface Nodes<T> {
  nodes: T[];
}

interface IssueNode {
  labels: Nodes<unknown>;
  [field: string]: unknown;
}

interface IssueDetail extends IssueNode {
  assignees: Nodes<unknown>;
  comments: Nodes<unknown> & { pageInfo: { hasNextPage: boolean; endCursor: string | null } };
}

export async function createIssue(
  gh: GitHubClient,
  { repo, title, body, labels }: { repo: string; title: string; body: string; labels?: string[] },
): Promise<ApiOutput> {
  if (labels?.length) await requireLabels(gh, repo, labels);
  const issue = await gh.rest<{ html_url: string }>('POST', `${repoPath(repo)}/issues`, {
    body: { title, body, ...(labels?.length && { labels }) },
  });
  return line(issue.html_url);
}

export async function listIssues(
  gh: GitHubClient,
  { repo, state = 'open', limit = 30 }: { repo: string; state?: 'open' | 'closed' | 'all'; limit?: number },
): Promise<ApiOutput> {
  const data = await gh.graphql<{ repository: { issues: Nodes<IssueNode> } | null }>(LIST_ISSUES_QUERY, {
    ...repoVariables(repo),
    limit,
    states: state === 'all' ? null : [state.toUpperCase()],
  });
  const { issues } = found(data.repository, `repository ${repo}`);
  return json(issues.nodes.map((issue) => ({ ...issue, labels: issue.labels.nodes })));
}

export async function viewIssue(gh: GitHubClient, { repo, number }: { repo: string; number: number }): Promise<ApiOutput> {
  const comments: unknown[] = [];
  let after: string | null = null;
  for (let page = 1; ; page += 1) {
    const data: { repository: { issue: IssueDetail | null } | null } = await gh.graphql(VIEW_ISSUE_QUERY, { ...repoVariables(repo), number, after });
    const issue = found(found(data.repository, `repository ${repo}`).issue, `issue ${repo}#${number}`);
    comments.push(...issue.comments.nodes);
    const { hasNextPage, endCursor } = issue.comments.pageInfo;
    if (hasNextPage && page < MAX_COMMENT_PAGES) {
      after = endCursor;
      continue;
    }
    return json({ ...issue, labels: issue.labels.nodes, assignees: issue.assignees.nodes, comments, ...(hasNextPage && { moreComments: true }) });
  }
}

/** A comment on an issue or a pull request's conversation: GitHub keeps both on the issue. */
export async function addComment(
  gh: GitHubClient,
  { repo, number, body }: { repo: string; number: number; body: string },
): Promise<ApiOutput> {
  const comment = await gh.rest<{ html_url: string }>('POST', `${repoPath(repo)}/issues/${number}/comments`, { body: { body } });
  return line(comment.html_url);
}

export interface IssueEdit {
  repo: string;
  number: number;
  title?: string;
  body?: string;
  add_labels?: string[];
  remove_labels?: string[];
  add_assignees?: string[];
  remove_assignees?: string[];
}

export async function editIssue(gh: GitHubClient, edit: IssueEdit): Promise<ApiOutput> {
  const { repo, number, title, body, add_labels = [], remove_labels = [], add_assignees = [], remove_assignees = [] } = edit;
  const issuePath = `${repoPath(repo)}/issues/${number}`;
  await requireLabels(gh, repo, [...add_labels, ...remove_labels]);
  const [assign, unassign] = await Promise.all([resolveLogins(gh, add_assignees), resolveLogins(gh, remove_assignees)]);
  // Read first: a wrong number must fail before any step runs.
  const issue = await gh.rest<{ html_url: string }>('GET', issuePath);
  await runSteps([
    (title !== undefined || body !== undefined) && { name: 'title and body', run: () => gh.rest('PATCH', issuePath, { body: { title, body } }) },
    add_labels.length > 0 && { name: 'adding labels', run: () => gh.rest('POST', `${issuePath}/labels`, { body: { labels: add_labels } }) },
    remove_labels.length > 0 && { name: 'removing labels', run: () => removeLabels(gh, repo, number, remove_labels) },
    assign.length > 0 && { name: 'adding assignees', run: () => assignAll(gh, issuePath, assign) },
    unassign.length > 0 && { name: 'removing assignees', run: () => gh.rest('DELETE', `${issuePath}/assignees`, { body: { assignees: unassign } }) },
  ]);
  return line(issue.html_url);
}

/** "@me" is the connected account, as in the gh CLI. */
async function resolveLogins(gh: GitHubClient, logins: readonly string[]): Promise<string[]> {
  if (!logins.includes('@me')) return [...logins];
  const { login } = await gh.rest<{ login: string }>('GET', '/user');
  return logins.map((name) => (name === '@me' ? login : name));
}

/** GitHub silently skips people who cannot be assigned; say so rather than report success. */
async function assignAll(gh: GitHubClient, issuePath: string, logins: readonly string[]): Promise<void> {
  const { assignees } = await gh.rest<{ assignees: { login: string }[] }>('POST', `${issuePath}/assignees`, { body: { assignees: logins } });
  const assigned = new Set(assignees.map(({ login }) => login.toLowerCase()));
  const skipped = logins.filter((login) => !assigned.has(login.toLowerCase()));
  if (skipped.length > 0) throw new GitHubApiError(`GitHub did not assign ${skipped.join(', ')}: they cannot be assigned in this repository.`, 422);
}

/** Close or reopen an issue, posting the closing comment first. */
export async function setIssueState(
  gh: GitHubClient,
  { repo, number, state, comment, reason }: { repo: string; number: number; state: 'open' | 'closed'; comment?: string; reason?: 'completed' | 'not_planned' },
): Promise<ApiOutput> {
  let url = '';
  await runSteps([
    !!comment && { name: 'the comment', run: () => addComment(gh, { repo, number, body: comment }) },
    {
      name: state === 'closed' ? 'closing' : 'reopening',
      run: async () => {
        const issue = await gh.rest<{ html_url: string }>('PATCH', `${repoPath(repo)}/issues/${number}`, {
          body: { state, ...(reason && { state_reason: reason }) },
        });
        url = issue.html_url;
      },
    },
  ]);
  return line(`${state === 'closed' ? 'Closed' : 'Reopened'} ${url}`);
}
