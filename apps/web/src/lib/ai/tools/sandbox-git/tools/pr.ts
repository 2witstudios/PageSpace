/**
 * Declarative rows for the GitHub PR tools. gh_pr_create and gh_pr_checkout read
 * or change a clone, so they run `gh` on a machine; the rest are API-only.
 * Non-empty / at-least-one-field preconditions become single validators wired
 * into both the schema and execute.
 */
import { z } from 'zod';
import { SANDBOX_MAX_OUTPUT_BYTES } from '@pagespace/lib/services/sandbox/execution-policy';
import { defineApiRow, defineRow, type GitToolRow } from './types';
import { cwdField, repoField, withRepo } from './fields';
import {
  commentOnReview,
  editPull,
  listPulls,
  listThreads,
  markPullReady,
  mergePull,
  pullChecks,
  pullDiff,
  resolveThread,
  reviewPull,
  setPullState,
  updatePullBranch,
  viewPull,
} from '../api/pulls';
import { addComment } from '../api/issues';
import { buildPrCreateArgs, buildPrCheckoutArgs } from '../core/command-specs/pr';

const requiredNumber = z.number().int().positive();

export const PR_TOOL_ROWS: GitToolRow[] = [
  defineRow({
    key: 'gh_pr_create',
    group: 'pr',
    cmd: 'gh',
    exec: 'token',
    description:
      'Create a pull request. Requires a connected GitHub account. head defaults to the current branch; pass it to name the PR head branch explicitly (bypasses the local upstream-tracking check).',
    schema: z
      .object({
        title: z.string().min(1),
        body: z.string(),
        base: z.string().optional(),
        head: z.string().optional(),
        draft: z.boolean().optional(),
        labels: z.array(z.string()).optional(),
        cwd: cwdField,
      })
      .strict(),
    validate: ({ title }) => (title ? { ok: true } : { ok: false, error: 'title is required' }),
    buildArgs: ({ title, body, base, head, draft, labels }) => ({
      args: buildPrCreateArgs({ title, body, base, head, draft, labels }),
    }),
  }),
  defineApiRow({
    key: 'gh_pr_list',
    group: 'pr',
    description: 'List pull requests. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        state: z.enum(['open', 'closed', 'merged', 'all']).optional(),
        limit: z.number().int().positive().max(100).optional(),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => listPulls(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_view',
    group: 'pr',
    description:
      'View a pull request with CI status, review state, head sha (headRefOid), and file change counts. Requires a connected GitHub account.',
    schema: z.object({ repo: repoField, number: requiredNumber }).strict(),
    validate: withRepo(),
    run: (gh, input) => viewPull(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_diff',
    group: 'pr',
    description:
      'Get the server-side diff for a pull request. Always merge-base correct, unaffected by local clone depth. Prefer this over git_diff for PR review. Requires a connected GitHub account.',
    schema: z.object({ repo: repoField, number: requiredNumber }).strict(),
    validate: withRepo(),
    run: (gh, input) => pullDiff(gh, input, SANDBOX_MAX_OUTPUT_BYTES),
  }),
  defineApiRow({
    key: 'gh_pr_checks',
    group: 'pr',
    description:
      'List CI check statuses for a pull request (name, state, link). Each check is PASS/FAIL/PENDING/SKIP. Requires a connected GitHub account.',
    schema: z.object({ repo: repoField, number: requiredNumber }).strict(),
    validate: withRepo(),
    run: (gh, input) => pullChecks(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_merge',
    group: 'pr',
    description: 'Merge a pull request. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        number: requiredNumber,
        strategy: z.enum(['merge', 'squash', 'rebase']),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => mergePull(gh, input),
  }),
  defineRow({
    key: 'gh_pr_checkout',
    group: 'pr',
    cmd: 'gh',
    exec: 'token',
    description: 'Check out a pull request locally. Requires a connected GitHub account.',
    schema: z.object({ number: requiredNumber, cwd: cwdField }).strict(),
    buildArgs: ({ number }) => ({ args: buildPrCheckoutArgs(number) }),
  }),
  defineApiRow({
    key: 'gh_pr_review',
    group: 'pr',
    description:
      'Submit a review on a pull request: approve, request changes, or leave a comment. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        number: requiredNumber,
        action: z.enum(['approve', 'request_changes', 'comment']),
        body: z.string().optional().describe('Review body / comment text'),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => reviewPull(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_review_comment',
    group: 'pr',
    description:
      'Add a review comment on a pull request. For inline comments: provide path, commit_id, and line. For file-level comments: provide path, commit_id, and subject_type "file". For replies: provide in_reply_to (comment ID) and body only. Use headRefOid from gh_pr_view for commit_id. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        number: requiredNumber,
        body: z.string().min(1),
        path: z.string().optional(),
        line: z.number().int().positive().optional(),
        side: z.enum(['LEFT', 'RIGHT']).optional(),
        commit_id: z.string().optional(),
        start_line: z.number().int().positive().optional(),
        start_side: z.enum(['LEFT', 'RIGHT']).optional(),
        in_reply_to: z.number().int().positive().optional(),
        subject_type: z.enum(['line', 'file']).optional(),
      })
      .strict(),
    validate: withRepo(({ body, path, commit_id, in_reply_to }) => {
      if (!body) return { ok: false, error: 'body is required' };
      // A reply needs only in_reply_to + body. Any other review comment attaches
      // to a file, which the GitHub API requires BOTH path and commit_id for —
      // reject an incomplete shape early with a clear message rather than letting
      // the API 422. (line vs subject_type is left to the API to arbitrate.)
      if (in_reply_to === undefined) {
        if (path === undefined) {
          return { ok: false, error: 'Provide path (for an inline or file-level comment) or in_reply_to (to reply)' };
        }
        if (commit_id === undefined) {
          return { ok: false, error: 'commit_id is required for an inline or file-level comment (use the head sha from gh_pr_view)' };
        }
      }
      return { ok: true };
    }),
    run: (gh, input) => commentOnReview(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_comment',
    group: 'pr',
    description:
      'Add a top-level conversation comment on a pull request (not a review). For inline code comments use gh_pr_review_comment; to approve/request changes use gh_pr_review. Requires a connected GitHub account.',
    schema: z
      .object({ repo: repoField, number: requiredNumber, body: z.string().min(1) })
      .strict(),
    validate: withRepo(({ body }) => (body ? { ok: true } : { ok: false, error: 'body is required' })),
    run: (gh, input) => addComment(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_edit',
    group: 'pr',
    description:
      'Edit a pull request: title, body, base branch, labels, or reviewers. Use to keep the PR description current as follow-up commits land. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        number: requiredNumber,
        title: z.string().optional(),
        body: z.string().optional(),
        base: z.string().optional().describe('New base branch'),
        add_labels: z.array(z.string()).optional(),
        remove_labels: z.array(z.string()).optional(),
        add_reviewers: z.array(z.string()).optional().describe('GitHub usernames to request review from, or "org/team"'),
      })
      .strict(),
    validate: withRepo(({ title, body, base, add_labels, remove_labels, add_reviewers }) =>
      title !== undefined ||
      body !== undefined ||
      base !== undefined ||
      !!add_labels?.length ||
      !!remove_labels?.length ||
      !!add_reviewers?.length
        ? { ok: true }
        : { ok: false, error: 'Provide at least one field to edit' }),
    run: (gh, input) => editPull(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_update_branch',
    group: 'pr',
    description:
      'Update a pull request branch with the latest changes from its base branch (like the "Update branch" button). Requires a connected GitHub account.',
    schema: z.object({ repo: repoField, number: requiredNumber }).strict(),
    validate: withRepo(),
    run: (gh, input) => updatePullBranch(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_thread_list',
    group: 'pr',
    description:
      'List review threads on a pull request with their resolved state and thread IDs. Use the thread id with gh_pr_thread_resolve after addressing feedback. Requires a connected GitHub account.',
    schema: z
      .object({
        owner: z.string().min(1).describe('Repository owner'),
        repo: z.string().min(1).describe('Repository name'),
        number: requiredNumber,
      })
      .strict(),
    run: (gh, input) => listThreads(gh, input),
  }),
  defineApiRow({
    key: 'gh_pr_thread_resolve',
    group: 'pr',
    description:
      'Resolve a pull request review thread after its feedback has been addressed. Get thread IDs from gh_pr_thread_list. Requires a connected GitHub account.',
    schema: z
      .object({
        thread_id: z.string().min(1).describe('Review thread node ID from gh_pr_thread_list'),
      })
      .strict(),
    validate: ({ thread_id }) => (thread_id ? { ok: true } : { ok: false, error: 'thread_id is required' }),
    run: (gh, input) => resolveThread(gh, input.thread_id),
  }),
  defineApiRow({
    key: 'gh_pr_close',
    group: 'pr',
    description: 'Close a pull request with an optional comment. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        number: requiredNumber,
        comment: z.string().optional().describe('Comment to post when closing'),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => setPullState(gh, { ...input, state: 'closed' }),
  }),
  defineApiRow({
    key: 'gh_pr_reopen',
    group: 'pr',
    description: 'Reopen a closed pull request. Requires a connected GitHub account.',
    schema: z.object({ repo: repoField, number: requiredNumber }).strict(),
    validate: withRepo(),
    run: (gh, input) => setPullState(gh, { ...input, state: 'open' }),
  }),
  defineApiRow({
    key: 'gh_pr_ready',
    group: 'pr',
    description: 'Mark a draft pull request as ready for review. Requires a connected GitHub account.',
    schema: z.object({ repo: repoField, number: requiredNumber }).strict(),
    validate: withRepo(),
    run: (gh, input) => markPullReady(gh, input),
  }),
];
