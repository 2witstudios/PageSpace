/**
 * `sweepOrphanedRefs` — erasure reaches the vault (L2·G2 review MED-1). I/O
 * only: pages through every ref the plane holds, asks the main DB which
 * account rows still exist, lets `decideOrphanedRefs` pick the orphans, and
 * deletes each one's material and plane metadata under the tenant's manage
 * role. Reference rows cascade away with their owning user (erasure
 * included), agent page or drive; without this the key would sit in the vault
 * with nothing left that could ever revoke or erase it.
 *
 * The plane process runs it on a timer (`plane-worker.ts`). A ref the sweep
 * cannot erase this time (its tenant is unknown, Infisical is down) is
 * counted as failed and retried on the next run; nothing here throws.
 */
import type { StoreAdapter } from '../store/store-adapter';
import type { AccountId, AccountKind, TenantId } from '@pagespace/db/schema/agent-accounts';
import type { PlaneMetadataRepository } from '../store/plane-metadata-repository';
import type { TenantProvisioner } from '../store/infisical-tenant-provisioner-client';
import type { AgentAccountRepository } from '../agent-account-repository';
import { decideOrphanedRefs, ORPHAN_GRACE_MS } from './decide-orphaned-refs';
import type { ModelKeyCleanupRef, ModelKeyCleanupRepository } from '../model-key-cleanup-repository';
import type { AccountAuthorityDeps } from '../account-authority-executor';
import { modelKeyLockKey, modelKeyTenantUserId } from '../inference/model-key';

const PAGE_SIZE = 200;

export async function sweepOrphanedRefs({
  metadata,
  accounts,
  provisioner,
  store,
  now,
}: {
  readonly metadata: Pick<PlaneMetadataRepository, 'listRefs'>;
  readonly accounts: Pick<AgentAccountRepository, 'existingIds'>;
  readonly provisioner: Pick<TenantProvisioner, 'identityOf'>;
  readonly store: Pick<StoreAdapter, 'delete'>;
  readonly now: () => number;
}): Promise<{ readonly scanned: number; readonly erased: number; readonly failed: number }> {
  let scanned = 0;
  let erased = 0;
  let failed = 0;
  let after: Parameters<PlaneMetadataRepository['listRefs']>[0]['after'] = null;
  for (;;) {
    let page: Awaited<ReturnType<PlaneMetadataRepository['listRefs']>>;
    let live: readonly string[];
    try {
      page = await metadata.listRefs({ after, limit: PAGE_SIZE });
      if (page.length === 0) break;
      live = await accounts.existingIds(page.map(({ ref }) => ref.accountId));
    } catch {
      failed += 1;
      break;
    }
    scanned += page.length;
    for (const ref of decideOrphanedRefs({ refs: page, liveAccountIds: live, now: now() })) {
      const tenant = await provisioner.identityOf(ref.tenantId).catch(() => null);
      const deleted = tenant === null ? null : await store.delete({ ref, identity: { tenantId: ref.tenantId, identityId: tenant.identityId, channel: 'manage', blastRadius: 'tenant' }, upstream: 'not_attempted' }).catch(() => null);
      if (deleted?.ok === true) erased += 1;
      else failed += 1;
    }
    if (page.length < PAGE_SIZE) break;
    after = page[page.length - 1]!.ref;
  }
  return { scanned, erased, failed };
}

/**
 * `sweepAbandonedModelKeys` — a model key's save records a cleanup ref (`model_key_cleanup_refs`, no foreign key)
 * as the last step before its first vault write is sent, and clears it once that write is known (ADR 0009). A ref
 * last recorded more than `ORPHAN_GRACE_MS` ago (no write in flight takes that long) belongs to a save that never
 * finished: its write may have left material with no plane metadata, which `sweepOrphanedRefs` cannot see, and its
 * owner and account row may be gone. Unless its
 * account row shows the key activated (credentialVersion > 0: the plane's metadata owns the material, only the ref is
 * stale), the ref is fenced (the plane then refuses that account's first write), the material is deleted (the plane's
 * delete searches the vault with or without metadata, under the writer lock the fence is checked under), then the row
 * if one is left, then the ref. Paged past every ref, so refs that keep failing never block the ones after them; a ref
 * the sweep cannot finish stays for the next run. Nothing here throws.
 */
