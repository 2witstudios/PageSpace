import { runRefusedReason } from '@pagespace/lib/billing/automation-run-record';
import { AGENTS_AUTONOMOUS_REFUSED, MODEL_REFUSED, PROVIDER_REFUSED } from '@pagespace/lib/organizations/org-action-decisions';
import { AUTOMATION_SKIP_ERRORS, type AutomationSkipCode } from '@pagespace/lib/permissions/automation-ownership';
import { BYOK_UNAVAILABLE_MESSAGE } from '@/lib/ai/core/byok-responses';
import { MODEL_ENTITLEMENT_MESSAGES } from '@/lib/ai/core/model-entitlement-messages';

const FAILED = "This run didn't finish because something went wrong.";
const SKIPPED = 'This run was skipped.';

/** Keyed by code, so a new one does not compile until it has a sentence. */
const SKIP_SENTENCES: Record<AutomationSkipCode, string> = {
  owner_left: 'Its creator is no longer here. An Owner or Admin must reassign or delete it before it can run again.',
  owner_changed: 'It was given to someone else after this run was scheduled. The next run is theirs.',
  wallet_unreserved: 'No drive wallet could be set aside to pay for it.',
};

const asWritten = (messages: readonly string[]): [string, string][] => messages.map((message) => [message, message]);

/** What we write ourselves about a run or a trigger, as sentences the drive's owner can act on. */
const KNOWN: ReadonlyMap<string, string> = new Map([
  ...(Object.keys(SKIP_SENTENCES) as AutomationSkipCode[]).map((code): [string, string] => [AUTOMATION_SKIP_ERRORS[code], SKIP_SENTENCES[code]]),
  ['Agent page not found', 'Its agent no longer exists.'],
  ['Agent page is in trash', 'Its agent is in the trash.'],
  ['Agent page is not an AI_CHAT type', 'The page chosen as its agent is not an agent.'],
  ['Workflow run timed out (stuck in running state)', 'It took too long and was stopped.'],
  [`AI provider error: ${PROVIDER_REFUSED}`, PROVIDER_REFUSED],
  [`AI provider error: ${MODEL_REFUSED}`, MODEL_REFUSED],
  [`AI provider error: ${BYOK_UNAVAILABLE_MESSAGE}`, "Its creator's own OpenRouter key is switched on, but it can't be used right now."],
  ...asWritten(Object.values(MODEL_ENTITLEMENT_MESSAGES)),
  ...asWritten([
    AGENTS_AUTONOMOUS_REFUSED,
    // Why a task's trigger was turned off or didn't run.
    'Disabled by user',
    'Disabled by agent',
    'Due date cleared',
    'Linked workflow not found',
    'Task completed before due date',
    'Task deleted',
    'Task due date cleared or postponed',
    'Task no longer completed',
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

/** A trigger row as the API returns it: its stored error in words. */
export const publicTrigger = <T extends { lastFireError: string | null }>(row: T): T =>
  ({ ...row, lastFireError: runErrorText('error', row.lastFireError) });
