/**
 * `drive_env_approvals` — the server's approval MIRROR on REAL Postgres (GA
 * wave 3, leaf 5). What only the database can prove: the CHECK that an ack
 * cannot exist without a revoke decision, the first-stamp-wins revoke, the ack
 * that lands only on a revoked row, the owed-revoke predicate the hello
 * replays, and the owner-join listing that never shows a machine the user
 * merely used. Non-UTC session locally (America/Chicago).
 *
 * Runs in CI: ci.yml's unit and test:integration steps and the NAMED
 * security.yml `test:db` step.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { driveEnvLocal } from '@pagespace/db/schema/drive-env-local';
import { driveEnvApprovals } from '@pagespace/db/schema/drive-env-approvals';
import { createDbApprovalMirrorStore, type ApprovalMirrorStore } from '../approval-mirror-store';
import { createDbDriveEnvStore } from '../drive-envs-store';
import type { HeldApproval } from '../../../env-bridge/held-approvals';

const ownerId = createId();
const otherOwnerId = createId();
const driveId = createId();
const NOW = new Date('2026-09-09T12:00:00.000Z');
const LATER = new Date('2026-09-09T12:05:00.000Z');

let store: ApprovalMirrorStore;
let envId: string;
let otherEnvId: string;

async function seedLocalEnv(owner: string, name: string): Promise<string> {
  const id = createId();
  await db.insert(driveEnvs).values({ id, driveId, name, substrate: 'local', createdBy: owner, updatedAt: NOW });
  await db.insert(driveEnvLocal).values({ envId: id, ownerId: owner, label: `${name}-book`, enrollmentId: `enr_${id}`, serverPolicy: { ops: ['exec'], checkpoint: false }, updatedAt: NOW });
  return id;
}

const remember = (id: string, over: Partial<{ envId: string; userId: string; scope: 'chat' | 'session' | '30d' | 'until_revoked'; expiresAt: Date | null; createdAt: Date; daemonEpoch: string | null }> = {}) =>
  store.remember({ id, envId: over.envId ?? envId, userId: over.userId ?? ownerId, op: 'exec', summary: "exec: sh -c 'git status'", scope: over.scope ?? '30d', daemonEpoch: over.daemonEpoch, createdAt: over.createdAt ?? NOW, expiresAt: over.expiresAt === undefined ? new Date(NOW.getTime() + 30 * 86_400_000) : over.expiresAt });

beforeAll(async () => {
  store = await createDbApprovalMirrorStore();
  await db.insert(users).values([
    { id: ownerId, email: `mirror-owner-${ownerId}@test.local`, name: 'Owner', updatedAt: NOW },
    { id: otherOwnerId, email: `mirror-other-${otherOwnerId}@test.local`, name: 'Other', updatedAt: NOW },
  ]).onConflictDoNothing();
  await db.insert(drives).values({ id: driveId, name: 'Mirror Drive', slug: `mirror-drive-${driveId}`, ownerId, updatedAt: NOW }).onConflictDoNothing();
});

beforeEach(async () => {
  await db.delete(driveEnvs).where(eq(driveEnvs.driveId, driveId));
  envId = await seedLocalEnv(ownerId, `mine-${createId().slice(0, 6)}`);
  otherEnvId = await seedLocalEnv(otherOwnerId, `theirs-${createId().slice(0, 6)}`);
});

afterAll(async () => {
  await db.delete(driveEnvs).where(eq(driveEnvs.driveId, driveId));
  await deleteDrives(eq(drives.id, driveId));
  await db.delete(users).where(eq(users.id, ownerId));
  await db.delete(users).where(eq(users.id, otherOwnerId));
});

describe('remember — the click ran, the mirror records it', () => {
  it('writes the row once; a second remember for the same id is the first row, unchanged', async () => {
    const first = await remember('ch_1');
    expect(first).toMatchObject({ id: 'ch_1', envId, userId: ownerId, op: 'exec', scope: '30d', revokedAt: null, revokeAcknowledgedAt: null });
    expect(first.createdAt.getTime()).toBe(NOW.getTime());
    const again = await remember('ch_1', { scope: 'until_revoked' });
    expect(again.scope).toBe('30d');
  });

  it('a `once` scope cannot be stored (CHECK): the vocabulary is the durable set', async () => {
    await expect(db.insert(driveEnvApprovals).values({ id: 'ch_once', envId, userId: ownerId, op: 'exec', summary: 's', scope: 'once', createdAt: NOW })).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23514' }) });
  });
});

describe('the revoke owed to the machine', () => {
  it('markRevoked stamps once (the first decision stays); markAcknowledged lands ONLY on a revoked, unacknowledged row and records the machine\'s count', async () => {
    await remember('ch_1');
    expect(await store.markAcknowledged({ id: 'ch_1', envId, removed: 2, now: LATER })).toBeNull();
    const revoked = await store.markRevoked({ id: 'ch_1', envId, by: ownerId, now: LATER });
    expect(revoked).toMatchObject({ revokedAt: LATER, revokedBy: ownerId, revokeAcknowledgedAt: null });
    const again = await store.markRevoked({ id: 'ch_1', envId, by: 'someone-else', now: new Date(LATER.getTime() + 1000) });
    expect(again).toMatchObject({ revokedAt: LATER, revokedBy: ownerId });
    const acked = await store.markAcknowledged({ id: 'ch_1', envId, removed: 2, now: new Date(LATER.getTime() + 2000) });
    expect(acked).toMatchObject({ revokeRemoved: 2 });
    expect(acked!.revokeAcknowledgedAt!.getTime()).toBe(LATER.getTime() + 2000);
    expect(await store.markAcknowledged({ id: 'ch_1', envId, removed: 9, now: LATER })).toBeNull();
    expect(await store.markRevoked({ id: 'ch_nope', envId, by: ownerId, now: LATER })).toBeNull();
  });

  it('markRevoked and markAcknowledged are scoped to the env: an id from ANOTHER env is neither stamped revoked nor acknowledged (Codex P1 on #2590)', async () => {
    await remember('ch_theirs', { envId: otherEnvId, userId: otherOwnerId });
    expect(await store.markRevoked({ id: 'ch_theirs', envId, by: ownerId, now: LATER })).toBeNull();
    expect((await store.findById('ch_theirs'))?.revokedAt).toBeNull();
    await store.markRevoked({ id: 'ch_theirs', envId: otherEnvId, by: otherOwnerId, now: LATER });
    expect(await store.markAcknowledged({ id: 'ch_theirs', envId, removed: 1, now: LATER })).toBeNull();
    expect((await store.findById('ch_theirs'))?.revokeAcknowledgedAt).toBeNull();
  });

  it('the CHECK refuses an ack without a revoke decision', async () => {
    await expect(db.insert(driveEnvApprovals).values({ id: 'ch_bad', envId, userId: ownerId, op: 'exec', summary: 's', scope: '30d', createdAt: NOW, revokeAcknowledgedAt: NOW })).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23514' }) });
  });

  it('listUnacknowledgedRevokes: exactly the rows revoked and not acked, this env only, oldest decision first — what the hello replays', async () => {
    await remember('ch_a');
    await remember('ch_b');
    await remember('ch_c');
    await remember('ch_theirs', { envId: otherEnvId, userId: otherOwnerId });
    await store.markRevoked({ id: 'ch_b', envId, by: ownerId, now: LATER });
    await store.markRevoked({ id: 'ch_a', envId, by: ownerId, now: new Date(LATER.getTime() + 1000) });
    await store.markRevoked({ id: 'ch_theirs', envId: otherEnvId, by: otherOwnerId, now: LATER });
    await store.markRevoked({ id: 'ch_c', envId, by: ownerId, now: new Date(LATER.getTime() + 2000) });
    await store.markAcknowledged({ id: 'ch_c', envId, removed: 1, now: new Date(LATER.getTime() + 3000) });
    expect((await store.listUnacknowledgedRevokes(envId)).map((row) => row.id)).toEqual(['ch_b', 'ch_a']);
  });
});

describe('Codex P2 #7 (review round 1) — session-scoped rows die with the daemon process', () => {
  it('a hello from a DIFFERENT epoch expires this env\'s session rows (expiresAt = now); 30d rows and other envs are untouched; the same epoch expires nothing', async () => {
    await remember('ch_session_old', { scope: 'session', expiresAt: null, daemonEpoch: 'ep_1' });
    await remember('ch_session_unknown', { scope: 'session', expiresAt: null, daemonEpoch: null });
    await remember('ch_30d', { scope: '30d' });
    await remember('ch_theirs_session', { envId: otherEnvId, userId: otherOwnerId, scope: 'session', expiresAt: null, daemonEpoch: 'ep_1' });
    expect(await store.expireSessionRowsForOtherEpoch({ envId, epoch: 'ep_1', now: LATER })).toBe(1);
    expect((await store.listActiveForEnv({ envId, now: LATER, limit: 50 })).map((row) => row.id).sort()).toEqual(['ch_30d', 'ch_session_old']);
    expect(await store.expireSessionRowsForOtherEpoch({ envId, epoch: 'ep_2', now: LATER })).toBe(1);
    expect((await store.listActiveForEnv({ envId, now: LATER, limit: 50 })).map((row) => row.id)).toEqual(['ch_30d']);
    expect((await store.findById('ch_session_old'))?.expiresAt?.getTime()).toBe(LATER.getTime());
    expect((await store.listActiveForEnv({ envId: otherEnvId, now: LATER, limit: 50 })).map((row) => row.id)).toEqual(['ch_theirs_session']);
    expect(await store.expireSessionRowsForOtherEpoch({ envId, epoch: 'ep_2', now: new Date(LATER.getTime() + 1) })).toBe(0);
  });

  it('remember stores the epoch on a process-bound row (session, and chat since LEN-36) only', async () => {
    expect((await remember('ch_s', { scope: 'session', expiresAt: null, daemonEpoch: 'ep_9' })).daemonEpoch).toBe('ep_9');
    expect((await remember('ch_c', { scope: 'chat', expiresAt: null, daemonEpoch: 'ep_9' })).daemonEpoch).toBe('ep_9');
    expect((await remember('ch_d', { scope: '30d', daemonEpoch: 'ep_9' })).daemonEpoch).toBeNull();
  });
});

describe('LEN-36 — reconcile: the mirror follows the approvals the machine attested in its hello', () => {
  const held = (id: string, over: Partial<HeldApproval> = {}): HeldApproval => ({ id, userId: ownerId, op: 'exec', scope: 'until_revoked', subjects: ['exec:/usr/bin/git'], subjectCount: 1, createdAt: NOW.getTime(), expiresAt: null, ...over });
  /** The hello's `recordHello` stores the process epoch before the reconcile runs. */
  const helloFrom = (epoch: string) => db.update(driveEnvLocal).set({ daemonEpoch: epoch }).where(eq(driveEnvLocal.envId, envId));

  beforeEach(async () => {
    await helloFrom('ep_1');
  });

  it('adds an approval the machine holds and the mirror lacks, as found on the computer, listed for the owner', async () => {
    const result = await store.reconcile({ envId, held: { complete: true, entries: [held('ch_minted')] }, daemonEpoch: 'ep_1', now: LATER });
    expect(result).toEqual({ added: 1, aligned: 0, dropped: 0, superseded: false });
    const [row] = await store.listActiveForOwner({ ownerId, now: LATER, limit: 50 });
    expect(row).toMatchObject({ id: 'ch_minted', envId, userId: ownerId, op: 'exec', scope: 'until_revoked', origin: 'computer', summary: 'exec: /usr/bin/git', expiresAt: null, daemonEpoch: null });
  });

  it('a click-route row stays origin click', async () => {
    await remember('ch_clicked');
    expect((await store.findById('ch_clicked'))?.origin).toBe('click');
  });

  it('expires a row the machine no longer holds, and leaves a revoked row to the replay', async () => {
    await remember('ch_gone');
    await remember('ch_revoked');
    await store.markRevoked({ id: 'ch_revoked', envId, by: ownerId, now: NOW });
    const result = await store.reconcile({ envId, held: { complete: true, entries: [] }, daemonEpoch: 'ep_1', now: LATER });
    expect(result).toEqual({ added: 0, aligned: 0, dropped: 1, superseded: false });
    expect((await store.listActiveForEnv({ envId, now: LATER, limit: 50 })).map((row) => [row.id, row.revokePending])).toEqual([['ch_revoked', true]]);
    expect((await store.listUnacknowledgedRevokes(envId)).map((row) => row.id)).toEqual(['ch_revoked']);
  });

  it('never drops a row written after the hello arrived — a click recorded while the sync ran', async () => {
    await remember('ch_after', { createdAt: new Date(LATER.getTime() + 1) });
    expect((await store.reconcile({ envId, held: { complete: true, entries: [] }, daemonEpoch: 'ep_1', now: LATER })).dropped).toBe(0);
    expect((await store.listActiveForEnv({ envId, now: LATER, limit: 50 })).map((row) => row.id)).toEqual(['ch_after']);
  });

  it('a found row the machine no longer holds is deleted, not kept — even when the machine\'s clock dated it ahead of the server', async () => {
    await store.reconcile({ envId, held: { complete: true, entries: [held('ch_skewed', { createdAt: LATER.getTime() + 7_200_000 })] }, daemonEpoch: 'ep_1', now: LATER });
    expect((await store.reconcile({ envId, held: { complete: true, entries: [] }, daemonEpoch: 'ep_1', now: LATER })).dropped).toBe(1);
    expect(await store.findById('ch_skewed')).toBeNull();
  });

  it('a complete hello deletes an EXPIRED found row the machine no longer holds, and keeps an expired click row as the owner\'s record (CodeRabbit on #3118)', async () => {
    await store.reconcile({ envId, held: { complete: true, entries: [held('ch_found_old', { scope: '30d', expiresAt: LATER.getTime() + 1000 })] }, daemonEpoch: 'ep_1', now: LATER });
    await remember('ch_click_old', { scope: '30d', expiresAt: new Date(LATER.getTime() + 1000) });
    const afterExpiry = new Date(LATER.getTime() + 5000);
    const result = await store.reconcile({ envId, held: { complete: true, entries: [] }, daemonEpoch: 'ep_1', now: afterExpiry });
    expect(result.dropped).toBe(1);
    expect(await store.findById('ch_found_old')).toBeNull();
    expect((await store.findById('ch_click_old'))?.expiresAt).toEqual(new Date(LATER.getTime() + 1000));
  });

  it('a click stamped in the hello\'s own millisecond is not dropped by it (CodeRabbit on #3118)', async () => {
    await remember('ch_same_tick', { createdAt: LATER });
    expect((await store.reconcile({ envId, held: { complete: true, entries: [] }, daemonEpoch: 'ep_1', now: LATER })).dropped).toBe(0);
  });

  it('a held entry that expired before the hello arrived takes its mirror row out of the list (CodeRabbit on #3118)', async () => {
    await remember('ch_lapsed', { scope: '30d', expiresAt: new Date(LATER.getTime() + 60_000) });
    const result = await store.reconcile({ envId, held: { complete: true, entries: [held('ch_lapsed', { scope: '30d', expiresAt: LATER.getTime() - 1 })] }, daemonEpoch: 'ep_1', now: LATER });
    expect(result).toEqual({ added: 0, aligned: 1, dropped: 0, superseded: false });
    expect((await store.listActiveForEnv({ envId, now: LATER, limit: 50 })).map((row) => row.id)).toEqual([]);
  });

  it('given an incomplete list, drops nothing', async () => {
    await remember('ch_unseen');
    expect(await store.reconcile({ envId, held: { complete: false, entries: [] }, daemonEpoch: 'ep_1', now: LATER })).toEqual({ added: 0, aligned: 0, dropped: 0, superseded: false });
  });

  it('restores a chat row a restart-expiry hid while the machine still holds it, under the new epoch', async () => {
    await remember('ch_chat', { scope: 'chat', expiresAt: null, daemonEpoch: 'ep_old' });
    await helloFrom('ep_new');
    await store.expireSessionRowsForOtherEpoch({ envId, epoch: 'ep_new', now: LATER });
    const result = await store.reconcile({ envId, held: { complete: true, entries: [held('ch_chat', { scope: 'chat' })] }, daemonEpoch: 'ep_new', now: LATER });
    expect(result).toEqual({ added: 0, aligned: 1, dropped: 0, superseded: false });
    expect(await store.findById('ch_chat')).toMatchObject({ expiresAt: null, daemonEpoch: 'ep_new', origin: 'click' });
  });

  it('a list from a process a newer hello has replaced applies nothing — it cannot restore a row the new process does not hold', async () => {
    await remember('ch_chat_old', { scope: 'chat', expiresAt: null, daemonEpoch: 'ep_1' });
    await helloFrom('ep_2');
    await store.expireSessionRowsForOtherEpoch({ envId, epoch: 'ep_2', now: LATER });
    const stale = await store.reconcile({ envId, held: { complete: true, entries: [held('ch_chat_old', { scope: 'chat' }), held('ch_new')] }, daemonEpoch: 'ep_1', now: LATER });
    expect(stale).toEqual({ added: 0, aligned: 0, dropped: 0, superseded: true });
    expect(await store.listActiveForEnv({ envId, now: LATER, limit: 50 })).toEqual([]);
  });

  it('a click recorded after the reconcile added the same approval takes origin click', async () => {
    await store.reconcile({ envId, held: { complete: true, entries: [held('ch_raced')] }, daemonEpoch: 'ep_1', now: LATER });
    const row = await remember('ch_raced', { scope: 'until_revoked', expiresAt: null });
    expect(row.origin).toBe('click');
    expect(row.summary).toBe("exec: sh -c 'git status'");
  });

  it('never takes over an id that belongs to another env', async () => {
    await remember('ch_theirs', { envId: otherEnvId, userId: otherOwnerId });
    expect((await store.reconcile({ envId, held: { complete: true, entries: [held('ch_theirs')] }, daemonEpoch: 'ep_1', now: LATER })).added).toBe(0);
    expect((await store.findById('ch_theirs'))?.envId).toBe(otherEnvId);
  });

  it('records no principal when the machine names a user that does not exist', async () => {
    await store.reconcile({ envId, held: { complete: true, entries: [held('ch_stranger', { userId: 'no-such-user' })] }, daemonEpoch: 'ep_1', now: LATER });
    expect((await store.findById('ch_stranger'))?.userId).toBeNull();
  });

  it('a found row is revocable like any other: markRevoked then the signed ack', async () => {
    await store.reconcile({ envId, held: { complete: true, entries: [held('ch_found')] }, daemonEpoch: 'ep_1', now: LATER });
    expect((await store.markRevoked({ id: 'ch_found', envId, by: ownerId, now: LATER }))?.revokePending).toBe(true);
    expect((await store.markAcknowledged({ id: 'ch_found', envId, removed: 1, now: LATER }))?.revokePending).toBe(false);
    expect(await store.listActiveForEnv({ envId, now: LATER, limit: 50 })).toEqual([]);
  });

  it('the origin CHECK refuses any other vocabulary', async () => {
    await expect(db.insert(driveEnvApprovals).values({ id: 'ch_bad_origin', envId, userId: ownerId, op: 'exec', summary: 's', scope: '30d', origin: 'server' as 'click', createdAt: NOW })).rejects.toMatchObject({ cause: expect.objectContaining({ code: '23514' }) });
  });
});

