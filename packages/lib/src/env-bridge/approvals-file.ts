/**
 * The approvals file (`~/.pagespace/env-approvals.json`): its schema and its
 * all-or-nothing parse (LEN-39 split this out of `decide-approval.ts`).
 * Fail closed: a file with ANY defect parses to `null` (empty), never partially.
 */
import { z } from 'zod';
import { GRANT_OPS } from './grant';
import { DURABLE_APPROVAL_SCOPES, type DurableApproval } from './approval-scopes';

export const APPROVALS_FILE_VERSION = 1;

const approvalRowSchema = z
  .object({
    approvalId: z.string().min(1),
    envId: z.string().min(1),
    userId: z.string().min(1),
    op: z.enum(GRANT_OPS),
    subject: z.string().regex(/^(exec|builtin|exact|root|file):.+$/),
    scope: z.enum(DURABLE_APPROVAL_SCOPES),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .refine((row) => (row.scope === '30d' ? row.expiresAt !== null : row.expiresAt === null), 'expiry must match the scope');

export const approvalsFileSchema = z
  .object({
    version: z.literal(APPROVALS_FILE_VERSION),
    approvals: z.array(approvalRowSchema),
  })
  .strict();

/**
 * Parse the approvals file's contents. `null` for ANY defect — an unknown
 * field, a scope that must never be persisted, an expiry that contradicts its
 * scope, one bad row among good ones — so a damaged file can only ever make
 * the machine ask MORE, never less. Never a partial list. The file version is
 * unchanged: `chat` and `session` rows never reach it, and an `exact:` subject
 * is a string like any other.
 */
export function parseApprovalsFile(input: unknown): DurableApproval[] | null {
  const parsed = approvalsFileSchema.safeParse(input);
  return parsed.success ? parsed.data.approvals : null;
}
