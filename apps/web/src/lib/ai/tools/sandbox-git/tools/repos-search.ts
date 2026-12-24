/** Declarative rows for the GitHub repo / search / label tools. API-only: none needs a sandbox. */
import { z } from 'zod';
import { defineApiRow, type GitToolRow } from './types';
import { repoField, withRepo } from './fields';
import { validateFlagSafe, validateRepoName } from '../core/validators';
import { createRepo, forkRepo, listLabels, listRepos, searchGitHub, viewRepo } from '../api/repos';

export const REPOS_SEARCH_TOOL_ROWS: GitToolRow[] = [
  defineApiRow({
    key: 'gh_repo_view',
    group: 'repos-search',
    description:
      'View a repository: default branch, visibility, and description. Use before cloning to discover the default branch instead of guessing main/master. Requires a connected GitHub account.',
    schema: z
      .object({ repo: repoField })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => viewRepo(gh, input.repo),
  }),
  defineApiRow({
    key: 'gh_repo_list',
    group: 'repos-search',
    description:
      'List repositories for the connected account or a given owner/org. Use to discover repos to clone. Requires a connected GitHub account.',
    schema: z
      .object({
        owner: z.string().optional().describe('User or org to list repos for (defaults to the connected account)'),
        limit: z.number().int().positive().max(100).optional(),
      })
      .strict(),
    validate: ({ owner }) => (owner === undefined ? { ok: true } : validateFlagSafe(owner, 'owner')),
    run: (gh, input) => listRepos(gh, input),
  }),
  defineApiRow({
    key: 'gh_repo_fork',
    group: 'repos-search',
    description:
      'Fork a repository to the connected account (fork only — clone it explicitly with git_clone afterwards). Use to contribute to repos without push access. Requires a connected GitHub account.',
    schema: z
      .object({ repo: repoField })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => forkRepo(gh, input.repo),
  }),
  defineApiRow({
    key: 'gh_repo_create',
    group: 'repos-search',
    description:
      'Create a new repository on the connected account. Visibility must be chosen explicitly. Requires a connected GitHub account.',
    schema: z
      .object({
        name: z.string(),
        visibility: z.enum(['private', 'public']),
        description: z.string().optional(),
      })
      .strict(),
    validate: ({ name, visibility }) => {
      const nameOk = validateRepoName(name);
      if (!nameOk.ok) return nameOk;
      // Defense-in-depth: visibility of a remote repo must be chosen, even if
      // execute is reached without the schema layer.
      if (!visibility) return { ok: false, error: 'visibility is required (private or public)' };
      return { ok: true };
    },
    run: (gh, input) => createRepo(gh, input),
  }),
  defineApiRow({
    key: 'gh_search',
    group: 'repos-search',
    description:
      'Search GitHub for code, issues, pull requests, or repositories. Uses GitHub search syntax — include "repo:owner/repo" to scope to a repository. Requires a connected GitHub account.',
    schema: z
      .object({
        type: z.enum(['code', 'issues', 'prs', 'repos']),
        query: z.string().min(1),
        limit: z.number().int().positive().max(100).optional(),
      })
      .strict(),
    validate: ({ query }) => (query ? { ok: true } : { ok: false, error: 'query is required' }),
    run: (gh, input) => searchGitHub(gh, input),
  }),
  defineApiRow({
    key: 'gh_label_list',
    group: 'repos-search',
    description:
      'List the labels available in a repository. Check here before applying labels to issues or PRs. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        limit: z.number().int().positive().max(100).optional(),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => listLabels(gh, input),
  }),
];
