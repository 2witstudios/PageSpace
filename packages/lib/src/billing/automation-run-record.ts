/**
 * automation-run-record — the text a refused automation run records, and reading it back (Spec
 * SPEND-6, D-OW-34, D-OW-36).
 *
 * A workflow run, a task trigger and a calendar or webhook trigger store a refused run as its
 * error text (workflow_runs.error, lastFireError). That text is WRITTEN here and READ here only,
 * so the workflow and trigger surfaces can show why a run was skipped through
 * spend-refusal-copy without ever parsing a message they did not produce: the format and its
 * reader are one module, pinned by a round-trip test.
 *
 * PURE and client-safe.
 */
import type { GateReason } from './credit-core';
import type { SpendRefusal } from './credit-gate';
import { REFUSAL_REASONS, SKIP_REASONS } from './spend-refusal-copy';
import type { RefusalReason, SkipReason } from './wallet-core';

const PREFIX = 'AI credit gate denied: ';

/** The run error for a denied gate; a refused source adds why ("… (creator_departed)"). */
export const creditDeniedError = (reason: GateReason, refusal?: SpendRefusal): string =>
  refusal ? `${PREFIX}${reason} (${refusal.reason})` : `${PREFIX}${reason}`;

/** Exactly the shape creditDeniedError writes for a refusal: a gate reason, then a snake_case reason. */
const DENIED_WITH_REASON = /^AI credit gate denied: [a-z_]+ \(([a-z_]+)\)$/;

const KNOWN_REASONS: readonly (RefusalReason | SkipReason)[] = [...REFUSAL_REASONS, ...SKIP_REASONS];

/** The skip or refusal reason a run's error records, or null when it records none. */
export function runSkipReason(error: string | null | undefined): RefusalReason | SkipReason | null {
  if (!error) return null;
  const recorded = DENIED_WITH_REASON.exec(error)?.[1];
  return KNOWN_REASONS.find((reason) => reason === recorded) ?? null;
}

/** Why the gate refused a run without naming a source: every denial but `source_refused`. */
export type DeniedReason = Exclude<GateReason, 'unlimited' | 'ok' | 'source_refused'>;

/** Keyed, so a new gate reason does not compile until it is read back here too. */
const DENIED_REASONS: Record<DeniedReason, true> = {
  out_of_credits: true,
  daily_cap_exceeded: true,
  too_many_in_flight: true,
  needs_init: true,
  requires_funding: true,
};

const isDeniedReason = (reason: string): reason is DeniedReason => Object.prototype.hasOwnProperty.call(DENIED_REASONS, reason);

/**
 * The gate reason of a denial that named no source, or null. A wallet that is nearly empty is
 * refused this way: it passes the source check and then falls short of the reserve.
 */
export function runDeniedReason(error: string | null | undefined): DeniedReason | null {
  if (!error?.startsWith(PREFIX)) return null;
  const recorded = error.slice(PREFIX.length);
  return isDeniedReason(recorded) ? recorded : null;
}

/** Why a run was refused before it started, whichever way it was recorded, or null when it wasn't. */
export const runRefusedReason = (error: string | null | undefined): RefusalReason | SkipReason | DeniedReason | null =>
  runSkipReason(error) ?? runDeniedReason(error);

export type AutomationRunState =
  | { kind: 'owner_left' }
  | { kind: 'skipped'; reason: RefusalReason | SkipReason | DeniedReason }
  | { kind: 'normal' };

/**
 * What a workflow or trigger row shows beside its last run: owner-left (D-OW-36: disabled until
 * an Owner or Admin reassigns or deletes it), skipped with why (SPEND-6), or its plain status.
 */
export function automationRunState(input: { ownerLeftAt: string | Date | null | undefined; lastRunStatus: string | null; lastRunError: string | null }): AutomationRunState {
  if (input.ownerLeftAt) return { kind: 'owner_left' };
  const reason = runRefusedReason(input.lastRunError);
  return reason ? { kind: 'skipped', reason } : { kind: 'normal' };
}
