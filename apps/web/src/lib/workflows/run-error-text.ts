import { runRefusedReason } from '@pagespace/lib/billing/automation-run-record';
import { AGENTS_AUTONOMOUS_REFUSED, MODEL_REFUSED, PROVIDER_REFUSED } from '@pagespace/lib/organizations/org-action-decisions';
import { AGENT_DRIVE_TRASHED_REASON, AGENT_DRIVE_TRASHED_TEXT, AGENT_LEFT_DRIVE_ERROR, AGENT_LEFT_DRIVE_TEXT, AUTOMATION_SKIP_ERRORS, COMPLETION_RETRY_EXPIRED_REASON, DRIVE_TRASHED_TRIGGER_REASON, DUE_DATE_PASSED_TRIGGER_REASON, DUE_DATE_CLEARED_REASON, DUE_DATE_CLEARED_TEXT, TASK_COMPLETED_EARLY_REASON, TASK_COMPLETED_EARLY_TEXT, TASK_REOPENED_REASON, TASK_REOPENED_TEXT, TASK_TRASHED_TRIGGER_REASON, TASK_UNREADABLE_REASON, TASK_UNREADABLE_TEXT, type AutomationSkipCode } from '@pagespace/lib/permissions/automation-ownership';
import { webhookFireErrorText } from '@pagespace/lib/services/page-webhook-core';
import { BYOK_UNAVAILABLE_MESSAGE } from '@/lib/ai/core/byok-responses';
import { BYOK_REFUSALS } from '@/lib/ai/core/plane-inference-fetch';
import { MODEL_ENTITLEMENT_MESSAGES } from '@/lib/ai/core/model-entitlement-messages';
import { STUCK_RUN_ERROR } from './core/stuck-run';

const FAILED = "This run didn't finish because something went wrong.";
const SKIPPED = 'This run was skipped.';

/** Keyed by code, so a new one does not compile until it has a sentence. */
const SKIP_SENTENCES: Record<AutomationSkipCode, string> = {
  owner_left: 'Its creator is no longer here. An Owner or Admin must reassign or delete it before it can run again.',
  owner_changed: 'It was given to someone else after this run was scheduled. The next run is theirs.',
  wallet_unreserved: 'No drive wallet could be set aside to pay for it.',
};

const KEY_UNUSABLE = "Its creator's own OpenRouter key is switched on, but it can't be used right now.";

/** The key's own messages speak to the person who added it; whoever reads the run is often someone else. */
const KEY_SENTENCES: Record<keyof typeof BYOK_REFUSALS, string> = {
  no_model_key: "Its creator's own OpenRouter key was removed or revoked.",
  request_refused: "This run couldn't be sent with its creator's own OpenRouter key.",
  limits_exceeded: "Its creator's own OpenRouter key reached its PageSpace limit for the hour.",
  refused: "PageSpace refused this call on its creator's own OpenRouter key.",
  upstream_unreachable: "OpenRouter couldn't be reached with its creator's own key.",
  audit_unavailable: KEY_UNUSABLE,
  plane_unavailable: KEY_UNUSABLE,
  outcome_unknown: "The call on its creator's own OpenRouter key didn't finish. OpenRouter may have billed it.",
};

const asWritten = (messages: readonly string[]): [string, string][] => messages.map((message) => [message, message]);

