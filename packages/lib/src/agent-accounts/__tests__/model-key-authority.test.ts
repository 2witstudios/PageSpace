/**
 * ADR 0009 — `setModelKey` / `removeModelKey` on the real account authority, around an in-memory account table,
 * a fake plane and an in-memory try-lock standing in for the main-DB advisory lock. Pinned here:
 * - a removal while a save is still storing its key does not report success, and never leaves the key active;
 * - two overlapping saves leave at most one active key;
 * - a removal also erases a key a crashed save stranded at credentialVersion 0;
 * - a save whose previous key could not be revoked says so (the new key stored, the old one still active),
 *   and the next removal retries it.
 */
import { MODEL_KEY_SCOPE } from '../inference/model-key';
import { describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { HashBytes, PresenterKeyId, UserId } from '../grant';
import type { AuthorityKey } from '../account-authority-key';
import type { AgentAccountRepository } from '../agent-account-repository';
import type { PlaneClient } from '../plane-client';
import { createAccountAuthority, type AccountAuthorityDeps } from '../account-authority-executor';
import { INFERENCE_ORIGIN, MODEL_KEY_ACCOUNT_NAME, MODEL_KEY_PROVIDER_SLUG } from '../inference/model-key';
import { credentialActor } from '../../permissions/access-actor';

const sha3: HashBytes = (bytes) => createHash('sha3-256').update(bytes).digest('hex');
const pair = generateKeyPairSync('ed25519');
const authorityKey: AuthorityKey = {
  keyId: 'k1',
  publicKey: new Uint8Array(pair.publicKey.export({ type: 'spki', format: 'der' })),
  sign: (message) => new Uint8Array(nodeSign(null, message, pair.privateKey)),
};
const HUMAN = 'user_mk' as UserId;
const actor = credentialActor(HUMAN, null);
const keyA = `sk-or-v1-${'a'.repeat(40)}`;
const keyB = `sk-or-v1-${'b'.repeat(40)}`;

type Gate = { readonly opened: Promise<void>; readonly open: () => void };
function gate(): Gate {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((done) => {
    open = done;
  });
  return { opened, open };
}

/** Let every pending microtask and immediate callback run. */
const settle = () => new Promise<void>((done) => setImmediate(done));

function harness() {
  const rows = new Map<string, AgentAccountRecord>();
  const held = new Set<string>();
  let clock = 1_000_000;
  let nextId = 0;
  /** Hold the next `put` until opened. */
  let putGate: Gate | null = null;
  /** `revoke` answers plane_unavailable while true. */
  let revokeDown = false;
  /** What OpenRouter answers the key check; null = the check cannot run. */
  let keyCheckStatus: number | null = null;
  /** The held lock's loss signal, and whether the next put loses it (its connection dies mid-store). */
  let heldLock: AbortController | null = null;
  let loseLockOnPut = false;
  let loseLockOnCheck = false;
  let loseLockOnList = false;
  /** `delete` answers plane_unavailable while true. */
  let deleteDown = false;
  /** How the next put fails, if it does: `definite` stored nothing, `uncertain` may have. */
  let putFailure: 'definite' | 'uncertain' | 'fenced' | null = null;
  const revoked: string[] = [];
  const deleted: string[] = [];
  const reports: unknown[] = [];
  /** The order of cleanup-ref writes and vault writes. */
  const events: string[] = [];
  /** model_key_cleanup_refs, by account id. */
  const cleanupRefs = new Set<string>();
  /** When each cleanup ref was last recorded, and when the put was sent (the harness clock). */
  const recordedAt = new Map<string, number>();
  let putSentAt: number | null = null;
  const putFences: string[] = [];
  /** How long the save stalls while it prepares its write (the bindings digest), once, on the harness clock. */
  let stallWhilePreparingMs = 0;
  let cleanupDown = false;
  let loseLockOnRecord = false;
  /** The key check never answers on its own (OpenRouter or the plane hangs): only the caller's signal ends it. */
  let hangKeyCheck = false;
  /** The lock's own connection cannot be had (pool exhausted, DB down): nobody holds the lock. */
  let lockUnavailable = false;
  const modelKeyCleanup = {
    record: async ({ accountId }: { accountId: string }) => {
      if (cleanupDown) throw new Error('db down');
      events.push(`record:${accountId}`);
      cleanupRefs.add(accountId);
      recordedAt.set(accountId, clock);
      if (loseLockOnRecord) heldLock?.abort(new Error('lock connection died'));
    },
    clear: async (accountId: string) => void cleanupRefs.delete(accountId),
  };

  const active = () => [...rows.values()].filter((row) => row.status === 'active' && row.credentialVersion > 0).map((row) => row.id);

  const accounts = {
    // Like the real listing, capped at the 100 newest rows: a model-key lookup must never go through it.
    listForUser: async (userId: string) =>
      [...rows.values()].filter((row) => row.ownerUserId === userId).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, 100),
    listForUserWithProvider: async ({ userId, providerSlug }: { userId: string; providerSlug: string }) => {
      if (loseLockOnList) heldLock?.abort(new Error('lock connection died'));
      return [...rows.values()].filter((row) => row.ownerUserId === userId && row.providerSlug === providerSlug);
    },
    insert: async ({ draft, tenantId, approvalPolicy }) => {
      nextId += 1;
      clock += 1;
      const row = {
        id: `acct_${nextId}`,
        kind: draft.kind,
        ownerKind: 'user',
        ownerUserId: HUMAN,
        ownerAgentPageId: null,
        ownerDriveId: null,
        tenantId,
        name: draft.name,
        providerSlug: draft.providerSlug ?? null,
        allowedOrigins: [...draft.allowedOrigins],
        auxiliaryOrigins: [],
        resourceRestrictions: {},
        approvalPolicy,
        credentialVersion: 0,
        policyVersion: 1,
        acknowledgment: draft.acknowledgment,
        sessionFormat: null,
        sessionHttpEnabled: false,
        status: 'active',
        upstreamRevocation: null,
        lastUsedAt: null,
        createdAt: new Date(clock),
        updatedAt: new Date(clock),
        revokedAt: null,
      } as unknown as AgentAccountRecord;
      rows.set(row.id, row);
      return row;
    },
    setCredentialVersion: async ({ id, version }) => {
      const row = rows.get(id);
      if (row === undefined || row.credentialVersion !== 0) return false;
      rows.set(id, { ...row, credentialVersion: version });
      return true;
    },
    insertDelegation: async () => 'del_1' as never,
    find: async (id: string) => rows.get(id) ?? null,
    remove: async (id: string) => void rows.delete(id),
    markRevoked: async ({ id, at }) => {
      const row = rows.get(id);
      if (row === undefined) return null;
      const next = { ...row, status: 'revoked', revokedAt: new Date(at) } as AgentAccountRecord;
      rows.set(id, next);
      return next;
    },
    // No delegation unless a test runs the key check: then it is refused before the plane, `verified` is false and
    // the flow goes on. With the check on, the person's standing model-key delegation stands for them.
    activeDelegation: async ({ accountId }: { accountId: string }) =>
      keyCheckStatus === null
        ? null
        : ({ kind: 'delegation', delegationId: 'del_1', accountId, agentPageId: null, delegatedBy: HUMAN, scope: MODEL_KEY_SCOPE, expired: false, revoked: false } as never),
  } satisfies Partial<AgentAccountRepository>;

  const plane = {
    put: async ({ ref, fence }: { ref: { accountId: string }; fence?: string }) => {
      events.push(`put:${ref.accountId}`);
      putFences.push(fence ?? 'none');
      putSentAt = clock;
      const waiting = putGate;
      putGate = null;
      if (waiting !== null) await waiting.opened;
      if (loseLockOnPut) heldLock?.abort(new Error('lock connection died'));
      if (putFailure !== null) return { ok: false, reason: putFailure === 'definite' ? 'kind_mismatch' : putFailure === 'fenced' ? 'fenced' : 'plane_unavailable' } as never;
      return { ok: true, version: 1 } as never;
    },
    revoke: async ({ ref }) => {
      if (revokeDown) return { ok: false, reason: 'plane_unavailable' };
      revoked.push(ref.accountId);
      return { ok: true } as never;
    },
    delete: async ({ ref }) => {
      if (deleteDown) return { ok: false, reason: 'plane_unavailable' } as never;
      deleted.push(ref.accountId);
      return { ok: true } as never;
    },
    usage: async () => ({ ok: false, reason: 'plane_unavailable' }),
    // The key check: unreachable unless a test sets OpenRouter's answer. It may lose the lock, as a long call can.
    inferStream: async (_body: unknown, options?: { readonly signal?: AbortSignal }) => {
      if (loseLockOnCheck) heldLock?.abort(new Error('lock connection died'));
      if (hangKeyCheck) {
        const signal = options?.signal;
        if (signal === undefined) return new Promise<never>(() => undefined);
        return new Promise((done) => {
          if (signal.aborted) done({ ok: false, reason: 'outcome_unknown' });
          signal.addEventListener('abort', () => done({ ok: false, reason: 'outcome_unknown' }), { once: true });
        });
      }
      return keyCheckStatus === null ? { ok: false, reason: 'plane_unavailable' } : { ok: true, response: new Response(null, { status: keyCheckStatus }) };
    },
  } satisfies Partial<PlaneClient>;

  const lockAccount: AccountAuthorityDeps['lockAccount'] = async (key, fn) => {
    if (lockUnavailable) return { acquired: false, reason: 'unavailable' };
    if (held.has(key)) return { acquired: false, reason: 'busy' };
    held.add(key);
    heldLock = new AbortController();
    try {
      return { acquired: true, result: await fn(heldLock.signal) };
    } finally {
      held.delete(key);
    }
  };

  const authority = createAccountAuthority({
    accounts: accounts as unknown as AgentAccountRepository,
    facts: {} as never,
    plane: plane as unknown as PlaneClient,
    authorityKey,
    presenterKeyId: 'pk_1' as PresenterKeyId,
    registry: {} as never,
    consentKey: null,
    lockAccount,
    modelKeyCleanup,
    modelKeyCheckTimeoutMs: 20,
    reportModelKeyFailure: (report) => void reports.push(report),
    // Preparing the write (the bindings digest) is where a slow process can stall between its insert and its put.
    hash: (bytes) => {
      clock += stallWhilePreparingMs;
      stallWhilePreparingMs = 0;
      return sha3(bytes);
    },
    now: () => clock,
  });

  return {
    authority,
    rows,
    active,
    revoked,
    deleted,
    events,
    cleanupRefs,
    setCleanupDown: (down: boolean) => {
      cleanupDown = down;
    },
    loseLockOnRecord: () => {
      loseLockOnRecord = true;
    },
    stallWhilePreparing: (ms: number) => {
      stallWhilePreparingMs = ms;
    },
    recordedAt,
    putSentAt: () => putSentAt,
    holdNextPut: () => {
      putGate = gate();
      return putGate;
    },
    setRevokeDown: (down: boolean) => {
      revokeDown = down;
    },
    setKeyCheckStatus: (status: number | null) => {
      keyCheckStatus = status;
    },
    loseLockOnNextPut: () => {
      loseLockOnPut = true;
    },
    loseLockOnKeyCheck: () => {
      loseLockOnCheck = true;
    },
    loseLockOnNextList: () => {
      loseLockOnList = true;
    },
    setDeleteDown: (down: boolean) => {
      deleteDown = down;
    },
    /** `count` newer accounts of another kind (an agent's website logins, say), so the model key is not among the newest. */
    addOtherAccounts: (count: number) => {
      for (let i = 0; i < count; i += 1) {
        clock += 1;
        rows.set(`other_${i}`, { id: `other_${i}`, kind: 'api_key', ownerKind: 'user', ownerUserId: HUMAN, providerSlug: null, credentialVersion: 1, status: 'active', createdAt: new Date(clock) } as unknown as AgentAccountRecord);
      }
    },
    hangKeyCheck: () => {
      hangKeyCheck = true;
    },
    setLockUnavailable: (down: boolean) => {
      lockUnavailable = down;
    },
    held,
    reports,
    putFences,
    failPuts: (how: 'definite' | 'uncertain' | 'fenced' | null) => {
      putFailure = how;
    },
  };
}

