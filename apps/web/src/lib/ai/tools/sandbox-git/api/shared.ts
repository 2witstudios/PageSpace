/** What the GitHub API operations share: output shapes, paths, labels, and multi-step edits. */
import { GitHubApiError, type GitHubClient } from './github-client';

/** What a tool returns as stdout. JSON answers use the field names `gh --json` uses. */
export interface ApiOutput {
  stdout: string;
  truncated?: boolean;
}

export const json = (value: unknown): ApiOutput => ({ stdout: JSON.stringify(value) });
export const line = (text: string): ApiOutput => ({ stdout: `${text}\n` });

/**
 * One path segment from free text. Encoding leaves dots alone, and a "." or ".."
 * segment would be resolved away into a different endpoint.
 */
export function segment(value: string): string {
  if (/^\.{1,2}$/.test(value)) throw new GitHubApiError(`"${value}" is not a name GitHub can have.`);
  return encodeURIComponent(value);
}

/** `repo` was validated as "owner/name" (validateRepoSlug) before any operation runs. */
export const repoPath = (repo: string): string => `/repos/${repo}`;

export function repoVariables(repo: string): { owner: string; name: string } {
  const [owner, name] = repo.split('/');
  return { owner, name };
}

/** GraphQL answers null for a repository the account cannot see. */
export function found<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new GitHubApiError(`GitHub found no ${what}, or the connected account cannot see it.`, 404);
  return value;
}

/**
 * GitHub's REST API creates a label that does not exist. A mistyped name must be
 * refused instead, so every named label is looked up before anything is changed.
 */
export async function requireLabels(gh: GitHubClient, repo: string, names: readonly string[]): Promise<void> {
  for (const name of new Set(names)) {
    try {
      await gh.rest('GET', `${repoPath(repo)}/labels/${segment(name)}`);
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        throw new GitHubApiError(`${repo} has no label "${name}". Nothing was changed. Use gh_label_list to see its labels.`, 404);
      }
      throw error;
    }
  }
}

export async function removeLabels(gh: GitHubClient, repo: string, number: number, names: readonly string[]): Promise<void> {
  for (const name of new Set(names)) {
    try {
      await gh.rest('DELETE', `${repoPath(repo)}/issues/${number}/labels/${segment(name)}`);
    } catch (error) {
      // The label exists (requireLabels) but is not on this item: already what was asked for.
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
    }
  }
}

export interface Step {
  name: string;
  run: () => Promise<unknown>;
}

/** Run the steps of one edit in order. A failure part-way says which steps are already done. */
export async function runSteps(steps: readonly (Step | false)[]): Promise<void> {
  const done: string[] = [];
  for (const step of steps) {
    if (!step) continue;
    try {
      await step.run();
    } catch (error) {
      if (!(error instanceof GitHubApiError) || done.length === 0) throw error;
      throw new GitHubApiError(`${error.message} This failed at: ${step.name}. Already done: ${done.join(', ')}.`, error.status);
    }
    done.push(step.name);
  }
}
