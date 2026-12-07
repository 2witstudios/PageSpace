/**
 * LEN-7 / LEN-8 / LEN-11 / LEN-13 — the access level and per-agent exceptions
 * at the service layer, against the in-memory fake store: the owner-only
 * refusals, the allow-set derived from the level, and the rule that a report
 * from the machine can only lower what the owner sees.
 */
import { describe, it, expect } from 'vitest';
import { createDriveEnv, setLocalEnvAccessLevel, setLocalEnvAgentExceptions, recordLocalEnvEffectiveAccessLevel, type LocalEnvIdentityDeps } from '../drive-envs';
import { accessLevelOps, lowerAccessLevel } from '../../../env-bridge/access-level';
import { makeDriveEnvStore, DRIVE_ID, PAYER_ID, NOW } from './fakes';

const identity: LocalEnvIdentityDeps = {
  random: (length) => new Uint8Array(length),
  hash: () => 'hash',
  fingerprint: () => 'fp',
  isEd25519PublicKey: () => true,
  verify: () => true,
  newEnrollmentId: () => 'enr-1',
  signingKey: { keyId: 'srv-k1', publicKey: new Uint8Array(32) },
};

async function harness(level: 'files_only' | 'ask_me' | 'full_access' = 'ask_me') {
  const fake = makeDriveEnvStore([], () => NOW);
  const deps = { store: fake.store, getDriveOrgPolicies: async () => null, admitCreator: async () => ({ allowed: true as const }), resolvePayer: async () => ({ payerId: PAYER_ID, tier: 'pro' as const }), now: () => NOW, identity };
  const created = await createDriveEnv({ driveId: DRIVE_ID, name: 'mac', createdBy: 'owner-1', local: { label: 'mac', ownerId: 'owner-1', accessLevel: level }, deps });
  if (!created.ok) throw new Error(created.reason);
  const envId = created.env.id;
  const later = new Date(NOW.getTime() + 60_000);
  const serviceDeps = { store: fake.store, now: () => later };
  return { fake, envId, serviceDeps };
}

describe('setLocalEnvAccessLevel (LEN-7, LEN-11) — the owner alone sets the level, and the signing allow-set follows it', () => {
  it('LEN-11: given the owner, should set the level and derive PageSpace\'s signing allow-set from it in the same answer', async () => {
    const h = await harness('ask_me');
    expect(await setLocalEnvAccessLevel({ envId: h.envId, requesterId: 'owner-1', accessLevel: 'files_only', deps: h.serviceDeps })).toEqual({ ok: true, accessLevel: 'files_only', serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false } });
    expect(h.fake.local.get(h.envId)).toMatchObject({ accessLevel: 'files_only', serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false } });
    expect(await setLocalEnvAccessLevel({ envId: h.envId, requesterId: 'owner-1', accessLevel: 'full_access', deps: h.serviceDeps })).toEqual({ ok: true, accessLevel: 'full_access', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false } });
    expect(h.fake.local.get(h.envId)).toMatchObject({ accessLevel: 'full_access', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false } });
  });

  it('LEN-11: given anyone else — a drive admin included — should refuse not_owner and leave the row byte-identical', async () => {
    const h = await harness('ask_me');
    const before = JSON.stringify(h.fake.local.get(h.envId));
    expect(await setLocalEnvAccessLevel({ envId: h.envId, requesterId: 'admin-2', accessLevel: 'full_access', deps: h.serviceDeps })).toEqual({ ok: false, reason: 'not_owner', ownerId: 'owner-1' });
    expect(JSON.stringify(h.fake.local.get(h.envId))).toBe(before);
  });

  it('given a revoked env should refuse revoked, and an unknown env not_found', async () => {
    const h = await harness();
    expect(await setLocalEnvAccessLevel({ envId: 'env-nope', requesterId: 'owner-1', accessLevel: 'ask_me', deps: h.serviceDeps })).toEqual({ ok: false, reason: 'not_found' });
    await h.fake.store.revokeLocal({ envId: h.envId, now: NOW });
    expect(await setLocalEnvAccessLevel({ envId: h.envId, requesterId: 'owner-1', accessLevel: 'ask_me', deps: h.serviceDeps })).toEqual({ ok: false, reason: 'revoked' });
  });

  it('a computer created now carries a level from the start — there is no window in which it has none', async () => {
    const h = await harness();
    expect(h.fake.local.get(h.envId)?.accessLevel).toBe('ask_me');
  });

  it('LEN-8: given the SAME level the row already carries, keeps what the machine reported — the machine already acknowledged that level, so no new acknowledgement will come to restore it', async () => {
    const h = await harness('full_access');
    // The policy file on this computer lowers the level; the machine said so.
    await recordLocalEnvEffectiveAccessLevel({ envId: h.envId, acked: 'full_access', reported: 'ask_me', deps: h.serviceDeps });
    expect(await setLocalEnvAccessLevel({ envId: h.envId, requesterId: 'owner-1', accessLevel: 'full_access', deps: h.serviceDeps })).toMatchObject({ ok: true, accessLevel: 'full_access' });
    expect(h.fake.local.get(h.envId)).toMatchObject({ accessLevel: 'full_access', effectiveAccessLevel: 'ask_me' });
  });
});

