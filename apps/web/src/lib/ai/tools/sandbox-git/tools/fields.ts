/**
 * Shared zod fields for the tool-table rows.
 */
import { z } from 'zod';
import { environmentIdSchema } from '@pagespace/lib/services/sandbox/environment-directory';
import { MAX_PATH_LENGTH } from '../../sandbox-tools';
import { validateRepoSlug, type ValidationResult } from '../core/validators';

// Optional per-call working directory, relative to the sandbox root (/workspace).
// Each tool call is a fresh process, so cwd never persists between calls — pass it
// to operate inside a cloned subdirectory. The runner validates it (path_escape).
export const cwdField = z.string().max(MAX_PATH_LENGTH).optional();

/** WHERE a working-tree tool runs, addressed exactly as `bash` is. */
export const environmentIdField = environmentIdSchema.optional().describe(
  "Omit to use this conversation's current machine. For an explicit target, copy the opaque id from list_environments.",
);

/** API-only tools have no clone to read the repository from, so the call names it. */
export const repoField = z.string().min(1).describe('Repository as "owner/name"');

/** Checks `repo`, then whatever else the row checks. */
export const withRepo =
  <T extends { repo: string }>(also?: (input: T) => ValidationResult) =>
  (input: T): ValidationResult => {
    const slug = validateRepoSlug(input.repo);
    return slug.ok && also ? also(input) : slug;
  };