describe('setModelKey / removeModelKey', () => {
  it('given a removal while a save is still storing its key, should not report success, and a removal after it leaves no key active', async () => {
    const h = harness();
    const held = h.holdNextPut();
    const saving = h.authority.setModelKey({ actor, apiKey: keyA });
    await settle();
    const duringSave = await h.authority.removeModelKey({ actor });
    held.open();
    const saved = await saving;
    const activeAfterSave = h.active().length;
    const afterSave = await h.authority.removeModelKey({ actor });
    expect({ duringSave, saved: saved.ok, activeAfterSave, afterSave, activeAtEnd: h.active() }).toEqual({
      duringSave: { ok: false, reason: 'conflict' },
      saved: true,
      activeAfterSave: 1,
      afterSave: { ok: true, account: null },
      activeAtEnd: [],
    });
  });

  it('given two overlapping saves, should store one and refuse the other, leaving exactly one key active', async () => {
    const h = harness();
    const held = h.holdNextPut();
    const first = h.authority.setModelKey({ actor, apiKey: keyA });
    await settle();
    const second = await h.authority.setModelKey({ actor, apiKey: keyB });
    held.open();
    expect({ first: (await first).ok, second, active: h.active().length }).toEqual({ first: true, second: { ok: false, reason: 'conflict' }, active: 1 });
  });

  it('given a second save after the first, should retire the first key and leave only the new one active', async () => {
    const h = harness();
    const first = await h.authority.setModelKey({ actor, apiKey: keyA });
    const second = await h.authority.setModelKey({ actor, apiKey: keyB });
    expect({ revoked: h.revoked, active: h.active(), saved: [first.ok, second.ok] }).toEqual({ revoked: ['acct_1'], active: ['acct_2'], saved: [true, true] });
  });

  it('given a key a crashed save stranded at credentialVersion 0, should erase it on removal and keep its cleanup ref (the crashed save\'s put may still land)', async () => {
    const h = harness();
    h.cleanupRefs.add('acct_stranded');
    h.rows.set('acct_stranded', {
      id: 'acct_stranded',
      kind: 'api_key',
      ownerKind: 'user',
      ownerUserId: HUMAN,
      tenantId: `user:${HUMAN}`,
      name: MODEL_KEY_ACCOUNT_NAME,
      providerSlug: MODEL_KEY_PROVIDER_SLUG,
      allowedOrigins: [INFERENCE_ORIGIN],
      credentialVersion: 0,
      status: 'active',
      createdAt: new Date(1),
    } as unknown as AgentAccountRecord);
    const removed = await h.authority.removeModelKey({ actor });
    expect({ removed, deleted: h.deleted, status: h.rows.get('acct_stranded')?.status, refs: [...h.cleanupRefs] }).toEqual({ removed: { ok: true, account: null }, deleted: ['acct_stranded'], status: 'revoked', refs: ['acct_stranded'] });
  });

  it('given the lock lost while the key was being stored (a removal may have run since), should never activate the key', async () => {
    const h = harness();
    h.loseLockOnNextPut();
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    // The material that reached the plane is taken out again: the orphan sweep only reaps refs whose row is gone.
    expect({ saved, active: h.active(), deleted: h.deleted }).toEqual({ saved: { ok: false, reason: 'conflict' }, active: [], deleted: ['acct_1'] });
  });

  it('given a save whose lock is lost before it writes anything, should store nothing at all', async () => {
    const h = harness();
    h.loseLockOnNextList();
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ saved, rows: h.rows.size, deleted: h.deleted }).toEqual({ saved: { ok: false, reason: 'conflict' }, rows: 0, deleted: [] });
  });

  it('given a removal whose lock is lost while it reads the keys, should not claim success (a save may have stored one since)', async () => {
    const h = harness();
    h.loseLockOnNextList();
    expect(await h.authority.removeModelKey({ actor })).toEqual({ ok: false, reason: 'conflict' });
  });

  it('given the lock lost during the key check, should not leave the new key active', async () => {
    const h = harness();
    h.setKeyCheckStatus(200);
    h.loseLockOnKeyCheck();
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ saved, active: h.active() }).toEqual({ saved: { ok: false, reason: 'conflict' }, active: [] });
  });

  it('given a key OpenRouter rejects that the plane cannot delete right now, should never make it the person\'s key, leave no row behind, and keep a cleanup ref for the sweep', async () => {
    const h = harness();
    const first = await h.authority.setModelKey({ actor, apiKey: keyA });
    h.setKeyCheckStatus(401);
    h.setDeleteDown(true);
    const rejected = await h.authority.setModelKey({ actor, apiKey: keyB });
    expect({ rejected, active: h.active(), rejectedRowKept: h.rows.has('acct_2'), refs: [...h.cleanupRefs] }).toEqual({
      rejected: { ok: false, reason: 'key_rejected' },
      active: [(first as Extract<typeof first, { ok: true }>).account?.id],
      rejectedRowKept: false,
      refs: ['acct_2'],
    });
  });

  it('given an uncertain write whose delete succeeds, should keep the cleanup ref anyway: the timed-out put may still land after that delete', async () => {
    // The sweep deletes again from the ref past the grace period, when no put can still be running.
    const h = harness();
    h.failPuts('uncertain');
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ saved, rows: h.rows.size, deleted: h.deleted, refs: [...h.cleanupRefs] }).toEqual({ saved: { ok: false, reason: 'plane_unavailable' }, rows: 0, deleted: ['acct_1'], refs: ['acct_1'] });
  });

  it('given a committed key abandoned and deleted (OpenRouter rejected it), should clear its cleanup ref: no write can still land', async () => {
    const h = harness();
    h.setKeyCheckStatus(401);
    const rejected = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ rejected, deleted: h.deleted, refs: h.cleanupRefs.size }).toEqual({ rejected: { ok: false, reason: 'key_rejected' }, deleted: ['acct_1'], refs: 0 });
  });

  it('given a save, should record its cleanup ref before the vault write and clear it once the write committed', async () => {
    const h = harness();
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ saved: saved.ok, events: h.events, refs: h.cleanupRefs.size }).toEqual({ saved: true, events: ['record:acct_1', 'put:acct_1'], refs: 0 });
  });

  it('given the lock lost after the cleanup ref is recorded but before the write is sent, should never send the write (the sweep may be acting on that ref)', async () => {
    const h = harness();
    h.loseLockOnRecord();
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ saved, events: h.events, rows: h.rows.size, refs: h.cleanupRefs.size }).toEqual({ saved: { ok: false, reason: 'conflict' }, events: ['record:acct_1'], rows: 0, refs: 0 });
  });

  it('given a save that stalls past the sweep\'s grace period before sending its write, should date its cleanup ref from when the write was sent, not from before the stall', async () => {
    // A crash with that write in flight leaves a ref the sweep treats as young until the write can no longer land.
    const h = harness();
    h.stallWhilePreparing(20 * 60_000);
    const putGate = h.holdNextPut();
    const saving = h.authority.setModelKey({ actor, apiKey: keyA });
    await settle();
    const inFlight = { refs: [...h.cleanupRefs], recordedAt: h.recordedAt.get('acct_1'), putSentAt: h.putSentAt() };
    putGate.open();
    await saving;
    expect({ refs: inFlight.refs, datedFromSend: inFlight.recordedAt === inFlight.putSentAt, stalled: (inFlight.putSentAt ?? 0) >= 20 * 60_000 }).toEqual({ refs: ['acct_1'], datedFromSend: true, stalled: true });
  });

  it('given a save, should send its write fenced by its cleanup ref', async () => {
    const h = harness();
    await h.authority.setModelKey({ actor, apiKey: keyA });
    expect(h.putFences).toEqual(['model_key_cleanup_ref']);
  });

  it('given a write the plane refused as fenced (the sweep took the ref over), should store nothing, keep no row, and leave the ref to the sweep', async () => {
    const h = harness();
    h.failPuts('fenced');
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ saved, rows: h.rows.size, deleted: h.deleted, refs: [...h.cleanupRefs] }).toEqual({ saved: { ok: false, reason: 'conflict' }, rows: 0, deleted: [], refs: ['acct_1'] });
  });

  it('given a cleanup ref that cannot be recorded, should write nothing to the vault and keep no row', async () => {
    const h = harness();
    h.setCleanupDown(true);
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ saved, events: h.events, rows: h.rows.size }).toEqual({ saved: { ok: false, reason: 'plane_unavailable' }, events: [], rows: 0 });
  });

  it('given an uncertain write the plane cannot delete right now, should remove the row and keep the cleanup ref, recorded before the write, for the sweep', async () => {
    // The vault may hold the material with no plane metadata, which the orphan sweep cannot see: the ref, which has no
    // foreign key, still finds it after the row (or the person) is gone.
    const h = harness();
    h.failPuts('uncertain');
    h.setDeleteDown(true);
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect({ saved, rows: h.rows.size, refs: [...h.cleanupRefs], events: h.events }).toEqual({
      saved: { ok: false, reason: 'plane_unavailable' },
      rows: 0,
      refs: ['acct_1'],
      // Recorded before the write; abandoning re-records it (idempotent), which also covers a write that committed.
      events: ['record:acct_1', 'put:acct_1', 'record:acct_1'],
    });
  });

  it('given a model key older than 100 of the person\'s other accounts, should still find it to use and to remove', async () => {
    const h = harness();
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    h.addOtherAccounts(100);
    const shown = await h.authority.getModelKey({ actor });
    const removed = await h.authority.removeModelKey({ actor });
    expect({ saved: saved.ok, shown: shown?.id, removed, revoked: h.revoked, status: h.rows.get('acct_1')?.status }).toEqual({
      saved: true, shown: 'acct_1', removed: { ok: true, account: null }, revoked: ['acct_1'], status: 'revoked',
    });
  });

  it('given a previous key the plane cannot revoke, should report the new key stored and the previous one still active, and retire it on the next removal', async () => {
    const h = harness();
    const first = await h.authority.setModelKey({ actor, apiKey: keyA });
    h.setRevokeDown(true);
    const second = await h.authority.setModelKey({ actor, apiKey: keyB });
    const activeAfter = h.active();
    h.setRevokeDown(false);
    const removed = await h.authority.removeModelKey({ actor });
    expect({
      first: first.ok,
      second,
      activeAfter,
      removed,
      activeAtEnd: h.active(),
    }).toEqual({
      first: true,
      second: { ok: false, reason: 'previous_key_active', account: expect.objectContaining({ id: 'acct_2' }), verified: false },
      activeAfter: ['acct_1', 'acct_2'],
      removed: { ok: true, account: null },
      activeAtEnd: [],
    });
  });

  it('given a key check that never answers, should still finish the save (stored, unverified) within the check timeout and free the lock, so the next save is not refused as a conflict', async () => {
    const h = harness();
    h.setKeyCheckStatus(200);
    h.hangKeyCheck();
    const first = await Promise.race([h.authority.setModelKey({ actor, apiKey: keyA }), new Promise<'hung'>((done) => setTimeout(() => done('hung'), 2_000))]);
    const second = await Promise.race([h.authority.setModelKey({ actor, apiKey: keyB }), new Promise<'hung'>((done) => setTimeout(() => done('hung'), 2_000))]);
    expect({
      first: first === 'hung' ? 'hung' : { ok: first.ok, verified: first.ok ? first.verified : null },
      second: second === 'hung' ? 'hung' : { ok: second.ok, verified: second.ok ? second.verified : null },
      lockHeld: h.held.size,
      active: h.active(),
    }).toEqual({ first: { ok: true, verified: false }, second: { ok: true, verified: false }, lockHeld: 0, active: ['acct_2'] });
  });

  it('given the lock\'s own connection failing (nobody holds the lock), should say the save could not run right now, never that another change is in progress', async () => {
    const h = harness();
    h.setLockUnavailable(true);
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    const removed = await h.authority.removeModelKey({ actor });
    expect({ saved, removed }).toEqual({ saved: { ok: false, reason: 'plane_unavailable' }, removed: { ok: false, reason: 'plane_unavailable' } });
  });

  it('given a save the plane could not store and a removal it could not carry out, should report each step and the plane\'s reason code (for logs), never the key', async () => {
    const h = harness();
    h.failPuts('uncertain');
    await h.authority.setModelKey({ actor, apiKey: keyA });
    h.failPuts(null);
    await h.authority.setModelKey({ actor, apiKey: keyA });
    h.setRevokeDown(true);
    await h.authority.removeModelKey({ actor });
    expect({ reports: h.reports, leaked: JSON.stringify(h.reports).includes(keyA) }).toEqual({
      reports: [
        { operation: 'set', userId: HUMAN, reason: 'plane_unavailable', cause: 'put:plane_unavailable' },
        { operation: 'remove', userId: HUMAN, reason: 'plane_unavailable', cause: 'retire_failed' },
      ],
      leaked: false,
    });
  });

  it('given a value that is not an OpenRouter key, should refuse it before touching the plane', async () => {
    const h = harness();
    expect([await h.authority.setModelKey({ actor, apiKey: 'not-a-key' }), h.active()]).toEqual([{ ok: false, reason: 'key_invalid' }, []]);
  });

  it('given the plane refusing to store the key, should report why and leave nothing active (a definite refusal stores nothing; an uncertain one keeps no usable row)', async () => {
    const definite = harness();
    definite.failPuts('definite');
    const refused = await definite.authority.setModelKey({ actor, apiKey: keyA });
    const uncertain = harness();
    uncertain.failPuts('uncertain');
    const unsure = await uncertain.authority.setModelKey({ actor, apiKey: keyA });
    expect([refused, definite.rows.size, definite.cleanupRefs.size, unsure, uncertain.active()]).toEqual([{ ok: false, reason: 'store_refused' }, 0, 0, { ok: false, reason: 'plane_unavailable' }, []]);
  });

  it('given OpenRouter accepting the key at the check, should report it verified', async () => {
    const h = harness();
    h.setKeyCheckStatus(200);
    const saved = await h.authority.setModelKey({ actor, apiKey: keyA });
    expect(saved).toMatchObject({ ok: true, verified: true });
  });

  it('given a removal the plane cannot carry out, should report the plane unavailable and keep the key listed', async () => {
    const h = harness();
    await h.authority.setModelKey({ actor, apiKey: keyA });
    h.setRevokeDown(true);
    const removed = await h.authority.removeModelKey({ actor });
    expect([removed, h.active().length]).toEqual([{ ok: false, reason: 'plane_unavailable' }, 1]);
  });

  it('given a model call with no key, or one the plane cannot carry, should say which without sending anything else', async () => {
    const h = harness();
    const caller = { userId: HUMAN, sessionId: 'sess_1' as never, conversationId: 'conv_1' as never, runId: 'run_1' as never };
    const body = JSON.stringify({ model: 'openai/gpt-5.5', messages: [] });
    const none = await h.authority.requestInference({ caller, body });
    await h.authority.setModelKey({ actor, apiKey: keyA });
    const down = await h.authority.requestInference({ caller, body });
    expect([none, down]).toEqual([{ ok: false, reason: 'no_model_key' }, { ok: false, reason: 'plane_unavailable' }]);
  });
});