describe('setLocalEnvAgentExceptions (LEN-13) — none by default, owner-only to change', () => {
  it('given the owner, should replace the whole list; an empty list removes every exception', async () => {
    const h = await harness('full_access');
    const exceptions = [{ agent: 'global' as const, level: 'ask_me' as const }, { agent: 'page' as const, pageId: 'page_1', level: 'no_access' as const }];
    expect(await setLocalEnvAgentExceptions({ envId: h.envId, requesterId: 'owner-1', agentExceptions: exceptions, deps: h.serviceDeps })).toEqual({ ok: true, agentExceptions: exceptions });
    expect(h.fake.local.get(h.envId)?.agentExceptions).toEqual(exceptions);
    expect(await setLocalEnvAgentExceptions({ envId: h.envId, requesterId: 'owner-1', agentExceptions: [], deps: h.serviceDeps })).toEqual({ ok: true, agentExceptions: [] });
    expect(h.fake.local.get(h.envId)?.agentExceptions).toEqual([]);
  });

  it('given anyone else, should refuse not_owner and leave the exceptions untouched', async () => {
    const h = await harness('full_access');
    await setLocalEnvAgentExceptions({ envId: h.envId, requesterId: 'owner-1', agentExceptions: [{ agent: 'global', level: 'ask_me' }], deps: h.serviceDeps });
    expect(await setLocalEnvAgentExceptions({ envId: h.envId, requesterId: 'admin-2', agentExceptions: [], deps: h.serviceDeps })).toEqual({ ok: false, reason: 'not_owner', ownerId: 'owner-1' });
    expect(h.fake.local.get(h.envId)?.agentExceptions).toEqual([{ agent: 'global', level: 'ask_me' }]);
  });

  it('given a revoked env should refuse revoked, and an unknown env not_found', async () => {
    const h = await harness();
    expect(await setLocalEnvAgentExceptions({ envId: 'env-nope', requesterId: 'owner-1', agentExceptions: [], deps: h.serviceDeps })).toEqual({ ok: false, reason: 'not_found' });
    await h.fake.store.revokeLocal({ envId: h.envId, now: NOW });
    expect(await setLocalEnvAgentExceptions({ envId: h.envId, requesterId: 'owner-1', agentExceptions: [], deps: h.serviceDeps })).toEqual({ ok: false, reason: 'revoked' });
  });
});

