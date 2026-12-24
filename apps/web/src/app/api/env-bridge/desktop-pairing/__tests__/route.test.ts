import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { desktopPairingProof } from '@pagespace/lib/env-bridge/desktop-pairing';
import { encryptField, looksEncrypted } from '@pagespace/lib/encryption/field-crypto';
import type { AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import { POST } from '../route';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), permitted: vi.fn(),
  select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn(), createEnvInDrive: vi.fn(), checkLimit: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: mocks.auth, isAuthError: () => false, isPrincipalDriveOwnerOrAdmin: mocks.permitted,
}));
vi.mock('@pagespace/db/db', () => ({ db: { select: mocks.select, insert: mocks.insert, update: mocks.update, transaction: mocks.transaction } }));
vi.mock('@pagespace/lib/auth/env-bridge-signing-key', () => ({
  loadServerSigningKey: () => ({ keyId: 'server-key', publicKey: Buffer.from('server') }),
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({ checkDistributedRateLimit: mocks.checkLimit }));
vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: () => true }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ createEnvInDrive: mocks.createEnvInDrive }));

const origin = 'https://pagespace.test';
const requestId = 'a'.repeat(43);
const accessLevel: AccessLevel = 'ask_me';
const userCode = 'ABCD-EFGH';
const pending = {
  ownerId: 'owner', origin, driveId: 'drive', machineName: 'My Mac', accessLevel,
  deviceCodeHash: 'device-digest', status: 'pending',
};
const pairing = {
  ownerId: 'owner', account: 'owner@pagespace.test', driveId: 'drive', driveName: 'Project',
  origin, envId: 'environment', enrollmentId: 'dsk_environment', serverKeyId: 'server-key',
  serverPublicKey: Buffer.from('server').toString('base64'),
};

function post(body: Record<string, unknown>, host = origin) {
  return POST(new Request(`${host}/api/env-bridge/desktop-pairing`, {
    method: 'POST', headers: { Origin: host }, body: JSON.stringify(body),
  }));
}

function select(rows: unknown[]) {
  return { from: () => ({ where: () => ({ limit: async () => rows }) }) };
}

/** A finalize body whose device-key signature covers the level, exactly as Desktop builds it. */
function signedRequest(confirmed: AccessLevel = accessLevel) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const input = { requestId, machineName: 'My Mac', accessLevel: confirmed };
  return {
    action: 'finalize', ...input, machinePublicKey: der.toString('base64'),
    signature: sign(null, desktopPairingProof({ ...pairing, ...input }), privateKey).toString('base64'),
    fingerprint: `sha256:${createHash('sha256').update(der).digest('hex')}`,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ tokenType: 'session', userId: 'owner' });
  mocks.permitted.mockResolvedValue(true);
  mocks.checkLimit.mockResolvedValue({ allowed: true });
  mocks.select.mockReturnValueOnce(select([{ payload: pairing }])).mockReturnValue(select([{ id: 'drive' }]));
  mocks.createEnvInDrive.mockResolvedValue({ ok: true, env: { id: 'environment' } });
});

/**
 * LEN-5 — a device code plus a signed-in owner pairs a computer. Nothing here
 * presents a passkey or a step-up token, and an owner with none registered
 * completes both directions; everything that protected the wrong person's
 * computer still refuses.
 */
