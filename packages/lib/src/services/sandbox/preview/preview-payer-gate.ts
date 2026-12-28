/**
 * The preview proxy's PAYER check: may whoever pays for this preview's machine run compute right now?
 *
 * Asked on every forward and, for a connection that stays open, again every {@link PREVIEW_PAYER_RECHECK_MS}, so a
 * preview follows the drive's current plan while it is open. It is about the payer only
 * (`canPayerRunCode`): who may view is the holder's gate, and waking a paused machine is the stricter
 * `canRunCode`.
 *
 * One page load is many requests, so an answer is reused for {@link PREVIEW_PAYER_RECHECK_MS} and requests that
 * arrive together share one lookup. Each server process keeps its own answers.
 */

import { isMachineFundingRefusal } from '../../../billing/machine-funding';
import type { CanRunCodeResult, CodeExecutionDenialReason } from '../can-run-code';
import type { ActivityFunding, ActivityRefusal } from '../activity/activity-meter';
import type { PreviewWakeSubject } from './preview-access';

/** How long an answer is reused, and how often an open connection asks again: the terminal's own re-check interval. */
export const PREVIEW_PAYER_RECHECK_MS = 60_000;

export type PreviewPayerCheck = (subject: PreviewWakeSubject) => Promise<CanRunCodeResult>;

/** Everything that decides the payer. A drive's sessions share one answer per env, whoever started them. */
const keyOf = ({ driveId, ownerId, envId }: PreviewWakeSubject): string =>
  driveId === null ? `user:${ownerId}` : `drive:${driveId}:${envId ?? ''}`;

/** `check`, answering from memory within the interval. An `error` is never kept: the next request asks again. */
export function createPreviewPayerGate({
  check,
  now = Date.now,
}: {
  check: PreviewPayerCheck;
  now?: () => number;
}): PreviewPayerCheck {
  const answers = new Map<string, { at: number; answer: Promise<CanRunCodeResult> }>();
  return (subject) => {
    const at = now();
    const key = keyOf(subject);
    const known = answers.get(key);
    if (known !== undefined && at - known.at < PREVIEW_PAYER_RECHECK_MS) return known.answer;

    for (const [other, entry] of answers) if (at - entry.at >= PREVIEW_PAYER_RECHECK_MS) answers.delete(other);
    const entry = { at, answer: check(subject).catch((): CanRunCodeResult => ({ ok: false, reason: 'error' })) };
    answers.set(key, entry);
    void entry.answer.then((result) => {
      if (!result.ok && result.reason === 'error' && answers.get(key) === entry) answers.delete(key);
    });
    return entry.answer;
  };
}

/** What a preview that this answer closed says. Names the organization's policy where that is the reason. */
export const closedPreviewMessage = (reason: CodeExecutionDenialReason): string =>
  reason === 'org_policy'
    ? "This organization doesn't allow cloud sandboxes, so this preview is closed."
    : 'Running code is not available here on the current plan, so this preview is closed.';

const UNFUNDED_PREVIEW_MESSAGES: Readonly<Record<ActivityRefusal, string>> = Object.freeze({
  no_credits: 'The credits that pay for this sandbox have run out, so this preview is closed. Your files are safe.',
  org_wallet_empty: 'The credits that pay for this sandbox have run out, so this preview is closed. Your files are safe.',
  org_wallet_paused: "This organization's credits are paused, so this preview is closed. Your files are safe.",
  org_wallet_unavailable: 'This organization has no credits set up to pay for this sandbox, so this preview is closed. Your files are safe.',
  org_lapsed: "This organization's plan is not active, so this preview is closed. Your files are safe.",
  allowance_reached: 'The credit allowance that pays for this sandbox is used up for now, so this preview is closed. Your files are safe.',
});

/** Pure: is this an answer that closes a preview? A check that could not be made is not. */
export const closesForCredits = (funding: ActivityFunding): funding is { ok: false; reason: ActivityRefusal } => !funding.ok && funding.reason !== 'unknown';

/** What a preview closed over credits says. Only someone who may run code there is told about the payer's credits. */
export const unfundedPreviewMessage = (reason: ActivityRefusal, mayRunCode: boolean): string =>
  mayRunCode ? UNFUNDED_PREVIEW_MESSAGES[reason] : 'This preview is closed right now.';

/** Pure: may this person run code here, credits aside? `canRunCode` asks about credits only once everything else allows it. */
export const mayRunCodeButForCredits = (result: CanRunCodeResult): boolean => result.ok || isMachineFundingRefusal(result.reason);

/** Pure: does this answer end a preview that is already running? A check that could not be made does not. */
export const endsRunningPreview = (result: CanRunCodeResult): boolean => !result.ok && result.reason !== 'error';

/**
 * Ask `mayContinue` on the interval while a connection is open, and call `onRefused` once when it says no.
 * Returns the stop function, which the connection's own teardown must call. The timer never holds a process open.
 */
export function startPreviewRecheck({
  mayContinue,
  onRefused,
  everyMs = PREVIEW_PAYER_RECHECK_MS,
}: {
  mayContinue: () => Promise<boolean>;
  onRefused: () => void;
  everyMs?: number;
}): () => void {
  let asking = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (asking) return;
    asking = true;
    mayContinue()
      .then((allowed) => {
        if (allowed || stopped) return;
        stop();
        onRefused();
      })
      // An answer we could not get keeps the connection, as it keeps a running preview.
      .catch(() => undefined)
      .finally(() => { asking = false; });
  }, everyMs);
  (timer as { unref?: () => void }).unref?.();
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  return stop;
}
