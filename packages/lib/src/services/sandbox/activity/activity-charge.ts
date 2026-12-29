/** Who pays for a machine's activity, and the hold and charge it goes through: the compute path terminals use. */

import { eq } from '@pagespace/db/operators';
import { db } from '@pagespace/db/db';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { MACHINE_ACTIVITY_KINDS, type MachineActivityKind, type MachineActivityRow } from '@pagespace/db/schema/machine-activity';
import { MACHINE_HOLD_ESTIMATE_CENTS, MACHINE_MARKUP_BPS } from '../../../billing/credit-pricing';
import { chargeMillicents } from '../../../billing/credit-core';
import { computeChargeFor, computeSpendKind, type ComputeCharge } from '../../../billing/compute-charge';
import { computeSettleWalletId, gateComputeCharge, type ComputeGateResult } from '../../../billing/compute-gate';
import { lookupDriveBillingFacts, resolveEnvCharge, resolveSessionPayer } from '../../../billing/sandbox-payer';
import { AIMonitoring } from '../../../monitoring/ai-monitoring';
import { calculateMachineCostDollars } from '../../../monitoring/machine-pricing';
import { MACHINE_ACTIVITY_MODELS } from '../../../monitoring/usage-source';
import { ACTIVITY_HOLD_TTL_MS, chargeOfRow, type MachineActivityPlace, type TimeSpan } from './activity-core';

/**
 * The payer the machine already has: an environment's drive, recorded under the environment's cost owner as its other
 * charges are; else the session's payer, recorded under the session's owner. The viewer is never consulted. Null when
 * the drive cannot be resolved: nobody is charged in its place.
 */
export async function resolveActivityCharge({ driveId, ownerId, envId }: Pick<MachineActivityPlace, 'driveId' | 'ownerId' | 'envId'>): Promise<ComputeCharge | null> {
  if (envId !== null) {
    const [env] = await db.select({ driveId: driveEnvs.driveId, costOwnerId: driveEnvs.costOwnerId }).from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1);
    return env ? resolveEnvCharge({ ...env, lookupDriveBillingFacts }) : null;
  }
  const payer = await resolveSessionPayer({ driveId, ownerId, lookupDriveBillingFacts });
  return payer === null ? null : computeChargeFor(payer, ownerId);
}

const isChargedKind = (kind: MachineActivityRow['kind']): kind is MachineActivityKind => (MACHINE_ACTIVITY_KINDS as readonly string[]).includes(kind);

/** What to reserve: one command's worth, plus the time used and not yet charged. */
export const activityHoldCents = (unsettledMs: number): number =>
  MACHINE_HOLD_ESTIMATE_CENTS + Math.ceil(chargeMillicents(calculateMachineCostDollars({ activeSeconds: unsettledMs / 1000 }), MACHINE_MARKUP_BPS) / 1000);

/** Reserves credits, and takes none of the payer's in-flight slots: those are for commands, terminals and AI. */
export const gateActivity = (charge: ComputeCharge, estCostCents: number): Promise<ComputeGateResult> =>
  gateComputeCharge(charge, { estCostCents, standing: { ttlMs: ACTIVITY_HOLD_TTL_MS } });

/**
 * Charge `ms` of `span` to the row's payer. The usage row names the whole span, because the rest of it was found to be
 * paid already, so nothing settles any part of it again.
 *
 * No hold is passed on: the stretch's own lasts only while it goes on, and this may be long after.
 * `no-payer`: the organization's pool is gone, and its charge never moves to a person.
 */
export async function chargeActivity(row: MachineActivityRow, span: TimeSpan, ms: number): Promise<'charged' | 'not-recorded' | 'no-payer'> {
  const { kind } = row;
  if (!isChargedKind(kind)) throw new Error(`${kind} is only reported, never charged`);
  const charge = chargeOfRow(row);
  const walletId = await computeSettleWalletId(charge);
  if (walletId === null) return 'no-payer';
  const outcome = await AIMonitoring.trackUsage({
    userId: charge.userId,
    walletId,
    provider: 'sprites',
    model: MACHINE_ACTIVITY_MODELS[kind],
    source: kind,
    spendKind: computeSpendKind(charge),
    driveId: row.driveId ?? undefined,
    sessionId: row.holderId,
    providerCostDollars: calculateMachineCostDollars({ activeSeconds: ms / 1000 }),
    duration: Math.round(ms),
    success: true,
    markupBpsOverride: MACHINE_MARKUP_BPS,
    costSource: 'list_price',
    metadata: { type: 'machine_activity', activity: kind, machine: row.machine, holder: row.holderKind, from: span.from.toISOString(), to: span.to.toISOString() },
  });
  return outcome.persisted ? 'charged' : 'not-recorded';
}
