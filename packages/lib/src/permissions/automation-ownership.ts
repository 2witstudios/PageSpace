/**
 * Who an automation runs as, and who may act on one whose owner left ([D-OW-36], SPEND-6).
 *
 * An automation (a workflow with its schedule, task triggers, calendar triggers and webhook wiring,
 * or a page webhook) runs on behalf of its CREATOR ([D-OW-34]). When that person leaves the org or
 * deletes their account, an org drive's automations are not deleted: they are disabled and flagged
 * `ownerLeftAt`, and the creator column is cleared when the account goes (ON DELETE SET NULL). Nothing
 * runs under a missing person, so every executor asks automationRunOwner first, before any hold.
 *
 * An org Owner or Admin reassigns a flagged automation to an accepted member who can reach its drive
 * (whose caps then bind it, [D-OW-34]) or deletes it. Pure: the role, membership and drive facts come
 * from the caller (organizations/automation-ownership.ts).
 */
import type { OrgRole } from '@pagespace/db/schema/organizations';
import { decideOrgRole } from '../organizations/authorize-core';
import type { OrgApiErrorCode } from '../organizations/api-error-codes';

/**
 * The machine code of an owner-left refusal, as the routes answer it (UI-7). Each is a registered
 * OrgApiErrorCode: RegisteredCode's constraint makes tsc reject an unregistered literal.
 */
type RegisteredCode<C extends OrgApiErrorCode> = C;

/** The body code of the 409 on re-enabling an owner-left automation, and the run-skip reason. */
export const AUTOMATION_OWNER_LEFT_CODE: RegisteredCode<'owner_left'> = 'owner_left';

/** The run error, task-trigger lastFireError and webhook lastFireError an owner-left automation records. */
export const AUTOMATION_OWNER_LEFT_ERROR =
  'Automation skipped: owner_left (its creator left the organization or deleted their account; an Owner or Admin must reassign or delete it)';

export interface AutomationOwnership {
  createdBy: string | null;
  ownerLeftAt: Date | null;
}

export type AutomationRunOwner =
  | { runs: true; ownerId: string }
  | { runs: false; reason: typeof AUTOMATION_OWNER_LEFT_CODE; error: string };

/** The person an automation runs as, or why it must not run. A cleared creator is a missing person. */
export function automationRunOwner(automation: AutomationOwnership): AutomationRunOwner {
  if (automation.ownerLeftAt !== null || automation.createdBy === null) {
    return { runs: false, reason: AUTOMATION_OWNER_LEFT_CODE, error: AUTOMATION_OWNER_LEFT_ERROR };
  }
  return { runs: true, ownerId: automation.createdBy };
}

/** The run error when an automation was reassigned between its scheduling and its claim. */
export const AUTOMATION_OWNER_CHANGED_ERROR =
  'Automation skipped: owner_changed (it was reassigned after this run was scheduled; its next run is the new owner\'s)';

/** The run error when a run that needs a model has no drive wallet reserved for it (SPEND-6, fail closed). */
export const AUTOMATION_UNRESERVED_ERROR = 'AI credit gate denied: no drive wallet reserved for this automation';

/** What a workflow and its triggers store when a move switched them off: an agent it runs left its drive. */
export const AGENT_LEFT_DRIVE_ERROR = 'Agent page and workflow are in different drives (binding stale after a page move)';

/** The sentence people read for it, and the answer to whoever switches such a workflow on. */
export const AGENT_LEFT_DRIVE_TEXT = 'Its agent and its workflow are no longer in the same drive.';

/** What a task's trigger stores, and people read, when it was switched off because the task's page or its drive went to the trash. A run refused for its drive stores the second. */
export const TASK_TRASHED_TRIGGER_REASON = 'Task moved to trash';
export const DRIVE_TRASHED_TRIGGER_REASON = 'Drive moved to trash';

/** What a task's trigger stores, and people read, when its due date is too long ago to start an agent now. */
export const DUE_DATE_PASSED_TRIGGER_REASON = 'The due date had passed before this could run';

/** The same for a completion trigger that was waiting to be tried again. */
export const COMPLETION_RETRY_EXPIRED_REASON = 'The task was completed too long ago to run this now';

/** What a run stores when the person it runs as can no longer open the task that started it. */
export const TASK_UNREADABLE_REASON = 'The person this runs as can no longer open the task';

/** What a task's trigger stores when its task's state ruled it out before it could run. */
export const TASK_COMPLETED_EARLY_REASON = 'Task completed before due date';
export const TASK_REOPENED_REASON = 'Task no longer completed';
export const DUE_DATE_CLEARED_REASON = 'Due date cleared';

/** The sentences people read for them, and for a task the trigger's person can't open. */
export const TASK_COMPLETED_EARLY_TEXT = 'The task was completed before its due date, so this did not run.';
export const TASK_REOPENED_TEXT = 'The task was reopened before this could run.';
export const DUE_DATE_CLEARED_TEXT = "The task's due date was removed, so this did not run.";
export const TASK_UNREADABLE_TEXT = "The person this runs as can't open the task any more.";

/** What a run stores when its own drive is not in the trash, but that of an agent it uses is. */
export const AGENT_DRIVE_TRASHED_REASON = "Agent's drive moved to trash";

/** The sentence people read for it. */
export const AGENT_DRIVE_TRASHED_TEXT = "Its agent's drive is in the trash.";

