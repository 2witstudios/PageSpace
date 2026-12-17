/**
 * The local-environment identity flow, end to end against the fake store:
 * create (env + sibling + one-time code, atomically) → enroll (code + public
 * key → pinned key, code consumed) → challenge (nonce) → redeem (signature →
 * token). Every cryptographic and clock primitive is injected; the pure gates
 * (`enrollment.ts`, `challenge.ts`) have their own adversarial matrices, so
 * what this suite pins is the ORDERING and the STATE each step leaves behind.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes, sign as nodeSign, verify as nodeVerify, createPublicKey } from 'node:crypto';
import {
  createDriveEnv,
  enrollLocalDriveEnv,
  issueLocalEnvChallenge,
  redeemLocalEnvChallenge,
  deriveLocalEnvStatus,
  LOCAL_ENV_HEARTBEAT_WINDOW_MS,
  type LocalEnvIdentityDeps,
} from '../drive-envs';
import { encodeChallenge } from '../../../env-bridge/challenge';
import { ENV_BRIDGE_SCOPE, ENV_BRIDGE_TOKEN_TTL_MS } from '../../../auth/token-lifecycle-policy';
import { makeDriveEnvStore, DRIVE_ID, PAYER_ID, NOW } from './fakes';

const machine = generateKeyPairSync('ed25519');
const rogue = generateKeyPairSync('ed25519');
const server = generateKeyPairSync('ed25519');
const machineSpki = machine.publicKey.export({ type: 'spki', format: 'der' });
const machinePublicKey = machineSpki.toString('base64');

const identity: LocalEnvIdentityDeps = {
  random: (length) => new Uint8Array(randomBytes(length)),
  hash: (bytes) => createHash('sha3-256').update(bytes).digest('hex'),
  fingerprint: (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  isEd25519PublicKey: (spki) => {
    try {
      return createPublicKey({ key: Buffer.from(spki), type: 'spki', format: 'der' }).asymmetricKeyType === 'ed25519';
    } catch {
      return false;
    }
  },
  verify: (message, signature, publicKey) =>
    nodeVerify(null, message, createPublicKey({ key: Buffer.from(publicKey), type: 'spki', format: 'der' }), signature),
  newEnrollmentId: () => 'enr-1',
  signingKey: { keyId: 'srv-k1', publicKey: new Uint8Array(server.publicKey.export({ type: 'spki', format: 'der' })) },
};

const resolvePayer = async () => ({ payerId: PAYER_ID, tier: 'pro' as const });


function harness(now: Date = NOW) {
  const fake = makeDriveEnvStore([], () => now);
  const minted: Array<{ type: string; scopes: string[]; ttlMs: number; claims: Record<string, string> }> = [];
  const revoked: Array<{ token: string; reason: string }> = [];
  /** Every IO step in order, so a test can pin mint → re-read → revoke. */
  const order: string[] = [];
  /** `ownerId:driveId` pairs whose owner no longer owns or administers the drive. */
  const formerAdmins = new Set<string>();
  const deps = {
    store: fake.store,
    resolvePayer,
    getDriveOrgPolicies: async () => null,
    admitCreator: async () => ({ allowed: true as const }),
    now: () => now,
    identity,
    mintToken: async (policy: { type: string; scopes: string[]; ttlMs: number; claims: Record<string, string> }) => {
      minted.push(policy);
      order.push('mint');
      return `tok_${minted.length}`;
    },
    revokeToken: async (token: string, machine: { reason: string }) => {
      revoked.push({ token, reason: machine.reason });
      order.push('revoke');
    },
    ownerAdministersDrive: async (machine: { ownerId: string; driveId: string }) => !formerAdmins.has(`${machine.ownerId}:${machine.driveId}`),
  };
  return { fake, deps, minted, revoked, order, formerAdmins };
}

async function createLocal(h: ReturnType<typeof harness>) {
  const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'mac', createdBy: 'user-1', local: { label: 'jono-macstudio', ownerId: 'user-1' }, deps: h.deps });
  if (!result.ok || !result.enrollment) throw new Error(`create failed: ${JSON.stringify(result)}`);
  return { env: result.env, enrollment: result.enrollment };
}