/** What we write ourselves about a run or a trigger, as sentences the drive's owner can act on. */
const KNOWN: ReadonlyMap<string, string> = new Map([
  ...(Object.keys(SKIP_SENTENCES) as AutomationSkipCode[]).map((code): [string, string] => [AUTOMATION_SKIP_ERRORS[code], SKIP_SENTENCES[code]]),
  ['Agent page not found', "Its agent wasn't found, or the person this runs as can't open it."],
  ['Agent page is in trash', 'Its agent is in the trash.'],
  ['Workflow has ai steps but no effective agent page', 'It has a step for an agent, but no agent is chosen.'],
  ['ai step has no agentPageId (step or workflow)', 'It has a step for an agent, but no agent is chosen.'],
  ['Agent page is not an AI_CHAT type', 'The page chosen as its agent is not an agent.'],
  [STUCK_RUN_ERROR, 'It took too long and was stopped.'],
  [`AI provider error: ${PROVIDER_REFUSED}`, PROVIDER_REFUSED],
  [`AI provider error: ${MODEL_REFUSED}`, MODEL_REFUSED],
  [`AI provider error: ${BYOK_UNAVAILABLE_MESSAGE}`, KEY_UNUSABLE],
  ...(Object.keys(KEY_SENTENCES) as (keyof typeof KEY_SENTENCES)[]).map((reason): [string, string] => [`AI provider error: ${BYOK_REFUSALS[reason].message}`, KEY_SENTENCES[reason]]),
  ['rate_limited', webhookFireErrorText('rate_limited') ?? FAILED],
  ['Workflow owner no longer has access to the drive', 'Its creator can no longer open this drive.'],
  ['Scheduling user no longer has access to the drive', 'The person who scheduled it can no longer open this drive.'],
  ['Connection owner no longer has access to the drive', 'The person whose Zoom account starts it can no longer open this drive.'],
  [AGENT_LEFT_DRIVE_ERROR, AGENT_LEFT_DRIVE_TEXT],
  [AGENT_DRIVE_TRASHED_REASON, AGENT_DRIVE_TRASHED_TEXT],
  ['Workflow has no agent page (step-based workflows are not supported by calendar triggers)', 'It has no agent, and a calendar event needs one.'],
  ['Workflow has no agent page (step-based workflows are not supported by Zoom triggers)', 'It has no agent, and a Zoom trigger needs one.'],
  ['Webhook page and workflow are in different drives (binding stale after a page move)', "Its webhook's page and its workflow are no longer in the same drive."],
  [TASK_COMPLETED_EARLY_REASON, TASK_COMPLETED_EARLY_TEXT],
  [TASK_REOPENED_REASON, TASK_REOPENED_TEXT],
  [DUE_DATE_CLEARED_REASON, DUE_DATE_CLEARED_TEXT],
  [TASK_UNREADABLE_REASON, TASK_UNREADABLE_TEXT],
  ...asWritten(Object.values(MODEL_ENTITLEMENT_MESSAGES)),
  ...asWritten([
    AGENTS_AUTONOMOUS_REFUSED,
    // Why a calendar event's run was skipped.
    'Calendar event deleted',
    'Calendar event not found',
    'Calendar event was trashed',
    // Why a task's trigger was turned off or didn't run.
    TASK_TRASHED_TRIGGER_REASON,
    DRIVE_TRASHED_TRIGGER_REASON,
    DUE_DATE_PASSED_TRIGGER_REASON,
    COMPLETION_RETRY_EXPIRED_REASON,
    'Disabled by user',
    'Disabled by agent',
    'Linked workflow not found',
    'Task deleted',
    'Task due date cleared or postponed',
    'Task not found',
    'Workflow already running',
  ]),
]);

const STEP_FAILED = /^step (\d+) \(/;
/** An agent step stores the same causes as an agent run, behind its step number. */
const AGENT_STEP_FAILED = /^step \d+ \(ai\): ([^]*)$/;

/**
 * What people are shown of the error a workflow run or a trigger stored. A failed run stores whatever
 * was thrown or whatever a tool answered: provider and database text, ids, addresses, the names of pages
 * this reader may not open. None of that leaves the server; it stays on the row. A refusal keeps its
 * stored text, which the screens read with runRefusedReason. Anything else unknown gets a plain sentence.
 * A trigger stores no status: pass 'error'.
 */
export function runErrorText(status: string, error: string | null | undefined): string | null {
  if (error === null || error === undefined) return null;
  if (runRefusedReason(error)) return error;
  const known = KNOWN.get(error);
  if (known) return known;
  const step = STEP_FAILED.exec(error)?.[1];
  if (step) {
    const cause = KNOWN.get(AGENT_STEP_FAILED.exec(error)?.[1] ?? '');
    return cause ? `Step ${step} didn't finish. ${cause}` : `Step ${step} of this workflow didn't finish.`;
  }
  return status === 'cancelled' ? SKIPPED : FAILED;
}

/** What the 409 for an automation whose creator left tells the person who pressed the button. */
export const OWNER_LEFT_TEXT = SKIP_SENTENCES.owner_left;

/** A trigger row as the API returns it: its stored error in words. */
export const publicTrigger = <T extends { lastFireError: string | null }>(row: T): T =>
  ({ ...row, lastFireError: runErrorText('error', row.lastFireError) });