describe('Desktop pairing authorization — a signed-in owner and a device code', () => {
  test('starts a code-backed request for an authorized drive; a level is carried when Desktop chose one before the code', async () => {
    const values = vi.fn(() => ({ onConflictDoNothing: () => ({ returning: async () => [{ tokenHash: 'stored-hash' }] }) }));
    mocks.insert.mockReturnValue({ values });
    const response = await post({ action: 'start', driveId: 'drive', machineName: 'My Mac', accessLevel });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      userCode: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/), deviceCode: expect.stringMatching(/^[\w-]{43}$/),
      expiresAt: expect.any(String),
    });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ accessLevel, machineName: 'My Mac', status: 'pending' }) }));
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('LEN-5: issues a request for a signed-in owner with NO step-up token, and the handoff carries nothing about passkeys', async () => {
    const values = vi.fn();
    mocks.insert.mockReturnValue({ values });
    // The account, then the drive.
    mocks.select.mockReset().mockReturnValueOnce(select([{ email: 'owner@pagespace.test' }])).mockReturnValue(select([{ name: 'Project' }]));
    const response = await post({ action: 'issue', driveId: 'drive' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requestId: expect.stringMatching(/^[\w-]{43}$/) });
    const stored = values.mock.calls[0]![0] as { payload: Record<string, unknown> };
    expect(stored.payload).not.toHaveProperty('ownerApproval');
    expect(JSON.stringify(stored.payload)).not.toMatch(/passkey|credential/i);
  });

  test('the step-up token is gone from the contract: a client that still sends one is answered 400, and nothing is stored', async () => {
    expect((await post({ action: 'issue', driveId: 'drive', stepUpToken: 'confirmation' })).status).toBe(400);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  test('LEN-5: approves a code on the signed-in session alone — no passkey assurance, no passkey list — and stores the approved handoff', async () => {
    // The code, then the account, then the drive.
    mocks.select.mockReset()
      .mockReturnValueOnce(select([{ payload: pending }]))
      .mockReturnValueOnce(select([{ email: 'owner@pagespace.test' }]))
      .mockReturnValue(select([{ name: 'Project' }]));
    const values = vi.fn();
    const set = vi.fn(() => ({ where: () => ({ returning: async () => [{}] }) }));
    const update = vi.fn(() => ({ set }));
    mocks.transaction.mockImplementation(async (run) => run({ update, insert: () => ({ values }) }));

    const response = await post({ action: 'approve', userCode });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'approved' });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ payload: { ...pending, status: 'approved' } }));
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      tokenHash: pending.deviceCodeHash, kind: 'desktop-environment-pairing',
      // The handoff names the account, the drive and the server key — and a fresh env id of its own.
      payload: expect.objectContaining({ driveId: 'drive', driveName: 'Project', ownerId: 'owner', serverKeyId: 'server-key' }),
    }));
    // LEN-26: the level the review page showed rides the handoff, so finalize can hold Desktop to it.
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ accessLevel }) }));
    expect(JSON.stringify(values.mock.calls[0]![0])).not.toMatch(/ownerApproval|passkey/i);
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('the approval page names the computer, the drive and what will be possible on it (LEN-5)', async () => {
    mocks.select.mockReset().mockReturnValueOnce(select([{ payload: pending }])).mockReturnValue(select([{ name: 'Project' }]));
    const response = await post({ action: 'review', userCode });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ machineName: 'My Mac', driveId: 'drive', driveName: 'Project', accessLevel });
  });

  test('rejects a foreign account before anything is approved', async () => {
    mocks.select.mockReset().mockReturnValue(select([{ payload: pending }]));
    mocks.auth.mockResolvedValue({ tokenType: 'session', userId: 'other' });
    expect((await post({ action: 'approve', userCode })).status).toBe(410);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  test('a session is still required on every action', async () => {
    mocks.auth.mockResolvedValue({ tokenType: 'mcp', userId: 'owner' });
    expect((await post({ action: 'issue', driveId: 'drive' })).status).toBe(401);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  test('denies a device code without touching the enrollment', async () => {
    mocks.select.mockReset().mockReturnValue(select([{ payload: pending }]));
    const set = vi.fn(() => ({ where: () => ({ returning: async () => [{}] }) }));
    mocks.update.mockReturnValue({ set });
    const response = await post({ action: 'deny', userCode });
    expect(await response.json()).toEqual({ status: 'denied' });
    expect(set).toHaveBeenCalledWith({ payload: { ...pending, status: 'denied' } });
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('refuses a wrong, malformed or already-used code', async () => {
    mocks.select.mockReset().mockReturnValue(select([]));
    expect((await post({ action: 'review', userCode: 'AAAA-AAAA' })).status).toBe(410);
    expect((await post({ action: 'review', userCode: 'nope' })).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  test('does not disclose a handoff to another signed-in account', async () => {
    mocks.auth.mockResolvedValue({ tokenType: 'session', userId: 'different-account' });
    expect((await post({ action: 'inspect', requestId })).status).toBe(403);
  });

  test('does not disclose a handoff on another deployment origin', async () => {
    expect((await post({ action: 'inspect', requestId }, 'https://other.test')).status).toBe(403);
  });

  test('inspect sends the account as a readable email; the handoff row keeps it encrypted', async () => {
    const stored = await encryptField('owner@pagespace.test');
    const values = vi.fn();
    mocks.insert.mockReturnValue({ values });
    mocks.select.mockReset().mockReturnValueOnce(select([{ email: stored }])).mockReturnValue(select([{ name: 'Project' }]));
    expect((await post({ action: 'issue', driveId: 'drive' })).status).toBe(200);
    const { payload } = values.mock.calls[0]![0] as { payload: typeof pairing };
    expect(looksEncrypted(payload.account)).toBe(true);

    mocks.select.mockReset().mockReturnValueOnce(select([{ payload }])).mockReturnValue(select([{ id: 'drive' }]));
    const response = await post({ action: 'inspect', requestId });
    expect(response.status).toBe(200);
    const sent = await response.json();
    expect(sent).toEqual({ ...payload, account: 'owner@pagespace.test' });
    for (const value of Object.values(sent)) expect(looksEncrypted(value)).toBe(false);
  });

  test('the status check of a computer with no level sends the readable account for the dialog that asks for one', async () => {
    const stored = await encryptField('owner@pagespace.test');
    mocks.select.mockReset()
      .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ revokedAt: null, accessLevel: null, driveTrashed: false }] }) }) }) }) })
      .mockReturnValue(select([{ email: stored }]));
    const response = await post({ action: 'status', driveId: 'drive', ownerId: 'owner', envId: 'environment' });
    expect(await response.json()).toEqual({ enrolled: true, accessLevel: null, account: 'owner@pagespace.test' });
  });

  test('LEN-7: the status check names the level PageSpace holds for the computer — null for one paired before levels existed', async () => {
    const { select } = mocks;
    select.mockReset().mockReturnValue({ from: () => ({ innerJoin: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ revokedAt: null, accessLevel: 'ask_me', driveTrashed: false }] }) }) }) }) });
    const response = await post({ action: 'status', driveId: 'drive', ownerId: 'owner', envId: 'environment' });
    expect(await response.json()).toEqual({ enrolled: true, accessLevel: 'ask_me' });
  });

  test('a request Desktop starts itself carries no level yet: the code is issued all the same', async () => {
    let inserted: { payload: Record<string, unknown> } | undefined;
    const values = vi.fn((value: { payload: Record<string, unknown> }) => {
      inserted = value;
      return { onConflictDoNothing: () => ({ returning: async () => [{ tokenHash: 'stored-hash' }] }) };
    });
    mocks.insert.mockReturnValue({ values });
    const response = await post({ action: 'start', driveId: 'drive', machineName: 'My Mac' });
    expect(response.status).toBe(201);
    expect(inserted?.payload).not.toHaveProperty('accessLevel');
  });

  test('rechecks drive access after native confirmation', async () => {
    mocks.permitted.mockResolvedValue(false);
    const { fingerprint: _fingerprint, ...body } = signedRequest();
    expect((await post(body)).status).toBe(403);
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('refuses to finalize an expired or used request', async () => {
    mocks.select.mockReset().mockReturnValue(select([]));
    const { fingerprint: _fingerprint, ...body } = signedRequest();
    expect((await post(body)).status).toBe(410);
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('refuses a finalization by an app that did not start the request: a signature that does not verify', async () => {
    const { fingerprint: _fingerprint, ...body } = signedRequest();
    expect((await post({ ...body, signature: 'A'.repeat(88) })).status).toBe(403);
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('refuses a level changed after the device proof — the signature covers the level the owner chose', async () => {
    const { fingerprint: _fingerprint, ...body } = signedRequest();
    const response = await post({ ...body, accessLevel: 'full_access' });
    expect(response.status).toBe(403);
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('refuses a finalization without a level', async () => {
    const { fingerprint: _fingerprint, accessLevel: _level, ...body } = signedRequest();
    expect((await post(body)).status).toBe(400);
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('creates the environment at the level the owner chose in Desktop’s one consent dialog — and writes none of the three old switches', async () => {
    const { fingerprint, ...body } = signedRequest('full_access');
    const response = await post(body);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ enrolled: true, accessLevel: 'full_access' });
    expect(mocks.createEnvInDrive).toHaveBeenCalledWith(expect.objectContaining({
      driveId: 'drive', createdBy: 'owner',
      local: {
        ownerId: 'owner', label: 'My Mac', accessLevel: 'full_access',
        desktop: {
          requestHash: expect.any(String), origin, envId: 'environment', enrollmentId: 'dsk_environment',
          machinePublicKey: body.machinePublicKey, machineKeyFingerprint: fingerprint, serverKeyId: 'server-key', accessLevel: 'full_access',
        },
      },
    }));
    const audit = await import('@pagespace/lib/audit/audit-log');
    expect(vi.mocked(audit.auditRequest)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'auth.token.created', details: expect.objectContaining({ accessLevel: 'full_access' }) }));
  });
});

/**
 * LEN-26 — the review page says "It will be connected at X". When the request
 * carried a level, the computer is connected at exactly that level or not at all.
 */
describe('Desktop pairing finalize — the level the review page showed', () => {
  function handoffWithLevel(level: AccessLevel) {
    mocks.select.mockReset()
      .mockReturnValueOnce(select([{ payload: { ...pairing, accessLevel: level } }]))
      .mockReturnValue(select([{ id: 'drive' }]));
  }

  test('a finalization at the reviewed level connects the computer at that level', async () => {
    handoffWithLevel('ask_me');
    const { fingerprint: _fingerprint, ...body } = signedRequest('ask_me');
    const response = await post(body);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ enrolled: true, accessLevel: 'ask_me' });
    expect(mocks.createEnvInDrive).toHaveBeenCalledWith(expect.objectContaining({
      local: expect.objectContaining({ accessLevel: 'ask_me' }),
    }));
  });

  test('a finalization at a different level is refused 409 and nothing is created or consumed — a retry at the reviewed level still works', async () => {
    handoffWithLevel('ask_me');
    const { fingerprint: _fingerprint, ...body } = signedRequest('full_access');
    const response = await post(body);
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/Ask me/);
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();

    handoffWithLevel('ask_me');
    const { fingerprint: _retry, ...retry } = signedRequest('ask_me');
    expect((await post(retry)).status).toBe(201);
    expect(mocks.createEnvInDrive).toHaveBeenCalledTimes(1);
  });

  test('a request that carried no level takes the level Desktop confirms', async () => {
    const { fingerprint: _fingerprint, ...body } = signedRequest('full_access');
    expect((await post(body)).status).toBe(201);
  });
});