async function enroll(h: ReturnType<typeof harness>, code: string, publicKey = machinePublicKey) {
  return enrollLocalDriveEnv({ enrollmentId: 'enr-1', code, machinePublicKey: publicKey, deps: h.deps });
}

function signChallenge(privateKey: typeof machine.privateKey, nonce: string, exp: number) {
  return Buffer.from(nodeSign(null, encodeChallenge({ nonce, enrollmentId: 'enr-1', exp }), privateKey)).toString('base64');
}

describe('createDriveEnv with local facts — env + sibling + one-time code in ONE step', () => {
  it('given a local request, should mint a substrate:local env, its sibling (label, owner, code hash, expiry) and return the code ONCE', async () => {
    const h = harness();
    const { env, enrollment } = await createLocal(h);
    expect(env.substrate).toBe('local');
    expect(env.sandboxId).toBeNull();
    const sibling = h.fake.local.get(env.id);
    expect(sibling).toMatchObject({ label: 'jono-macstudio', ownerId: 'user-1', enrollmentId: 'enr-1', enrolledAt: null, machinePublicKey: null });
    expect(enrollment.enrollmentId).toBe('enr-1');
    expect(enrollment.code).toHaveLength(20);
    expect(enrollment.expiresAt.getTime()).toBeGreaterThan(NOW.getTime());
    // The code is never stored — only its hash.
    expect(sibling?.enrollmentCodeHash).toBe(identity.hash(new TextEncoder().encode(enrollment.code)));
    expect(JSON.stringify(sibling)).not.toContain(enrollment.code);
  });

  it('given a Sprite request (no local facts), should behave exactly as before and return no enrollment', async () => {
    const h = harness();
    const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'dev', createdBy: 'user-1', deps: h.deps });
    expect(result.ok && result.env.substrate).toBe('sprite');
    expect(result.ok && result.enrollment).toBeUndefined();
    expect(h.fake.local.size).toBe(0);
  });

  it('should meter a local env against the same per-payer ceiling as a Sprite env (an env is an env)', async () => {
    const h = harness();
    h.fake.ownedEnvs.set(PAYER_ID, 1_000);
    const result = await createDriveEnv({ driveId: DRIVE_ID, name: 'mac', createdBy: 'user-1', local: { label: 'm', ownerId: 'user-1' }, deps: h.deps });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBe('quota_exceeded');
    expect(h.fake.local.size).toBe(0);
  });
});