/** The answer to an agent's message, or a wakeup, for an agent whose drive is in the trash. */
export const AGENT_DRIVE_TRASHED_TURN_TEXT = "This agent's drive is in the trash. Restore it to use the agent.";

/** The answer to whoever presses Run on a workflow of a drive in the trash. */
export const DRIVE_TRASHED_RUN_TEXT = 'This drive is in the trash. Restore it to run its workflows.';

export type AutomationSkipCode = typeof AUTOMATION_OWNER_LEFT_CODE | 'owner_changed' | 'wallet_unreserved';

/** The internal texts a skipped run stores that people need worded. A new one belongs here, so that whoever shows it must word it. */
export const AUTOMATION_SKIP_ERRORS: Record<AutomationSkipCode, string> = {
  owner_left: AUTOMATION_OWNER_LEFT_ERROR,
  owner_changed: AUTOMATION_OWNER_CHANGED_ERROR,
  wallet_unreserved: AUTOMATION_UNRESERVED_ERROR,
};

export type ClaimedRunOwner = AutomationRunOwner | { runs: false; reason: Extract<AutomationSkipCode, 'owner_changed'>; error: string };

/**
 * The owner a CLAIMED run may proceed as (review #2831 P2-2): the workflow's owner read fresh at claim time
 * must be the person the run was scheduled and gated as (`scheduledAs`). A run composed from a poller's
 * stale row whose workflow has since been reassigned is skipped, never run as the old creator; the next run
 * is the new owner's. `scheduledAs` null skips the comparison, for a source that runs as someone other than
 * the workflow's creator by design (a calendar trigger runs as its scheduler).
 */
export function claimedRunOwner(automation: AutomationOwnership, scheduledAs: string | null): ClaimedRunOwner {
  const owner = automationRunOwner(automation);
  if (!owner.runs || scheduledAs === null || owner.ownerId === scheduledAs) return owner;
  return { runs: false, reason: 'owner_changed', error: AUTOMATION_OWNER_CHANGED_ERROR };
}

export type CreatorDepartureReason = 'left_org' | 'account_deleted';

/**
 * What happens to a departing creator's automation in a drive. An org drive's is disabled and flagged
 * for an admin. A personal drive's keeps the behaviour it had before [D-OW-36]: it goes with the
 * account (the creator column cascaded), and leaving an org never reaches it.
 */
export function departedCreatorDisposition(
  drive: { orgId: string | null },
  reason: CreatorDepartureReason,
): 'disable' | 'delete' | 'keep' {
  if (drive.orgId !== null) return 'disable';
  return reason === 'account_deleted' ? 'delete' : 'keep';
}

export type OwnerLeftAutomationAction =
  | { kind: 'delete' }
  /** The proposed new owner's standing in the automation's org and drive; null when they are no user at all. */
  | { kind: 'reassign'; newOwner: { isOrgMember: boolean; isDriveMember: boolean } | null };

/** Every refusal the owner-left admin path answers; each must be a registered OrgApiErrorCode (UI-7). */
export const OWNER_LEFT_AUTOMATION_REFUSALS = [
  'not_member',
  'not_found',
  'insufficient_role',
  'owner_present',
  'new_owner_not_member',
  'new_owner_no_drive_access',
] as const satisfies readonly OrgApiErrorCode[];

type Refusal<C extends (typeof OWNER_LEFT_AUTOMATION_REFUSALS)[number]> = RegisteredCode<C>;

export type OwnerLeftAutomationDecision =
  | { ok: true }
  | { ok: false; status: 404; reason: Refusal<'not_member' | 'not_found'> }
  | { ok: false; status: 403; reason: Refusal<'insufficient_role'> }
  | { ok: false; status: 409; reason: Refusal<'owner_present'> }
  | { ok: false; status: 400; reason: Refusal<'new_owner_not_member' | 'new_owner_no_drive_access'> };

/**
 * May `actorRole` (their accepted role in `orgId`, null for none) reassign or delete this automation?
 * Admin+ only, decided before anything about the automation is revealed. The automation must be in one
 * of this org's drives and flagged owner-left: a live owner's automation is theirs, not this path's.
 * A new owner must be an accepted org member (a guest or a pending invitee holds no seat) and an
 * effective member of the drive, since the automation will read and spend there as them.
 */
export function decideOwnerLeftAutomationAction(input: {
  actorRole: OrgRole | null;
  orgId: string;
  automation: { orgId: string | null; ownerLeftAt: Date | null } | null;
  action: OwnerLeftAutomationAction;
}): OwnerLeftAutomationDecision {
  const role = decideOrgRole({ membershipRole: input.actorRole, minRole: 'ADMIN' });
  if (!role.ok) return role;
  if (input.automation === null || input.automation.orgId !== input.orgId) return { ok: false, status: 404, reason: 'not_found' };
  if (input.automation.ownerLeftAt === null) return { ok: false, status: 409, reason: 'owner_present' };
  if (input.action.kind === 'reassign') {
    const { newOwner } = input.action;
    if (newOwner === null || !newOwner.isOrgMember) return { ok: false, status: 400, reason: 'new_owner_not_member' };
    if (!newOwner.isDriveMember) return { ok: false, status: 400, reason: 'new_owner_no_drive_access' };
  }
  return { ok: true };
}
