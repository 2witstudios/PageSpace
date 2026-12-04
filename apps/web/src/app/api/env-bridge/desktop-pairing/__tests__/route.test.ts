import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { desktopPairingProof } from '@pagespace/lib/env-bridge/desktop-pairing';
import { POST } from '../route';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), permitted: vi.fn(), consumeStepUpGrant: vi.fn(),
  select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn(), createEnvInDrive: vi.fn(), checkLimit: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: mocks.auth, isAuthError: () => false, isPrincipalDriveOwnerOrAdmin: mocks.permitted,
}));
vi.mock('@pagespace/db/db', () => ({ db: { select: mocks.select, insert: mocks.insert, update: mocks.update, transaction: mocks.transaction } }));
vi.mock('@pagespace/lib/auth/step-up-service', () => ({ consumeStepUpGrant: mocks.consumeStepUpGrant }));
vi.mock('@pagespace/lib/auth/env-bridge-signing-key', () => ({
  loadServerSigningKey: () => ({ keyId: 'server-key', publicKey: Buffer.from('server') }),
}));
vi.mock('@pagespace/lib/auth/passkey-service', () => ({
  listPasskeyPublicKeys: () => [{ credentialId: 'id', publicKeyCose: 'public-key' }],
  PASSKEY_CONFIG: { rpId: 'pagespace.test', origin: 'https://pagespace.test' },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({ checkDistributedRateLimit: mocks.checkLimit }));
vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: () => true }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ createEnvInDrive: mocks.createEnvInDrive }));

const origin = 'https://pagespace.test';
const requestId = 'a'.repeat(43);
const permissions = { write: false, execute: false, terminal: false };
const userCode = 'ABCD-EFGH';
const pending = {
  ownerId: 'owner', origin, driveId: 'drive', machineName: 'My Mac',
  deviceCodeHash: 'device-digest', status: 'pending',
};
const pairing = {
  ownerId: 'owner', account: 'owner@pagespace.test', driveId: 'drive', driveName: 'Project',
  origin, envId: 'environment', enrollmentId: 'dsk_environment', serverKeyId: 'server-key',
  serverPublicKey: Buffer.from('server').toString('base64'),
  ownerApproval: { rpId: 'pagespace.test', origin, credentials: [{ credentialId: 'id', publicKeyCose: 'public-key' }] },
};

function post(body: Record<string, unknown>, host = origin) {
  return POST(new Request(`${host}/api/env-bridge/desktop-pairing`, {
    method: 'POST', headers: { Origin: host }, body: JSON.stringify(body),
  }));
}

function select(rows: unknown[]) {
  return { from: () => ({ where: () => ({ limit: async () => rows }) }) };
}

function signedRequest(confirmed = permissions) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const input = { requestId, machineName: 'My Mac', permissions: confirmed };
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

describe('Desktop pairing authorization', () => {
  test('will not issue a request after a single-factor step-up', async () => {
    mocks.consumeStepUpGrant.mockResolvedValue({ ok: true, authentication: { assurance: 'single_factor' } });
    const response = await post({ action: 'issue', driveId: 'drive', stepUpToken: 'confirmation' });
    expect(response.status).toBe(403);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  test('starts a code-backed request for an authorized drive', async () => {
    mocks.insert.mockReturnValue({ values: () => ({
      onConflictDoNothing: () => ({ returning: async () => [{ tokenHash: 'stored-hash' }] }),
    }) });
    const response = await post({ action: 'start', driveId: 'drive', machineName: 'My Mac' });

    expect(response.status).toBe(201);
    const code = await response.json();
    expect(code).toEqual({
      userCode: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/), deviceCode: expect.stringMatching(/^[\w-]{43}$/),
      expiresAt: expect.any(String),
    });
    expect(mocks.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('approves a code only with a passkey bound to the requesting drive, origin and code', async () => {
    mocks.select.mockReset()
      .mockReturnValueOnce(select([{ payload: pending }]))
      .mockReturnValueOnce(select([{ email: 'owner@pagespace.test' }]))
      .mockReturnValueOnce(select([{ name: 'Project' }]));
    mocks.consumeStepUpGrant.mockResolvedValue({ ok: true, authentication: { assurance: 'user_verified_passkey' } });
    const values = vi.fn();
    const update = vi.fn(() => ({ set: () => ({ where: () => ({ returning: async () => [{}] }) }) }));
    mocks.transaction.mockImplementation(async (run) => run({ update, insert: () => ({ values }) }));

    const response = await post({ action: 'approve', userCode, stepUpToken: 'confirmation' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'approved' });
    expect(mocks.consumeStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
      actionBinding: { purpose: 'desktop-environment-pairing', driveId: 'drive', origin, userCode },
    }));
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      tokenHash: pending.deviceCodeHash, kind: 'desktop-environment-pairing',
    }));
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('rejects a foreign account before consuming a passkey grant', async () => {
    mocks.select.mockReset().mockReturnValue(select([{ payload: pending }]));
    mocks.auth.mockResolvedValue({ tokenType: 'session', userId: 'other' });
    expect((await post({ action: 'approve', userCode, stepUpToken: 'confirmation' })).status).toBe(410);
    expect(mocks.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  test('denies a device code without a passkey or enrollment', async () => {
    mocks.select.mockReset().mockReturnValue(select([{ payload: pending }]));
    const set = vi.fn(() => ({ where: () => ({ returning: async () => [{}] }) }));
    mocks.update.mockReturnValue({ set });
    const response = await post({ action: 'deny', userCode });
    expect(await response.json()).toEqual({ status: 'denied' });
    expect(set).toHaveBeenCalledWith({ payload: { ...pending, status: 'denied' } });
    expect(mocks.consumeStepUpGrant).not.toHaveBeenCalled();
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('does not disclose a handoff to another signed-in account', async () => {
    mocks.auth.mockResolvedValue({ tokenType: 'session', userId: 'different-account' });
    expect((await post({ action: 'inspect', requestId })).status).toBe(403);
  });

  test('does not disclose a handoff on another deployment origin', async () => {
    expect((await post({ action: 'inspect', requestId }, 'https://other.test')).status).toBe(403);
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

  test('refuses a change to permissions after device proof', async () => {
    const { fingerprint: _fingerprint, ...body } = signedRequest();
    const response = await post({ ...body, permissions: { ...permissions, execute: true } });
    expect(response.status).toBe(403);
    expect(mocks.createEnvInDrive).not.toHaveBeenCalled();
  });

  test('creates a read-only environment from the device proof and the owner’s pinned passkeys', async () => {
    const { fingerprint, ...body } = signedRequest();
    expect((await post(body)).status).toBe(201);
    expect(mocks.createEnvInDrive).toHaveBeenCalledWith(expect.objectContaining({
      driveId: 'drive', createdBy: 'owner',
      local: expect.objectContaining({
        serverPolicy: { ops: ['fs_read'], checkpoint: false },
        desktop: expect.objectContaining({
          envId: 'environment', machineKeyFingerprint: fingerprint, ownerCredentials: pairing.ownerApproval,
        }),
      }),
    }));
  });
});
