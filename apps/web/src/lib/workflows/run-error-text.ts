import { runDeniedReason, runSkipReason } from '@pagespace/lib/billing/automation-run-record';
import { MODEL_ENTITLEMENT_MESSAGES } from '@/lib/ai/core/model-entitlement-messages';

const FAILED = "This run didn't finish because something went wrong.";

/** Failures we write ourselves and whose cause the drive's owner can act on, as sentences. */
const KNOWN_FAILURES: ReadonlyMap<string, string> = new Map([
  ['Agent page not found', 'Its agent no longer exists.'],
  ['Agent page is in trash', 'Its agent is in the trash.'],
  ['Agent page is not an AI_CHAT type', 'The page chosen as its agent is not an agent.'],
  ['Workflow run timed out (stuck in running state)', 'It took too long and was stopped.'],
  ...Object.values(MODEL_ENTITLEMENT_MESSAGES).map((message): [string, string] => [message, message]),
]);

const STEP_FAILED = /^step (\d+) \(/;
/** An agent step stores the same causes as an agent run, behind its step number. */
const AGENT_STEP_FAILED = /^step \d+ \(ai\): ([^]*)$/;

/**
 * What people are shown of a workflow run's stored error. A failed run stores whatever was thrown
 * or whatever a tool answered: provider and database text, ids, addresses, the names of pages this
 * reader may not open. None of that leaves the server; it stays on the run's row.
 * A skipped run ('cancelled') stores only sentences and refusal reasons written by us.
 */
export function runErrorText(status: string, error: string | null | undefined): string | null {
  if (error === null || error === undefined) return null;
  if (status === 'cancelled' || runSkipReason(error) || runDeniedReason(error)) return error;
  const step = STEP_FAILED.exec(error)?.[1];
  if (step) {
    const cause = KNOWN_FAILURES.get(AGENT_STEP_FAILED.exec(error)?.[1] ?? '');
    return cause ? `Step ${step} didn't finish. ${cause}` : `Step ${step} of this workflow didn't finish.`;
  }
  return KNOWN_FAILURES.get(error) ?? FAILED;
}
