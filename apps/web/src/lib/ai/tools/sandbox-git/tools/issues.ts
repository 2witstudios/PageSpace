/** Declarative rows for the GitHub Issues tools (gh_issue_*). API-only: none needs a sandbox. */
import { z } from 'zod';
import { defineApiRow, type GitToolRow } from './types';
import { repoField, withRepo } from './fields';
import { addComment, createIssue, editIssue, listIssues, setIssueState, viewIssue } from '../api/issues';

const requiredNumber = z.number().int().positive();

export const ISSUES_TOOL_ROWS: GitToolRow[] = [
  defineApiRow({
    key: 'gh_issue_create',
    group: 'issues',
    description: 'Create an issue. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        title: z.string().min(1),
        body: z.string(),
        labels: z.array(z.string()).optional(),
      })
      .strict(),
    validate: withRepo(({ title }) => (title ? { ok: true } : { ok: false, error: 'title is required' })),
    run: (gh, input) => createIssue(gh, input),
  }),
  defineApiRow({
    key: 'gh_issue_list',
    group: 'issues',
    description: 'List issues. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        state: z.enum(['open', 'closed', 'all']).optional(),
        limit: z.number().int().positive().max(100).optional(),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => listIssues(gh, input),
  }),
  defineApiRow({
    key: 'gh_issue_view',
    group: 'issues',
    description: 'View an issue. Requires a connected GitHub account.',
    schema: z.object({ repo: repoField, number: requiredNumber }).strict(),
    validate: withRepo(),
    run: (gh, input) => viewIssue(gh, input),
  }),
  defineApiRow({
    key: 'gh_issue_comment',
    group: 'issues',
    description: 'Add a comment to an issue. Requires a connected GitHub account.',
    schema: z
      .object({ repo: repoField, number: requiredNumber, body: z.string().min(1) })
      .strict(),
    validate: withRepo(({ body }) => (body ? { ok: true } : { ok: false, error: 'body is required' })),
    run: (gh, input) => addComment(gh, input),
  }),
  defineApiRow({
    key: 'gh_issue_edit',
    group: 'issues',
    description: 'Edit an issue: title, body, labels, or assignees. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        number: requiredNumber,
        title: z.string().optional(),
        body: z.string().optional(),
        add_labels: z.array(z.string()).optional(),
        remove_labels: z.array(z.string()).optional(),
        add_assignees: z.array(z.string()).optional().describe('GitHub usernames to assign'),
        remove_assignees: z.array(z.string()).optional().describe('GitHub usernames to unassign'),
      })
      .strict(),
    validate: withRepo(({ title, body, add_labels, remove_labels, add_assignees, remove_assignees }) =>
      title !== undefined ||
      body !== undefined ||
      !!add_labels?.length ||
      !!remove_labels?.length ||
      !!add_assignees?.length ||
      !!remove_assignees?.length
        ? { ok: true }
        : { ok: false, error: 'Provide at least one field to edit' }),
    run: (gh, input) => editIssue(gh, input),
  }),
  defineApiRow({
    key: 'gh_issue_close',
    group: 'issues',
    description: 'Close an issue with an optional comment and reason. Requires a connected GitHub account.',
    schema: z
      .object({
        repo: repoField,
        number: requiredNumber,
        comment: z.string().optional().describe('Comment to post when closing'),
        reason: z.enum(['completed', 'not_planned']).optional(),
      })
      .strict(),
    validate: withRepo(),
    run: (gh, input) => setIssueState(gh, { ...input, state: 'closed' }),
  }),
  defineApiRow({
    key: 'gh_issue_reopen',
    group: 'issues',
    description: 'Reopen a closed issue. Requires a connected GitHub account.',
    schema: z.object({ repo: repoField, number: requiredNumber }).strict(),
    validate: withRepo(),
    run: (gh, input) => setIssueState(gh, { ...input, state: 'open' }),
  }),
];
