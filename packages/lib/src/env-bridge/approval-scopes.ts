/**
 * The scope model of a remembered approval: how long it lasts and where it is
 * kept (LEN-39 split this out of `decide-approval.ts`).
 *
 *   - `once` is never remembered;
 *   - `chat` is held by the daemon process and bound to ONE conversation
 *     (`DurableApproval.conversationId`), so it covers the same program from
 *     that chat and no other;
 *   - `session` is held by the daemon process too ("until this daemon stops"),
 *     carries no conversation and covers every chat;
 *   - `30d` and `until_revoked` reach `~/.pagespace/env-approvals.json`.
 *
 * Pure: the clock is passed in. Its own module (LEN-40) so the approval cards'
 * wire contract (`approval-wire.ts`) can read the scopes without bundling the
 * approval core into the browser: it imports only a type from `grant`.
 */
import type { GrantOp } from './grant';

export const APPROVAL_SCOPES = ['once', 'chat', 'session', '30d', 'until_revoked'] as const;
export type ApprovalScope = (typeof APPROVAL_SCOPES)[number];
/** The default where nothing else is chosen: the terminal prompt and the server route. */
export const DEFAULT_APPROVAL_SCOPE: ApprovalScope = '30d';
/**
 * The scopes the TERMINAL prompt offers — exactly what it offered before the
 * chat card's "remember for this chat" existed (`chat` is the card's own).
 */
export const TERMINAL_APPROVAL_SCOPES = ['once', 'session', '30d', 'until_revoked'] as const satisfies readonly ApprovalScope[];
export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/** The scopes that reach `~/.pagespace/env-approvals.json`; `once` is never remembered, `chat` and `session` live in the daemon process only. */
export const DURABLE_APPROVAL_SCOPES = ['30d', 'until_revoked'] as const satisfies readonly ApprovalScope[];
export type DurableApprovalScope = (typeof DURABLE_APPROVAL_SCOPES)[number];

export function isDurableScope(scope: ApprovalScope): scope is DurableApprovalScope {
  return (DURABLE_APPROVAL_SCOPES as readonly ApprovalScope[]).includes(scope);
}

/** When an approval of `scope` granted at `now` stops covering; `null` = no expiry of its own. */
export function approvalExpiry(scope: ApprovalScope, now: number): number | null {
  return scope === '30d' ? now + THIRTY_DAYS_MS : null;
}

/**
 * One row of the approvals file (or of the daemon's in-memory chat and session
 * sets). `approvalId` is shared by every subject row one click produced, so
 * the server can revoke "that approval" by the id it knows (the challenge id).
 */
export interface DurableApproval {
  readonly approvalId: string;
  readonly envId: string;
  readonly userId: string;
  readonly op: GrantOp;
  /**
   * `exec:<resolved program>`, `builtin:<name>`, `exact:<digest>` (LEN-4: one
   * exact command line in one folder with one environment, LEN-25), `root:<policy root>`, or `file:<path>` for a
   * sensitive write (A3).
   */
  readonly subject: string;
  readonly scope: ApprovalScope;
  /**
   * The ONE conversation a `chat`-scoped approval covers. Absent for every
   * other scope: a program approved from the terminal covers every chat.
   */
  readonly conversationId?: string;
  readonly createdAt: number;
  readonly expiresAt: number | null;
}