describe('recordLocalEnvEffectiveAccessLevel (LEN-8) — what the machine reported can only LOWER what the owner sees', () => {
  it('records the level the machine signed when it is the level or lower', async () => {
    const h = await harness('full_access');
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: h.envId, acked: 'full_access', reported: 'ask_me', deps: h.serviceDeps })).toBe(true);
    expect(h.fake.local.get(h.envId)?.effectiveAccessLevel).toBe('ask_me');
  });

  it('never records a HIGHER level than the computer carries', async () => {
    const h = await harness('files_only');
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: h.envId, acked: 'files_only', reported: 'full_access', deps: h.serviceDeps })).toBe(true);
    expect(h.fake.local.get(h.envId)?.effectiveAccessLevel).toBe('files_only');
  });

  it('records nothing for a computer with no level yet, nor for a revoked or unknown one', async () => {
    const h = await harness();
    h.fake.local.set(h.envId, { ...h.fake.local.get(h.envId)!, accessLevel: null });
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: h.envId, acked: 'ask_me', reported: 'ask_me', deps: h.serviceDeps })).toBe(false);
    expect(h.fake.local.get(h.envId)?.effectiveAccessLevel).toBeNull();
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: 'env-nope', acked: 'ask_me', reported: 'ask_me', deps: h.serviceDeps })).toBe(false);
    const other = await harness();
    await other.fake.store.revokeLocal({ envId: other.envId, now: NOW });
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: other.envId, acked: 'ask_me', reported: 'ask_me', deps: other.serviceDeps })).toBe(false);
  });

  it('LEN-31: a LATE ack — for the level the owner has since changed — records nothing, so the effective level shown is always one for the level stored', async () => {
    const h = await harness('full_access');
    // The machine acked Full access (its policy lowering it to Ask me)…
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: h.envId, acked: 'full_access', reported: 'ask_me', deps: h.serviceDeps })).toBe(true);
    // …the owner then lowers the level to Files only, which clears what was recorded…
    await setLocalEnvAccessLevel({ envId: h.envId, requesterId: 'owner-1', accessLevel: 'files_only', deps: h.serviceDeps });
    expect(h.fake.local.get(h.envId)?.effectiveAccessLevel).toBeNull();
    // …and an ack for the PREVIOUS level, arriving late, is not read as an answer for this one.
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: h.envId, acked: 'full_access', reported: 'full_access', deps: h.serviceDeps })).toBe(false);
    expect(h.fake.local.get(h.envId)).toMatchObject({ accessLevel: 'files_only', effectiveAccessLevel: null });
    // The ack for the level now stored is recorded.
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: h.envId, acked: 'files_only', reported: 'files_only', deps: h.serviceDeps })).toBe(true);
    expect(h.fake.local.get(h.envId)?.effectiveAccessLevel).toBe('files_only');
  });

  it('LEN-31: the store write is compare-and-set — a level change landing between the read and the write still records nothing', async () => {
    const h = await harness('full_access');
    const store = h.fake.store;
    const racing = {
      findLocalByEnvId: async (envId: string) => {
        const row = await store.findLocalByEnvId(envId);
        // The owner's change lands right after the service read the row.
        await store.setAccessLevel({ envId, ownerId: 'owner-1', accessLevel: 'ask_me', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false }, now: NOW });
        return row;
      },
      recordEffectiveAccessLevel: store.recordEffectiveAccessLevel,
    };
    expect(await recordLocalEnvEffectiveAccessLevel({ envId: h.envId, acked: 'full_access', reported: 'full_access', deps: { store: racing, now: () => NOW } })).toBe(false);
    expect(h.fake.local.get(h.envId)).toMatchObject({ accessLevel: 'ask_me', effectiveAccessLevel: null });
  });

  it('lowerAccessLevel orders the three levels', () => {
    expect(lowerAccessLevel('full_access', 'files_only')).toBe('files_only');
    expect(lowerAccessLevel('ask_me', 'full_access')).toBe('ask_me');
    expect(lowerAccessLevel('ask_me', 'ask_me')).toBe('ask_me');
    expect(lowerAccessLevel('full_access', 'ask_me')).toBe('ask_me');
  });
});
