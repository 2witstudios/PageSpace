/**
 * WHOSE KEY PAYS FOR A MODEL CALL (ADR 0009) — one decision, made once per call
 * and carried to the credit gate, the provider and billing alike, so the three
 * can never disagree about it.
 *
 * `user_key` only when every one of these holds:
 *  - not on-prem, and the call goes to OpenRouter (local and flat-rate
 *    providers never take a person's key);
 *  - an admin turned the `byok_model_key` flag on for this person;
 *  - the person has an active model key;
 *  - no org governs the call or its content (I6): a personal OpenRouter account
 *    would otherwise log an org's content outside the org's control, and the org
 *    pays for its own drives' calls. That is a routing rule, not a fallback.
 * Otherwise `managed`, exactly as before the flag existed.
 *
 * And once a call would use the person's key, it never quietly switches to
 * PageSpace's key (I7): if the credential plane is not configured, the call is
 * refused with a reason the person can read.
 */
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import { createAgentAccountRepository } from '@pagespace/lib/agent-accounts/agent-account-repository';
import { isModelKeyAccount } from '@pagespace/lib/agent-accounts/inference/model-key';
import { isAgentAccountsConfigured } from '@/lib/agent-accounts/agent-accounts-config';
import { getBackendProvider } from './provider-backend';

export type ModelKeySource = 'managed' | 'user_key';

export type ModelKeyDecision = { readonly source: ModelKeySource } | { readonly source: 'refused'; readonly reason: 'byok_unavailable' };

export type ModelKeyFacts = {
  readonly onPrem: boolean;
  /** The backend the resolved provider runs on (`openrouter` for every cloud vendor). */
  readonly backend: string;
  readonly flagEnabled: boolean;
  readonly hasModelKey: boolean;
  /** The call's drive, a content drive, or derived content belongs to an org. */
  readonly orgGoverned: boolean;
  /** The credential plane and grant-signing key are configured on this deployment. */
  readonly planeConfigured: boolean;
};

export function decideModelKeySource(facts: ModelKeyFacts): ModelKeyDecision {
  if (facts.onPrem || facts.backend !== 'openrouter') return { source: 'managed' };
  if (!facts.flagEnabled || !facts.hasModelKey || facts.orgGoverned) return { source: 'managed' };
  if (!facts.planeConfigured) return { source: 'refused', reason: 'byok_unavailable' };
  return { source: 'user_key' };
}

export type ModelKeyCallScope = {
  readonly userId: string;
  /** The resolved provider that will run (catalog key, e.g. `anthropic`, `openrouter`, `glm`). */
  readonly provider: string;
  /** The drive the call runs in; null when none. */
  readonly driveId: string | null;
  readonly contentDriveIds?: readonly string[];
  readonly contentOrgIds?: readonly string[];
};

/** Read the facts and decide. Cheap when the flag is off (one indexed read, no account lookup). */
export async function resolveModelKeySource(scope: ModelKeyCallScope): Promise<ModelKeyDecision> {
  const onPrem = isOnPrem();
  const backend = getBackendProvider(scope.provider);
  if (onPrem || backend !== 'openrouter') return { source: 'managed' };
  const flagEnabled = await isFeatureEnabled('byok_model_key', scope.userId).catch(() => false);
  if (!flagEnabled) return { source: 'managed' };

  const driveIds = [...new Set([scope.driveId, ...(scope.contentDriveIds ?? [])].filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const orgDrives = driveIds.length === 0 ? [] : await db.select({ orgId: drives.orgId }).from(drives).where(inArray(drives.id, driveIds));
  const orgGoverned = (scope.contentOrgIds?.length ?? 0) > 0 || orgDrives.some((drive) => drive.orgId !== null);

  const rows = await createAgentAccountRepository({ db }).listForUser(scope.userId);
  const hasModelKey = rows.some((row) => isModelKeyAccount(row) && row.ownerKind === 'user' && row.status === 'active' && row.credentialVersion > 0);

  return decideModelKeySource({ onPrem, backend, flagEnabled, hasModelKey, orgGoverned, planeConfigured: isAgentAccountsConfigured() });
}

/**
 * For a gate that runs before its steps' providers are known (a workflow, a trigger): whether a run by this
 * person in this drive will run on their own key. Every cloud model goes through OpenRouter, so the answer is
 * the OpenRouter decision. Only true when the gated person is also the one whose key the executor uses (the
 * creator); a step that ends up on PageSpace's key anyway (an org-governed content drive) is still billed at
 * settle, it just took no hold.
 */
export async function runsOnOwnKey({ userId, driveId }: { readonly userId: string; readonly driveId: string | null }): Promise<boolean> {
  return (await resolveModelKeySource({ userId, provider: 'openrouter', driveId })).source === 'user_key';
}

/** Whether a call on this key source is billed in PageSpace credits. */
export function isBilledKeySource(source: ModelKeySource | undefined): boolean {
  return source !== 'user_key';
}
