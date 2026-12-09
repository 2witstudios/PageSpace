/**
 * Durable, scoped approvals — the pure MATCHER (GA wave 2, leaf 2): is a
 * normalized request covered by an approval the owner gave earlier?
 *
 * A request is covered only when EVERY subject it is keyed on
 * (`approval-subjects.ts`) has a live approval for the same environment,
 * user and operation — and, for a `chat`-scoped one, the same conversation
 * (`approval-scopes.ts`). The session id is not part of the match key: a live
 * `30d` approval of `git` covers `git push` from a new chat tomorrow, and it
 * does NOT cover `rm -rf`.
 *
 * Fail closed, by construction: an unresolvable subject is `ask`.
 *
 * Pure: the program resolver, the command hash and the clock are injected;
 * there is no I/O here. Consulted by `decideExecution` AFTER `confinePath` and
 * `scrubEnv`, so a match is against the normalised request and a retargeted
 * symlink cannot ride an old approval.
 *
 * LEN-39 split the scope model (`approval-scopes.ts`), the subjects
 * (`approval-subjects.ts`) and the approvals file (`approvals-file.ts`) out of
 * this module; each is imported from its owner.
 */
import type { Grant } from './grant';
import type { NormalizedRequest } from './execution-request';
import type { DurableApproval } from './approval-scopes';
import { approvalSubjects, type ApprovalMatchDeps } from './approval-subjects';

export type ApprovalMatch = 'covered' | 'ask' | 'expired';

/** What a remembered approval of this request would cover — the one sentence the card and the terminal prompt say about it. */
export type ApprovalCoverage = 'program' | 'command' | 'folder' | 'file' | 'never';

export function approvalCoverage(subjects: readonly string[] | null): ApprovalCoverage {
  if (subjects === null) return 'never';
  if (subjects.some((subject) => subject.startsWith('exact:'))) return 'command';
  if (subjects.some((subject) => subject.startsWith('file:'))) return 'file';
  if (subjects.some((subject) => subject.startsWith('root:'))) return 'folder';
  return 'program';
}

export interface ApprovalCoverageMatch {
  readonly match: ApprovalMatch;
  /** The subjects the request is keyed on (`null` = unresolvable). */
  readonly subjects: readonly string[] | null;
  /** On `covered`: the approval ids that cover it, for the audit line. */
  readonly approvalIds: readonly string[];
}

/**
 * The full answer; `matchApproval` is its verdict word. An approval bound to
 * one conversation (`chat` scope) covers a request only from that same
 * conversation; every other approval covers the owner's requests from any
 * chat, as before.
 */
export function findApprovalCoverage(approvals: readonly DurableApproval[], grant: Grant, request: NormalizedRequest, now: number, deps: ApprovalMatchDeps): ApprovalCoverageMatch {
  const subjects = approvalSubjects(request, deps);
  if (subjects === null || grant.op !== request.op) return { match: 'ask', subjects, approvalIds: [] };
  const ids: string[] = [];
  let expired = false;
  for (const subject of subjects) {
    const candidates = approvals.filter(
      (a) =>
        a.envId === grant.envId &&
        a.userId === grant.principal.userId &&
        a.op === grant.op &&
        a.subject === subject &&
        (a.conversationId === undefined || a.conversationId === grant.principal.conversationId),
    );
    if (candidates.length === 0) return { match: 'ask', subjects, approvalIds: [] };
    const live = candidates.find((a) => a.expiresAt === null || a.expiresAt > now);
    if (live === undefined) {
      expired = true;
      continue;
    }
    if (!ids.includes(live.approvalId)) ids.push(live.approvalId);
  }
  return expired ? { match: 'expired', subjects, approvalIds: [] } : { match: 'covered', subjects, approvalIds: ids };
}

/**
 * Is this normalised request covered by an unexpired approval for every
 * subject it names? `expired` means every subject has an approval but at
 * least one has only expired ones; `ask` means at least one has none (or the
 * request has no subjects at all).
 */
export function matchApproval(approvals: readonly DurableApproval[], grant: Grant, request: NormalizedRequest, now: number, deps: ApprovalMatchDeps): ApprovalMatch {
  return findApprovalCoverage(approvals, grant, request, now, deps).match;
}