describe('the two listings', () => {
  it('Codex P1 #4 (review round 1) — listActiveForEnv keeps a REVOKED-BUT-UNACKNOWLEDGED row (flagged revokePending: the machine may still hold it) and drops it only once the machine acked; expired rows are out, until_revoked never expires; newest first', async () => {
    await remember('ch_live');
    await remember('ch_forever', { scope: 'until_revoked', expiresAt: null, createdAt: new Date(NOW.getTime() + 1000) });
    await remember('ch_expired', { expiresAt: new Date(NOW.getTime() - 1) });
    await remember('ch_revoked_unacked', { createdAt: new Date(NOW.getTime() + 2000) });
    await remember('ch_revoked_acked', { createdAt: new Date(NOW.getTime() + 3000) });
    await store.markRevoked({ id: 'ch_revoked_unacked', envId, by: ownerId, now: LATER });
    await store.markRevoked({ id: 'ch_revoked_acked', envId, by: ownerId, now: LATER });
    await store.markAcknowledged({ id: 'ch_revoked_acked', envId, removed: 1, now: LATER });
    const rows = await store.listActiveForEnv({ envId, now: NOW, limit: 50 });
    expect(rows.map((row) => [row.id, row.revokePending])).toEqual([['ch_revoked_unacked', true], ['ch_forever', false], ['ch_live', false]]);
    expect((await store.listActiveForOwner({ ownerId, now: NOW, limit: 50 })).map((row) => [row.id, row.revokePending])).toEqual([['ch_revoked_unacked', true], ['ch_forever', false], ['ch_live', false]]);
  });

  it('listActiveForOwner: the envs the user OWNS, with the env\'s drive, name and label — an approval the user holds on someone else\'s machine is that owner\'s to see', async () => {
    await remember('ch_mine');
    // The owner clicked on the OTHER owner's machine: the row's userId is the owner, the env is not theirs.
    await remember('ch_on_theirs', { envId: otherEnvId, userId: ownerId });
    const mine = await store.listActiveForOwner({ ownerId, now: NOW, limit: 50 });
    expect(mine.map((row) => row.id)).toEqual(['ch_mine']);
    expect(mine[0]).toMatchObject({ driveId, envLabel: expect.stringContaining('-book') });
    expect((await store.listActiveForOwner({ ownerId: otherOwnerId, now: NOW, limit: 50 })).map((row) => row.id)).toEqual(['ch_on_theirs']);
  });

  it('deleting the env cascades its mirror rows away', async () => {
    await remember('ch_gone');
    await db.delete(driveEnvs).where(eq(driveEnvs.id, envId));
    expect(await store.findById('ch_gone')).toBeNull();
  });
});

describe('listLocalByOwner — the account page\'s machines read (drive-envs-store)', () => {
  it('lists every machine the user OWNS with its env row, and none they merely use', async () => {
    const envStore = await createDbDriveEnvStore();
    const mine = await envStore.listLocalByOwner(ownerId);
    expect(mine.map((row) => row.env.id)).toEqual([envId]);
    expect(mine[0]).toMatchObject({ env: { substrate: 'local', driveId }, local: { ownerId, envId } });
    expect((await envStore.listLocalByOwner(otherOwnerId)).map((row) => row.env.id)).toEqual([otherEnvId]);
    expect(await envStore.listLocalByOwner('nobody')).toEqual([]);
  });
});