describe('enrollLocalDriveEnv — the machine presents the code and its public key', () => {
  it('given a valid code and key, should answer the machine\'s OWNER id too — the enroller writes it into the scaffolded policy so the machine refuses everyone else even if the server is wrong (D-6, defence in depth)', async () => {
    const h = harness();
    const created = await createLocal(h);
    const result = await enrollLocalDriveEnv({ enrollmentId: created.enrollment.enrollmentId, code: created.enrollment.code, machinePublicKey, deps: h.deps });
    expect(result).toMatchObject({ ok: true, ownerId: 'user-1' });
  });

  it('GA wave 2 · leaf 3: should answer the env\'s signing allow-set too — every operation at its default Ask me level — so the enroller can scaffold the FILE ops it allows into the machine policy', async () => {
    const h = harness();
    const created = await createLocal(h);
    const result = await enrollLocalDriveEnv({ enrollmentId: created.enrollment.enrollmentId, code: created.enrollment.code, machinePublicKey, deps: h.deps });
    // The signing allow-set rides the answer too (LEN-7): at the default Ask me level that is every
    // operation — asking is the machine's decision — and the enroller scaffolds the FILE ops from it.
    expect(result).toMatchObject({ ok: true, serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false } });
  });

  it('given the right code before expiry and a valid Ed25519 SPKI key, should pin key + fingerprint + server keyId, consume the code, and hand back the server public key to pin', async () => {
    const h = harness();
    const { env, enrollment } = await createLocal(h);
    const result = await enroll(h, enrollment.code);
    expect(result).toEqual({
      ok: true,
      envId: env.id,
      enrollmentId: 'enr-1',
      serverKeyId: 'srv-k1',
      serverPublicKey: Buffer.from(identity.signingKey.publicKey).toString('base64'),
      ownerId: 'user-1',
      // LEN-7: the computer's access level rides the answer, and the signing allow-set derived from it
      // (every operation at Ask me); no owner approval data does (ADR 0010).
      accessLevel: 'ask_me',
      serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false },
    });
    const sibling = h.fake.local.get(env.id)!;
    expect(sibling.machinePublicKey).toBe(machinePublicKey);
    expect(sibling.machineKeyFingerprint).toBe(identity.fingerprint(new Uint8Array(machineSpki)));
    expect(sibling.serverKeyId).toBe('srv-k1');
    expect(sibling.enrolledAt).toEqual(NOW);
    expect(sibling.enrollmentCodeUsedAt).toEqual(NOW);
    expect(sibling.enrollmentCodeHash).toBeNull();
  });

  it('given a second presentation of the same code, should refuse with used and change nothing', async () => {
    const h = harness();
    const { env, enrollment } = await createLocal(h);
    await enroll(h, enrollment.code);
    const before = h.fake.local.get(env.id);
    expect(await enroll(h, enrollment.code, rogue.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'))).toEqual({ ok: false, reason: 'used' });
    expect(h.fake.local.get(env.id)).toEqual(before);
  });

  it('given a wrong code, should refuse with mismatch and pin nothing', async () => {
    const h = harness();
    const { env } = await createLocal(h);
    expect(await enroll(h, 'AAAAAAAAAAAAAAAAAAAA')).toEqual({ ok: false, reason: 'mismatch' });
    expect(h.fake.local.get(env.id)?.machinePublicKey).toBeNull();
  });

  it('given the code after its expiry, should refuse with expired', async () => {
    const h = harness();
    const { enrollment } = await createLocal(h);
    h.deps.now = () => new Date(enrollment.expiresAt.getTime() + 1);
    expect(await enroll(h, enrollment.code)).toEqual({ ok: false, reason: 'expired' });
  });

  it('given a public key that is not a well-formed Ed25519 SPKI, should refuse with bad_public_key BEFORE consuming the code', async () => {
    const h = harness();
    const { env, enrollment } = await createLocal(h);
    expect(await enroll(h, enrollment.code, 'not-base64!!')).toEqual({ ok: false, reason: 'bad_public_key' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    expect(await enroll(h, enrollment.code, rsa)).toEqual({ ok: false, reason: 'bad_public_key' });
    expect(h.fake.local.get(env.id)?.enrollmentCodeUsedAt).toBeNull();
    // The code still works afterwards.
    expect((await enroll(h, enrollment.code)).ok).toBe(true);
  });

  it('given an unknown enrollmentId, should refuse with not_found', async () => {
    const h = harness();
    expect(await enrollLocalDriveEnv({ enrollmentId: 'enr-nope', code: 'x', machinePublicKey, deps: h.deps })).toEqual({ ok: false, reason: 'not_found' });
  });

  it('given the store\'s compare-and-set loses (a concurrent enrollment landed between the read and the write), should report race — never claim success', async () => {
    const h = harness();
    const { enrollment } = await createLocal(h);
    const store = { ...h.deps.store, pinMachineKey: async () => false };
    expect(await enrollLocalDriveEnv({ enrollmentId: 'enr-1', code: enrollment.code, machinePublicKey, deps: { ...h.deps, store } })).toEqual({ ok: false, reason: 'race' });
  });

  it('given a revoked enrollment, should refuse with revoked even with the right code', async () => {
    const h = harness();
    const { env, enrollment } = await createLocal(h);
    h.fake.local.set(env.id, { ...h.fake.local.get(env.id)!, revokedAt: NOW });
    expect(await enroll(h, enrollment.code)).toEqual({ ok: false, reason: 'revoked' });
  });
});

describe('issueLocalEnvChallenge / redeemLocalEnvChallenge — proof of possession mints the socket token', () => {
  async function enrolled(h: ReturnType<typeof harness>) {
    const { env, enrollment } = await createLocal(h);
    const result = await enroll(h, enrollment.code);
    if (!result.ok) throw new Error(result.reason);
    return env;
  }

  it('given an enrolled machine, should issue a nonce bound to the enrollment with a short expiry', async () => {
    const h = harness();
    const env = await enrolled(h);
    const first = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(h.fake.local.get(env.id)?.challengeNonce).toBe(first.nonce);
    expect(first.expiresAt.getTime() - NOW.getTime()).toBeLessThanOrEqual(60_000);
  });

  // C5 (Codex): a leaked enrollmentId must not let a stranger overwrite the
  // nonce the daemon is about to sign. One live handshake at a time.
  it('given a live (unconsumed, unexpired) challenge, a second issue should NOT replace it — challenge_pending with the time left, nonce unchanged (C5)', async () => {
    const h = harness();
    const env = await enrolled(h);
    const first = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!first.ok) throw new Error(first.reason);
    const second = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    expect(second).toEqual({ ok: false, reason: 'challenge_pending', retryAfterMs: first.expiresAt.getTime() - NOW.getTime() });
    expect(h.fake.local.get(env.id)?.challengeNonce).toBe(first.nonce);
    // The daemon's proof over the FIRST nonce still mints — nothing was invalidated.
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: first.nonce, signature: signChallenge(machine.privateKey, first.nonce, first.expiresAt.getTime()) },
      deps: h.deps,
    });
    expect(result.ok).toBe(true);
  });

  it('given the outstanding challenge has EXPIRED, a new issue should replace it (C5 keeps the daemon able to recover)', async () => {
    const h = harness();
    const env = await enrolled(h);
    const first = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!first.ok) throw new Error(first.reason);
    const later = new Date(first.expiresAt.getTime());
    const second = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: { ...h.deps, now: () => later } });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.nonce).not.toBe(first.nonce);
    expect(h.fake.local.get(env.id)?.challengeNonce).toBe(second.nonce);
  });

  it('given the outstanding challenge was CONSUMED, a new issue should replace it', async () => {
    const h = harness();
    const env = await enrolled(h);
    const first = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!first.ok) throw new Error(first.reason);
    await redeemLocalEnvChallenge({ enrollmentId: 'enr-1', response: { enrollmentId: 'enr-1', nonce: first.nonce, signature: signChallenge(machine.privateKey, first.nonce, first.expiresAt.getTime()) }, deps: h.deps });
    const second = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(h.fake.local.get(env.id)?.challengeNonce).toBe(second.nonce);
    expect(h.fake.local.get(env.id)?.challengeUsedAt).toBeNull();
  });

  it('given the pre-read saw no live challenge but the compare-and-set loses to a concurrent issue, should answer challenge_pending from a RE-READ — never revoked, never a guess', async () => {
    const h = harness();
    const env = await enrolled(h);
    const real = h.deps.store;
    let raced = false;
    const store = {
      ...real,
      setChallenge: async (input: Parameters<typeof real.setChallenge>[0]) => {
        if (!raced) {
          // Another replica lands its challenge between our read and our write.
          raced = true;
          await real.setChallenge({ ...input, nonce: 'theirs' });
          return false;
        }
        return real.setChallenge(input);
      },
    };
    const result = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: { ...h.deps, store } });
    expect(result).toMatchObject({ ok: false, reason: 'challenge_pending' });
    expect(h.fake.local.get(env.id)?.challengeNonce).toBe('theirs');
  });

  it('given the compare-and-set loses to a concurrent issue whose challenge is CONSUMED before the re-read, should answer race (retryable) — never revoked (Codex P2 on #2537)', async () => {
    const h = harness();
    const env = await enrolled(h);
    const real = h.deps.store;
    const store = {
      ...real,
      setChallenge: async () => {
        // Another replica issued AND its daemon redeemed between our read and our write.
        h.fake.local.set(env.id, { ...h.fake.local.get(env.id)!, challengeNonce: 'theirs', challengeIssuedAt: NOW, challengeExpiresAt: new Date(NOW.getTime() + 60_000), challengeUsedAt: NOW });
        return false;
      },
    };
    expect(await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: { ...h.deps, store } })).toEqual({ ok: false, reason: 'race' });
  });

  it('given the compare-and-set loses and the row is GONE on re-read, should answer not_found', async () => {
    const h = harness();
    const env = await enrolled(h);
    const real = h.deps.store;
    const store = {
      ...real,
      setChallenge: async () => {
        h.fake.local.delete(env.id);
        return false;
      },
    };
    expect(await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: { ...h.deps, store } })).toEqual({ ok: false, reason: 'not_found' });
  });

  it('given the compare-and-set loses to a concurrent REVOKE, should answer revoked', async () => {
    const h = harness();
    const env = await enrolled(h);
    const real = h.deps.store;
    const store = {
      ...real,
      setChallenge: async () => {
        h.fake.local.set(env.id, { ...h.fake.local.get(env.id)!, revokedAt: NOW });
        return false;
      },
    };
    expect(await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: { ...h.deps, store } })).toEqual({ ok: false, reason: 'revoked' });
  });

  it('should STORE when the challenge was issued (C15): challengeIssuedAt = now, never fabricated from the expiry', async () => {
    const h = harness();
    const env = await enrolled(h);
    const issued = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!issued.ok) throw new Error(issued.reason);
    const sibling = h.fake.local.get(env.id)!;
    expect(sibling.challengeIssuedAt).toEqual(NOW);
    expect(sibling.challengeExpiresAt).toEqual(issued.expiresAt);
    expect(sibling.challengeExpiresAt!.getTime()).toBeGreaterThan(sibling.challengeIssuedAt!.getTime());
  });

  it('given a stored challenge whose issue time is AFTER its expiry (an inverted window), should refuse as malformed even with a valid proof — iat is reconstructed from challengeIssuedAt (C15)', async () => {
    const h = harness();
    const env = await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    h.fake.local.set(env.id, { ...h.fake.local.get(env.id)!, challengeIssuedAt: new Date(challenge.expiresAt.getTime() + 1) });
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: h.deps,
    });
    expect(result).toEqual({ ok: false, reason: 'malformed' });
    expect(h.minted).toHaveLength(0);
  });

  it('given a nonce with NO issue stamp (a row from before C15), should refuse with no_challenge rather than guess a window', async () => {
    const h = harness();
    const env = await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    h.fake.local.set(env.id, { ...h.fake.local.get(env.id)!, challengeIssuedAt: null });
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: h.deps,
    });
    expect(result).toEqual({ ok: false, reason: 'no_challenge' });
    expect(h.minted).toHaveLength(0);
  });

  it('given a machine that has not enrolled yet, should refuse with not_enrolled', async () => {
    const h = harness();
    await createLocal(h);
    expect(await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps })).toEqual({ ok: false, reason: 'not_enrolled' });
  });

  it('given the nonce signed by the enrolled key, should mint an env:bridge token bound to the env + enrollment, consume the nonce, and stamp lastSeenAt', async () => {
    const h = harness();
    const env = await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: h.deps,
    });
    expect(result).toEqual({ ok: true, token: 'tok_1', expiresInMs: ENV_BRIDGE_TOKEN_TTL_MS, envId: env.id });
    expect(h.minted).toEqual([{ type: 'mcp', scopes: [ENV_BRIDGE_SCOPE], ttlMs: ENV_BRIDGE_TOKEN_TTL_MS, claims: { envId: env.id, enrollmentId: 'enr-1' } }]);
    const sibling = h.fake.local.get(env.id)!;
    expect(sibling.challengeUsedAt).toEqual(NOW);
    expect(sibling.lastSeenAt).toEqual(NOW);
  });

  it('given the same signed nonce presented twice, should mint ONCE — the replay is refused as used and nothing is minted', async () => {
    const h = harness();
    await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    const response = { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) };
    expect((await redeemLocalEnvChallenge({ enrollmentId: 'enr-1', response, deps: h.deps })).ok).toBe(true);
    expect(await redeemLocalEnvChallenge({ enrollmentId: 'enr-1', response, deps: h.deps })).toEqual({ ok: false, reason: 'used' });
    expect(h.minted).toHaveLength(1);
  });

  it('given a signature from a key other than the pinned one, should refuse with bad_signature, mint nothing, and leave the nonce unconsumed', async () => {
    const h = harness();
    const env = await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(rogue.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: h.deps,
    });
    expect(result).toEqual({ ok: false, reason: 'bad_signature' });
    expect(h.minted).toHaveLength(0);
    expect(h.fake.local.get(env.id)?.challengeUsedAt).toBeNull();
  });

  it('given the nonce compare-and-set loses (another replica redeemed it first), should report race and mint NOTHING', async () => {
    const h = harness();
    await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    const store = { ...h.deps.store, consumeChallenge: async () => false };
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: { ...h.deps, store },
    });
    expect(result).toEqual({ ok: false, reason: 'race' });
    expect(h.minted).toHaveLength(0);
  });

  // C4 (Codex): the consume CAS carries `revokedAt IS NULL`, but the mint runs
  // after it. A revocation landing in that gap must not leave a live token.
  it('given a revocation that lands between the challenge CAS and the mint, should mint, RE-READ, revoke the just-minted token, and answer revoked (C4)', async () => {
    const h = harness();
    const env = await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    const real = h.deps.store;
    let consumed = false;
    const store = {
      ...real,
      consumeChallenge: async (input: Parameters<typeof real.consumeChallenge>[0]) => {
        const won = await real.consumeChallenge(input);
        // The revoke lands right after the CAS won — the row the service read is stale.
        h.fake.local.set(env.id, { ...h.fake.local.get(env.id)!, revokedAt: NOW });
        consumed = true;
        return won;
      },
      findLocalByEnrollmentId: async (enrollmentId: string) => {
        h.order.push(consumed ? 'reread' : 'read');
        return real.findLocalByEnrollmentId(enrollmentId);
      },
    };
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: { ...h.deps, store },
    });
    expect(result).toEqual({ ok: false, reason: 'revoked' });
    expect(h.minted).toHaveLength(1);
    expect(h.revoked).toEqual([{ token: 'tok_1', reason: 'revoked_during_mint' }]);
    expect(h.order).toEqual(['read', 'mint', 'reread', 'revoke']);
  });

  it('given the row VANISHED between the CAS and the mint (owner erased), should likewise revoke the minted token', async () => {
    const h = harness();
    const env = await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    const real = h.deps.store;
    const store = {
      ...real,
      consumeChallenge: async (input: Parameters<typeof real.consumeChallenge>[0]) => {
        const won = await real.consumeChallenge(input);
        h.fake.local.delete(env.id);
        return won;
      },
    };
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: { ...h.deps, store },
    });
    expect(result).toEqual({ ok: false, reason: 'revoked' });
    expect(h.revoked.map((r) => r.token)).toEqual(['tok_1']);
  });

  it('given NO revocation, the happy path should re-read once and revoke NOTHING', async () => {
    const h = harness();
    await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    const real = h.deps.store;
    const store = { ...real, findLocalByEnrollmentId: async (id: string) => { h.order.push('read'); return real.findLocalByEnrollmentId(id); } };
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: { ...h.deps, store },
    });
    expect(result.ok).toBe(true);
    expect(h.revoked).toEqual([]);
    expect(h.order).toEqual(['read', 'mint', 'read']);
  });

  it('given no outstanding challenge, should refuse with no_challenge', async () => {
    const h = harness();
    await enrolled(h);
    expect(await redeemLocalEnvChallenge({ enrollmentId: 'enr-1', response: { enrollmentId: 'enr-1', nonce: 'n', signature: 'AAAA' }, deps: h.deps })).toEqual({ ok: false, reason: 'no_challenge' });
  });

  // A trashed drive's computers stop connecting until it is restored, by the machine's own key path rather than an
  // owner's login (PR #3148): refused, not revoked, so the daemon keeps its key and reconnects once the drive is back.
  // Refused at redeem, after the machine has proved its key: the unauthenticated challenge step says nothing about the drive.
  // A refused redeem consumes nothing, so the daemon's retry presents the same live challenge again.
  async function provenRedeemer(h: ReturnType<typeof harness>) {
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    const response = { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) };
    return () => redeemLocalEnvChallenge({ enrollmentId: 'enr-1', response, deps: h.deps });
  }

  it('given the env\'s drive is in the trash, should still issue a challenge, so a caller without the machine key learns nothing about the drive', async () => {
    const h = harness();
    await enrolled(h);
    h.fake.trashedDrives.add(DRIVE_ID);
    expect((await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps })).ok).toBe(true);
  });

  it('given the env\'s drive is in the trash, should refuse a proven redeem with drive_trashed and mint nothing — and mint again once it is restored', async () => {
    const h = harness();
    await enrolled(h);
    const redeem = await provenRedeemer(h);
    h.fake.trashedDrives.add(DRIVE_ID);
    expect(await redeem()).toEqual({ ok: false, reason: 'drive_trashed' });
    expect(h.minted).toHaveLength(0);
    h.fake.trashedDrives.delete(DRIVE_ID);
    expect((await redeem()).ok).toBe(true);
  });

  // The machine serves its owner, who paired it as the drive's owner or admin. An owner who has since lost that role
  // stops getting tokens (the login poll used to enforce this). Refused, not revoked: a restored role reconnects it.
  it('given the owner no longer owns or administers the drive, should refuse a proven redeem with owner_not_admin and mint nothing — and mint again once the role is back', async () => {
    const h = harness();
    await enrolled(h);
    const redeem = await provenRedeemer(h);
    h.formerAdmins.add(`user-1:${DRIVE_ID}`);
    expect(await redeem()).toEqual({ ok: false, reason: 'owner_not_admin' });
    expect(h.minted).toHaveLength(0);
    h.formerAdmins.clear();
    expect((await redeem()).ok).toBe(true);
  });

  it('given a revoked enrollment, should refuse to issue or redeem, even with a valid proof', async () => {
    const h = harness();
    const env = await enrolled(h);
    const challenge = await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps });
    if (!challenge.ok) throw new Error(challenge.reason);
    h.fake.local.set(env.id, { ...h.fake.local.get(env.id)!, revokedAt: NOW });
    expect(await issueLocalEnvChallenge({ enrollmentId: 'enr-1', deps: h.deps })).toEqual({ ok: false, reason: 'revoked' });
    const result = await redeemLocalEnvChallenge({
      enrollmentId: 'enr-1',
      response: { enrollmentId: 'enr-1', nonce: challenge.nonce, signature: signChallenge(machine.privateKey, challenge.nonce, challenge.expiresAt.getTime()) },
      deps: h.deps,
    });
    expect(result).toEqual({ ok: false, reason: 'revoked' });
    expect(h.minted).toHaveLength(0);
  });
});

