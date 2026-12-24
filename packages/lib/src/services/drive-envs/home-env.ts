/**
 * The payer's HOME env — the one cloud machine the Free plan includes.
 *
 * Every user has one Home drive (never an org's, by CHECK) and that drive has at
 * most one env with `isHome` (partial unique index), so "the Home env" is one
 * machine per person by construction. Paid plans may run code in any env or
 * ephemeral sandbox; a Free payer may run code in this one and nowhere else.
 *
 * `isHome` is written only by `ensureHomeEnv`, never by a user-facing create, so
 * the row is the proof. Callers hand over the env id they are about to use and
 * the row answers: nobody asserts "this is Home".
 */

import { isFreeHomeComputeEnabled, isSandboxAvailable } from '../../billing/sandbox-eligibility';
import type { SubscriptionTier } from '../../billing/subscription-tiers';

export interface HomeEnvRef {
  envId: string;
  /** The drive the run is authorized and billed against; the env must live in it. */
  driveId: string;
}

/** Is `envId` the cloud Home env of `driveId`, and `driveId` a Home drive? */
export async function isHomeEnvOfDrive({ envId, driveId }: HomeEnvRef): Promise<boolean> {
  // Lazy, like can-run-code's default deps: callers that inject a fake never load the DB graph.
  const [{ db }, { and, eq }, { drives }, { driveEnvs }] = await Promise.all([
    import('@pagespace/db/db'),
    import('@pagespace/db/operators'),
    import('@pagespace/db/schema/core'),
    import('@pagespace/db/schema/drive-envs'),
  ]);
  const [row] = await db
    .select({ id: driveEnvs.id })
    .from(driveEnvs)
    .innerJoin(drives, eq(drives.id, driveEnvs.driveId))
    .where(
      and(
        eq(driveEnvs.id, envId),
        eq(driveEnvs.driveId, driveId),
        eq(driveEnvs.isHome, true),
        eq(driveEnvs.substrate, 'sprite'),
        eq(drives.kind, 'HOME'),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The Home env id a run's context carries when the payer's plan covers only that
 * machine; undefined when the plan covers every machine or Free does not include
 * Home here (no read is made either way), or when the run is not in Home.
 */
export async function resolveHomeEnvId(
  run: { tier: SubscriptionTier; envId: string | null | undefined; driveId: string | null | undefined },
  isHomeEnv: (ref: HomeEnvRef) => Promise<boolean> = isHomeEnvOfDrive,
): Promise<string | undefined> {
  if (!isFreeHomeComputeEnabled() || isSandboxAvailable(run.tier) || !run.envId || !run.driveId) return undefined;
  return (await isHomeEnv({ envId: run.envId, driveId: run.driveId })) ? run.envId : undefined;
}
