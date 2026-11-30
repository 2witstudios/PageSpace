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
 *    pays for its own drives' calls. That is a routing rule, not a fallback;
 *  - the person is who funds the call (I9): it runs in no drive, or in a drive
 *    they own, whose wallet is their own money. In someone else's drive its
 *    wallet may pay, so the call stays on PageSpace's key and is billed as before;
 *  - the conversation has never run on PageSpace's key (I10): a turn on PageSpace's
 *    key may have read an org's content into the history (a global turn in an org
 *    drive, a tool read under a model the org allows), and that history is replayed
 *    on every later turn. A conversation moves from the person's key to PageSpace's,
 *    never back. On the person's key, the tool boundary refuses org drives
 *    (actor-permissions.ts), so their own turns never add org content.
 * Otherwise `managed`, exactly as before the flag existed.
 *
 * And once a call would use the person's key, it never quietly switches to
 * PageSpace's key (I7): if the credential plane is not configured, or whether the
 * flag is on cannot be read, the call is refused with a reason the person can read.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray, ne } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { modelKeyManagedConversations } from '@pagespace/db/schema/model-key-history';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import { createAgentAccountRepository } from '@pagespace/lib/agent-accounts/agent-account-repository';
import { isModelKeyAccount } from '@pagespace/lib/agent-accounts/inference/model-key';
import { isAgentAccountsConfigured } from '@/lib/agent-accounts/agent-accounts-config';
import { getBackendProvider } from './provider-backend';

export type ModelKeySource = 'managed' | 'user_key';

export type ModelKeyDecision =
  | { readonly source: 'user_key' }
  /**
   * `byokActive`: whether the person has their own key switched on — then a managed call in a conversation is marked
   * (I10), since that conversation could otherwise move to their key later. Absent when the decision did not read it.
   */
  | { readonly source: 'managed'; readonly byokActive?: boolean }
  | { readonly source: 'refused'; readonly reason: 'byok_unavailable' };

const MANAGED: ModelKeyDecision = Object.freeze({ source: 'managed' });
const MANAGED_NO_OWN_KEY: ModelKeyDecision = Object.freeze({ source: 'managed', byokActive: false });
const MANAGED_OWN_KEY: ModelKeyDecision = Object.freeze({ source: 'managed', byokActive: true });
const REFUSED: ModelKeyDecision = Object.freeze({ source: 'refused', reason: 'byok_unavailable' });

export type ModelKeyFacts = {
  readonly onPrem: boolean;
  /** The backend the resolved provider runs on (`openrouter` for every cloud vendor). */
  readonly backend: string;
  /** Whether the flag is on for this person; null when the lookup failed (the state is unknown, not off). */
  readonly flagEnabled: boolean | null;
  readonly hasModelKey: boolean;
  /** The call's drive, a content drive, or derived content belongs to an org. */
  readonly orgGoverned: boolean;
  /** The call runs in a drive someone else owns, whose wallet may fund it. */
  readonly fundedByAnother: boolean;
  /** The conversation already has a call on PageSpace's key. */
  readonly conversationOnManagedKey: boolean;
  /** The credential plane and grant-signing key are configured on this deployment. */
  readonly planeConfigured: boolean;
};

export function decideModelKeySource(facts: ModelKeyFacts): ModelKeyDecision {
  if (facts.onPrem) return MANAGED_NO_OWN_KEY;
  if (facts.flagEnabled === false || !facts.hasModelKey) return MANAGED_NO_OWN_KEY;
  if (facts.backend !== 'openrouter' || facts.orgGoverned || facts.fundedByAnother || facts.conversationOnManagedKey) return MANAGED_OWN_KEY;
  if (facts.flagEnabled === null || !facts.planeConfigured) return REFUSED;
  return { source: 'user_key' };
}

export type ModelKeyCallScope = {
  readonly userId: string;
  /** The resolved provider that will run (catalog key, e.g. `anthropic`, `openrouter`, `glm`). */
  readonly provider: string;
  /** The drive the call runs in and spends in; null when none. */
  readonly driveId: string | null;
  /** Other drives whose content reaches the model (an agent's home drive, its context drives). */
  readonly contentDriveIds?: readonly string[];
  /** Orgs whose derived content reaches the model (memory distilled from an org's conversations). */
  readonly contentOrgIds?: readonly string[];
  /** The conversation whose history the call replays, if any. */
  readonly conversationId?: string | null;
};

const uniqueIds = (ids: ReadonlyArray<string | null | undefined>): string[] =>
  [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))];

async function readFlag(userId: string): Promise<boolean | null> {
  try {
    return await isFeatureEnabled('byok_model_key', userId);
  } catch {
    return null;
  }
}

async function hasActiveModelKey(userId: string): Promise<boolean> {
  const rows = await createAgentAccountRepository({ db }).listForUser(userId);
  return rows.some((row) => isModelKeyAccount(row) && row.ownerKind === 'user' && row.status === 'active' && row.credentialVersion > 0);
}

/**
 * Whether a conversation ever ran on PageSpace's key (I10): marked before its managed call ran (written by the
 * provider factory for a person with their own key switched on), or — for a conversation older than the mark, or a
 * person who had no key then — a managed call in its usage log.
 */