describe('deriveLocalEnvStatus — a reading of the row plus the live registry, never stored', () => {
  const now = NOW.getTime();
  it('given a live socket, should be connected (or connecting while mid-handshake) regardless of lastSeenAt', () => {
    expect(deriveLocalEnvStatus({ enrolledAt: NOW, revokedAt: null, lastSeenAt: null, liveConnection: 'connected', now })).toBe('connected');
    expect(deriveLocalEnvStatus({ enrolledAt: NOW, revokedAt: null, lastSeenAt: null, liveConnection: 'connecting', now })).toBe('connecting');
  });

  it('given no live socket but a heartbeat inside the window (another replica holds the socket), should be connected', () => {
    expect(deriveLocalEnvStatus({ enrolledAt: NOW, revokedAt: null, lastSeenAt: new Date(now - LOCAL_ENV_HEARTBEAT_WINDOW_MS + 1), liveConnection: null, now })).toBe('connected');
    expect(deriveLocalEnvStatus({ enrolledAt: NOW, revokedAt: null, lastSeenAt: new Date(now - LOCAL_ENV_HEARTBEAT_WINDOW_MS - 1), liveConnection: null, now })).toBe('disconnected');
  });

  it('given a row that never enrolled, or was revoked, should be disconnected even with a fresh heartbeat or a live socket', () => {
    expect(deriveLocalEnvStatus({ enrolledAt: null, revokedAt: null, lastSeenAt: NOW, liveConnection: 'connected', now })).toBe('disconnected');
    expect(deriveLocalEnvStatus({ enrolledAt: NOW, revokedAt: NOW, lastSeenAt: NOW, liveConnection: 'connected', now })).toBe('disconnected');
  });
});

