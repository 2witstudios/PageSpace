/**
 * Feature-flag storage. I/O only: `decideFeatureFlag` decides; this file reads and
 * writes the two rows it decides from.
 */
import { db as defaultDb } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { featureFlags, featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { getDeploymentMode, type DeploymentMode } from '../deployment-mode';
import type { FeatureFlagKey } from './flags';
import { FEATURE_FLAG_KEYS, FEATURE_FLAGS } from './flags';
import { decideFeatureFlag } from './decide-feature-flag';

export type FeatureFlagDatabase = Pick<typeof defaultDb, 'select' | 'insert' | 'delete'>;

export type FeatureFlagState = { readonly key: FeatureFlagKey; readonly enabledByDefault: boolean; readonly updatedAt: Date | null; readonly userOverrideCount: number };
export type FeatureFlagOverride = { readonly userId: string; readonly enabled: boolean; readonly updatedAt: Date; readonly updatedBy: string | null };

export type FeatureFlagRepository = {
  readonly isEnabled: (input: { readonly flag: FeatureFlagKey; readonly userId: string }) => Promise<boolean>;
  readonly list: () => Promise<readonly FeatureFlagState[]>;
  readonly setDefault: (input: { readonly flag: FeatureFlagKey; readonly enabled: boolean; readonly adminUserId: string }) => Promise<void>;
  readonly listOverrides: (flag: FeatureFlagKey) => Promise<readonly FeatureFlagOverride[]>;
  readonly setOverride: (input: { readonly flag: FeatureFlagKey; readonly userId: string; readonly enabled: boolean; readonly adminUserId: string }) => Promise<void>;
  readonly removeOverride: (input: { readonly flag: FeatureFlagKey; readonly userId: string }) => Promise<boolean>;
};

export function createFeatureFlagRepository({ db = defaultDb, deploymentMode = getDeploymentMode }: { readonly db?: FeatureFlagDatabase; readonly deploymentMode?: () => DeploymentMode } = {}): FeatureFlagRepository {
  return {
    async isEnabled({ flag, userId }) {
      const [flagRows, overrideRows] = await Promise.all([
        db.select({ enabledByDefault: featureFlags.enabledByDefault }).from(featureFlags).where(eq(featureFlags.key, flag)).limit(1),
        db
          .select({ enabled: featureFlagUserOverrides.enabled })
          .from(featureFlagUserOverrides)
          .where(and(eq(featureFlagUserOverrides.flagKey, flag), eq(featureFlagUserOverrides.userId, userId)))
          .limit(1),
      ]);
      return decideFeatureFlag({ flag, deploymentMode: deploymentMode(), enabledByDefault: flagRows[0]?.enabledByDefault ?? null, userOverride: overrideRows[0]?.enabled ?? null });
    },

    async list() {
      const [rows, overrides] = await Promise.all([
        db.select().from(featureFlags),
        db.select({ flagKey: featureFlagUserOverrides.flagKey }).from(featureFlagUserOverrides),
      ]);
      return FEATURE_FLAG_KEYS.map((key) => {
        const row = rows.find((candidate) => candidate.key === key);
        return { key, enabledByDefault: row?.enabledByDefault ?? FEATURE_FLAGS[key].onWhenUnset, updatedAt: row?.updatedAt ?? null, userOverrideCount: overrides.filter((override) => override.flagKey === key).length };
      });
    },

    async setDefault({ flag, enabled, adminUserId }) {
      const now = new Date();
      await db
        .insert(featureFlags)
        .values({ key: flag, enabledByDefault: enabled, updatedAt: now, updatedBy: adminUserId })
        .onConflictDoUpdate({ target: featureFlags.key, set: { enabledByDefault: enabled, updatedAt: now, updatedBy: adminUserId } });
    },

    async listOverrides(flag) {
      return db
        .select({ userId: featureFlagUserOverrides.userId, enabled: featureFlagUserOverrides.enabled, updatedAt: featureFlagUserOverrides.updatedAt, updatedBy: featureFlagUserOverrides.updatedBy })
        .from(featureFlagUserOverrides)
        .where(eq(featureFlagUserOverrides.flagKey, flag));
    },

    async setOverride({ flag, userId, enabled, adminUserId }) {
      const now = new Date();
      await db
        .insert(featureFlagUserOverrides)
        .values({ flagKey: flag, userId, enabled, updatedAt: now, updatedBy: adminUserId })
        .onConflictDoUpdate({ target: [featureFlagUserOverrides.flagKey, featureFlagUserOverrides.userId], set: { enabled, updatedAt: now, updatedBy: adminUserId } });
    },

    async removeOverride({ flag, userId }) {
      const removed = await db
        .delete(featureFlagUserOverrides)
        .where(and(eq(featureFlagUserOverrides.flagKey, flag), eq(featureFlagUserOverrides.userId, userId)))
        .returning({ userId: featureFlagUserOverrides.userId });
      return removed.length > 0;
    },
  };
}

let shared: FeatureFlagRepository | null = null;

/** Whether `flag` is on for `userId` right now (no cache: an admin's change applies to the next call). */
export function isFeatureEnabled(flag: FeatureFlagKey, userId: string): Promise<boolean> {
  shared ??= createFeatureFlagRepository();
  return shared.isEnabled({ flag, userId });
}