export async function sweepAbandonedModelKeys({
  cleanupRefs,
  accounts,
  provisioner,
  store,
  lockModelKey,
  now,
}: {
  readonly cleanupRefs: Pick<ModelKeyCleanupRepository, 'listDue' | 'clear' | 'fence'>;
  /** The per-person lock web's model-key saves hold (`modelKeyLockKey`): a ref is settled only while it is held. */
  readonly lockModelKey: AccountAuthorityDeps['lockAccount'];
  readonly accounts: Pick<AgentAccountRepository, 'find' | 'remove'>;
  readonly provisioner: Pick<TenantProvisioner, 'identityOf'>;
  readonly store: Pick<StoreAdapter, 'delete'>;
  readonly now: () => number;
}): Promise<{ readonly scanned: number; readonly erased: number; readonly failed: number }> {
  const recordedBefore = now() - ORPHAN_GRACE_MS;
  let scanned = 0;
  let erased = 0;
  let failed = 0;
  let after: Parameters<ModelKeyCleanupRepository['listDue']>[0]['after'] = null;
  for (;;) {
    let refs: Awaited<ReturnType<ModelKeyCleanupRepository['listDue']>>;
    try {
      refs = await cleanupRefs.listDue({ recordedBefore, after, limit: PAGE_SIZE });
    } catch {
      failed += 1;
      break;
    }
    scanned += refs.length;
    for (const ref of refs) {
      if (await settle(ref)) erased += 1;
      else failed += 1;
    }
    if (refs.length < PAGE_SIZE) break;
    const last = refs[refs.length - 1]!;
    after = { recordedAt: last.recordedAt, accountId: last.accountId };
  }
  return { scanned, erased, failed };

  // Under the person's model-key lock: a save that recorded this ref and has not sent its write yet holds that lock,
  // however long it stalls, so the ref is skipped this run. A save whose process died has released it.
  async function settle(cleanup: ModelKeyCleanupRef): Promise<boolean> {
    const userId = modelKeyTenantUserId(cleanup.tenantId);
    if (userId === null) return false;
    const locked = await lockModelKey(modelKeyLockKey(userId), () => settleLocked(cleanup)).catch(() => ({ acquired: false }) as const);
    return locked.acquired && locked.result;
  }

  async function settleLocked(cleanup: ModelKeyCleanupRef): Promise<boolean> {
    const row = await accounts.find(cleanup.accountId).catch(() => undefined);
    if (row === undefined) return false;
    if (row === null || row.credentialVersion === 0) {
      // Fenced BEFORE the delete: from here the plane refuses this account's first write (checked under the writer lock
      // the delete takes), so a write still in flight either finished before the delete or never lands. A ref stays
      // fenced until the delete succeeded, so it is still the reference if this pass cannot finish.
      if (!(await cleanupRefs.fence(cleanup.accountId).then(() => true, () => false))) return false;
      const ref = { tenantId: cleanup.tenantId as TenantId, accountId: cleanup.accountId as AccountId, kind: cleanup.kind as AccountKind };
      const tenant = await provisioner.identityOf(ref.tenantId).catch(() => null);
      const deleted = tenant === null ? null : await store.delete({ ref, identity: { tenantId: ref.tenantId, identityId: tenant.identityId, channel: 'manage', blastRadius: 'tenant' }, upstream: 'not_attempted' }).catch(() => null);
      if (deleted === null || (!deleted.ok && deleted.reason !== 'not_found')) return false;
      if (row !== null && !(await accounts.remove(row.id).then(() => true, () => false))) return false;
    }
    return cleanupRefs.clear(cleanup.accountId).then(() => true, () => false);
  }
}