/**
 * LEN-2 / ADR 0010 — enrolment pins the MACHINE key and nothing else. Until
 * 2026-12 it also pinned the owner's passkeys, for a check on chat approvals
 * that no longer exists. Nothing reads or writes that data any more, and a row
 * that still carries it from before keeps it.
 */
describe('LEN-2 — enrolment writes no owner approval data', () => {
  it('the enroll answer carries the computer\'s access level (LEN-7) and no owner credentials', async () => {
    const h = harness();
    const created = await createLocal(h);
    const result = await enrollLocalDriveEnv({ enrollmentId: created.enrollment.enrollmentId, code: created.enrollment.code, machinePublicKey, deps: h.deps });
    expect(result).toMatchObject({ ok: true, accessLevel: 'ask_me' });
    expect(result.ok && 'ownerCredentials' in result).toBe(false);
  });

  it('should pin the machine key and consume the code without touching the unused ownerCredentials column — a row that still carries a value keeps it', async () => {
    const h = harness();
    const created = await createLocal(h);
    const legacy = { rpId: 'pagespace.test', origin: 'https://pagespace.test', credentials: [] };
    h.fake.local.set(created.env.id, { ...h.fake.local.get(created.env.id)!, ownerCredentials: legacy });
    expect((await enrollLocalDriveEnv({ enrollmentId: created.enrollment.enrollmentId, code: created.enrollment.code, machinePublicKey, deps: h.deps })).ok).toBe(true);
    const sibling = h.fake.local.get(created.env.id)!;
    expect(sibling.enrolledAt).toEqual(NOW);
    expect(sibling.machinePublicKey).toBe(machinePublicKey);
    expect(sibling.ownerCredentials).toEqual(legacy);
  });

  it('no store method writes owner approval data: the column is never in a `.set(...)` anywhere in the store', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'drive-envs-store.ts'), 'utf8');
    const updates = source.split('\n').filter((line) => line.includes('.set({'));
    expect(updates.length).toBeGreaterThan(1);
    expect(updates.filter((line) => line.includes('ownerCredentials'))).toHaveLength(0);
  });

  it('THE TRUST BOUNDARY THAT REMAINS: a REPLAY of the enrol call later is refused — the row is already enrolled, whatever the caller presents', async () => {
    const h = harness();
    const created = await createLocal(h);
    expect((await enrollLocalDriveEnv({ enrollmentId: created.enrollment.enrollmentId, code: created.enrollment.code, machinePublicKey, deps: h.deps })).ok).toBe(true);
    const replay = await enrollLocalDriveEnv({ enrollmentId: created.enrollment.enrollmentId, code: created.enrollment.code, machinePublicKey, deps: h.deps });
    expect(replay).toEqual({ ok: false, reason: 'used' });
    expect(h.fake.local.get(created.env.id)?.machinePublicKey).toBe(machinePublicKey);
  });

  it('LEN-7: a computer created after this change starts at Ask me unless its owner chose a level', async () => {
    const h = harness();
    const { env } = await createLocal(h);
    expect(h.fake.local.get(env.id)?.accessLevel).toBe('ask_me');
    const chosen = await createDriveEnv({ driveId: DRIVE_ID, name: 'mac-full', createdBy: 'user-1', local: { label: 'mac', ownerId: 'user-1', accessLevel: 'full_access' }, deps: h.deps });
    expect(chosen.ok && h.fake.local.get(chosen.env.id)?.accessLevel).toBe('full_access');
  });

  it('LEN-12: a newly created local computer is visible to the owner\'s assistants from the start; a Sprite env is not', async () => {
    const h = harness();
    const { env } = await createLocal(h);
    expect(h.fake.rows.get(env.id)?.visibleToGlobalAssistant).toBe(true);
    const cloud = await createDriveEnv({ driveId: DRIVE_ID, name: 'cloud', createdBy: 'user-1', deps: h.deps });
    expect(cloud.ok && h.fake.rows.get(cloud.env.id)?.visibleToGlobalAssistant).toBe(false);
  });
});
