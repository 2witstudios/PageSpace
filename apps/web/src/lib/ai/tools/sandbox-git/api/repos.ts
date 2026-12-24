/** GitHub repositories, labels and search over the API. */
import type { GitHubClient } from './github-client';
import { found, json, line, repoPath, repoVariables, type ApiOutput } from './shared';

const VIEW_REPO_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { nameWithOwner description defaultBranchRef { name } visibility url isFork }
}`;

const REPO_LIST_FIELDS = `repositories(first: $limit, ownerAffiliations: OWNER, orderBy: {field: PUSHED_AT, direction: DESC}) {
      nodes { nameWithOwner description visibility updatedAt url }
    }`;

const OWN_REPOS_QUERY = `query($limit: Int!) {
  viewer { ${REPO_LIST_FIELDS} }
}`;

const OWNER_REPOS_QUERY = `query($limit: Int!, $owner: String!) {
  repositoryOwner(login: $owner) { ${REPO_LIST_FIELDS} }
}`;

export async function viewRepo(gh: GitHubClient, repo: string): Promise<ApiOutput> {
  const data = await gh.graphql<{ repository: unknown }>(VIEW_REPO_QUERY, { ...repoVariables(repo) });
  return json(found(data.repository, `repository ${repo}`));
}

export async function listRepos(gh: GitHubClient, { owner, limit = 30 }: { owner?: string; limit?: number }): Promise<ApiOutput> {
  type Listing = { repositories: { nodes: unknown[] } } | null;
  const listing = owner
    ? found((await gh.graphql<{ repositoryOwner: Listing }>(OWNER_REPOS_QUERY, { limit, owner })).repositoryOwner, `user or organization ${owner}`)
    : found((await gh.graphql<{ viewer: Listing }>(OWN_REPOS_QUERY, { limit })).viewer, 'connected account');
  return json(listing.repositories.nodes);
}

export async function forkRepo(gh: GitHubClient, repo: string): Promise<ApiOutput> {
  const fork = await gh.rest<{ html_url: string }>('POST', `${repoPath(repo)}/forks`);
  return line(fork.html_url);
}

export async function createRepo(
  gh: GitHubClient,
  { name, visibility, description }: { name: string; visibility: 'private' | 'public'; description?: string },
): Promise<ApiOutput> {
  const repo = await gh.rest<{ html_url: string }>('POST', '/user/repos', {
    body: { name, private: visibility !== 'public', ...(description && { description }) },
  });
  return line(repo.html_url);
}

export async function listLabels(gh: GitHubClient, { repo, limit = 50 }: { repo: string; limit?: number }): Promise<ApiOutput> {
  const labels = await gh.rest<{ name: string; description: string | null; color: string }[]>('GET', `${repoPath(repo)}/labels`, { query: { per_page: limit } });
  return json(labels.map(({ name, description, color }) => ({ name, description, color })));
}

interface CodeHit {
  path: string;
  html_url: string;
  repository: { name: string; full_name: string };
}

interface IssueHit {
  number: number;
  title: string;
  state: string;
  html_url: string;
  repository_url: string;
  pull_request?: { merged_at?: string | null };
}

interface RepoHit {
  full_name: string;
  description: string | null;
  html_url: string;
}

const repositoryOf = (nameWithOwner: string) => ({ name: nameWithOwner.slice(nameWithOwner.indexOf('/') + 1), nameWithOwner });

export async function searchGitHub(
  gh: GitHubClient,
  { type, query, limit = 20 }: { type: 'code' | 'issues' | 'prs' | 'repos'; query: string; limit?: number },
): Promise<ApiOutput> {
  const search = async <T>(kind: string, q: string) => (await gh.rest<{ items: T[] }>('GET', `/search/${kind}`, { query: { q, per_page: limit } })).items;
  if (type === 'code') {
    const hits = await search<CodeHit>('code', query);
    return json(hits.map((hit) => ({ repository: repositoryOf(hit.repository.full_name), path: hit.path, url: hit.html_url })));
  }
  if (type === 'repos') {
    const hits = await search<RepoHit>('repositories', query);
    return json(hits.map((hit) => ({ fullName: hit.full_name, description: hit.description, url: hit.html_url })));
  }
  const hits = await search<IssueHit>('issues', `${query} type:${type === 'prs' ? 'pr' : 'issue'}`);
  return json(hits.map((hit) => ({
    number: hit.number,
    title: hit.title,
    state: hit.pull_request?.merged_at ? 'merged' : hit.state,
    url: hit.html_url,
    repository: repositoryOf(hit.repository_url.slice(hit.repository_url.indexOf('/repos/') + '/repos/'.length)),
  })));
}