export async function conversationRanOnManagedKey(conversationId: string | null | undefined): Promise<boolean> {
  if (typeof conversationId !== 'string' || conversationId.length === 0) return false;
  const [marked] = await db
    .select({ conversationId: modelKeyManagedConversations.conversationId })
    .from(modelKeyManagedConversations)
    .where(eq(modelKeyManagedConversations.conversationId, conversationId))
    .limit(1);
  if (marked !== undefined) return true;
  const [row] = await db
    .select({ id: aiUsageLogs.id })
    .from(aiUsageLogs)
    .where(and(eq(aiUsageLogs.conversationId, conversationId), ne(aiUsageLogs.keySource, 'user_key')))
    .limit(1);
  return row !== undefined;
}

/**
 * Mark a conversation as having run on PageSpace's key, BEFORE that call runs, so the mark is durable before any
 * content it protects is saved (a side question, a later turn, a compaction read it). Only for a person with their
 * own key switched on: nobody else's conversation can move to a personal key. `byokActive` from the decision spares
 * the lookup; absent, it is read here. A failed write is logged, and the call still runs: the usage log remains the
 * record, so only a failure of both would leave the conversation unmarked.
 */
export async function markManagedConversation(input: {
  readonly userId: string;
  readonly conversationId: string | null | undefined;
  readonly byokActive?: boolean;
}): Promise<void> {
  const { userId, conversationId } = input;
  if (typeof conversationId !== 'string' || conversationId.length === 0 || input.byokActive === false) return;
  try {
    const active = input.byokActive ?? ((await readFlag(userId)) !== false && (await hasActiveModelKey(userId)));
    if (!active) return;
    await db.insert(modelKeyManagedConversations).values({ conversationId, userId }).onConflictDoNothing();
  } catch (error) {
    loggers.ai.warn('BYOK: could not mark a conversation as run on PageSpace\'s key', { conversationId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Read the facts and decide. Cheap when the flag is off (one indexed read, no account lookup). */
export async function resolveModelKeySource(scope: ModelKeyCallScope): Promise<ModelKeyDecision> {
  const onPrem = isOnPrem();
  const backend = getBackendProvider(scope.provider);
  if (onPrem) return MANAGED_NO_OWN_KEY;
  // Not OpenRouter: never the person's key, and not worth a read to learn whether they have one (`markManagedConversation`
  // reads it when it matters).
  if (backend !== 'openrouter') return MANAGED;
  const flagEnabled = await readFlag(scope.userId);
  if (flagEnabled === false) return MANAGED_NO_OWN_KEY;
  let hasModelKey: boolean;
  try {
    hasModelKey = await hasActiveModelKey(scope.userId);
  } catch (error) {
    // Neither the flag nor the keys could be read: nothing shows this person has a key to protect, and PageSpace's
    // path reads the same database for its own credit gate, so it decides. With the flag known on, it is an error.
    if (flagEnabled === null) return MANAGED;
    throw error;
  }
  if (!hasModelKey) return MANAGED_NO_OWN_KEY;

  const driveIds = uniqueIds([scope.driveId, ...(scope.contentDriveIds ?? [])]);
  const driveRows = driveIds.length === 0 ? [] : await db.select({ id: drives.id, orgId: drives.orgId, ownerId: drives.ownerId }).from(drives).where(inArray(drives.id, driveIds));
  const orgGoverned = uniqueIds(scope.contentOrgIds ?? []).length > 0 || driveRows.some((drive) => drive.orgId !== null);
  // A drive that no longer exists has no owner to prove: it is not the person's.
  const callDrive = scope.driveId ? driveRows.find((drive) => drive.id === scope.driveId) : undefined;
  const fundedByAnother = typeof scope.driveId === 'string' && scope.driveId.length > 0 && !(callDrive && isDriveLead(scope.userId, callDrive));
  const conversationOnManagedKey = orgGoverned || fundedByAnother ? false : await conversationRanOnManagedKey(scope.conversationId);

  return decideModelKeySource({ onPrem, backend, flagEnabled, hasModelKey, orgGoverned, fundedByAnother, conversationOnManagedKey, planeConfigured: isAgentAccountsConfigured() });
}

/**
 * For a gate that runs before its steps' providers are known (a workflow, a trigger): whether a run by this
 * person in this drive will run on their own key. Every cloud model goes through OpenRouter, so the answer is
 * the OpenRouter decision. Only true when the gated person is also the one whose key the executor uses (the
 * creator) and owns the drive; a step that ends up on PageSpace's key anyway is still billed at settle, it
 * just took no hold.
 */
export async function runsOnOwnKey({ userId, driveId }: { readonly userId: string; readonly driveId: string | null }): Promise<boolean> {
  return (await resolveModelKeySource({ userId, provider: 'openrouter', driveId })).source === 'user_key';
}

/** Whether a call on this key source is billed in PageSpace credits. */
export function isBilledKeySource(source: ModelKeySource | undefined): boolean {
  return source !== 'user_key';
}
