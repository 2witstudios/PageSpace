import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { desktopPairingProof } from '@pagespace/lib/env-bridge/desktop-pairing';
import { POST } from '../route';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), permitted: vi.fn(), consumeStepUpGrant: vi.fn(),
  select: vi.fn(), insert: vi.fn(), createEnvInDrive: vi.fn(), checkLimit: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: mocks.auth, isAuthError: () => false, isPrincipalDriveOwnerOrAdmin: mocks.permitted,
}));
vi.mock('@pagespace/db/db', () => ({ db: { select: mocks.select, insert: mocks.insert } }));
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
