/**
 * The web tier's env WIRING — which store, which host, and which payer the
 * shared provisioning entry point is handed.
 *
 * What the deps THEMSELVES must be (the `drive-env-sprite:v1` keyspace, the
 * drive-owner tenant, the code-execution gate, what a refusal is called) is
 * pinned in `@pagespace/lib`'s own `env-provision-deps.test.ts`. It moved there
 * with the builder: three call sites across two processes share it now, and a
 * decision pinned in one app's suite would leave the other process free to
 * drift. What is left here is genuinely this app's: the payer lookup's
 * no-fallback rule, and that both entry points route through the ONE shared
 * verb rather than assembling a provision of their own.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const ENV_ID = 'env-1';
const DRIVE_ID = 'drive-1';
const DRIVE_OWNER_ID = 'owner-1';
const REQUESTER_ID = 'requester-9';

const envRow = {
  id: ENV_ID,
  driveId: DRIVE_ID,
  substrate: 'sprite',
  name: 'staging',
  createdBy: DRIVE_OWNER_ID,
  spriteKey: null,
  sandboxId: null,
  spriteInstanceId: null,
  egressPolicyToken: null,
  teardownRequestedAt: null,
  spriteTornDownAt: null,
  storageLastBilledAt: new Date(),
  storageMeasuredBytes: null,
  storageMeasuredAt: null,
  lastActiveAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

vi.mock('@pagespace/db/db', () => ({
  db: { query: { drives: { findFirst: vi.fn() }, users: { findFirst: vi.fn() } } },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn(() => ({})) }));
vi.mock('@pagespace/db/schema/core', () => ({ drives: {} }));
vi.mock('@pagespace/db/schema/auth', () => ({ users: {} }));
/** The store's reads, swappable per test (the store itself is cached by the runtime). */
const storeReads = vi.hoisted(() => ({ findById: vi.fn(), findLocalByEnvId: vi.fn() }));
vi.mock('@pagespace/lib/services/drive-envs/drive-envs-store', () => ({
  createDbDriveEnvStore: async () => ({ findById: (...args: unknown[]) => storeReads.findById(...args), findLocalByEnvId: (...args: unknown[]) => storeReads.findLocalByEnvId(...args) }),
}));
vi.mock('@/lib/websocket/ws-env-connections', () => ({ readEnvLiveConnection: () => 'connected' }));
const gateLocalEnvForRequester = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent-workspaces/sandbox-host-runtime', () => ({ getSandboxHost: async () => ({}) }));

/**
 * `rebuildDriveEnv` is replaced by a probe that does ONE thing: hand the
 * runtime's own `ensureSandbox` a row, which is exactly the call the real
 * service makes after a confirmed teardown. The service's ordering is covered
 * by its own suite; what is under test here is the call that builds.
 */
vi.mock('@pagespace/lib/services/drive-envs/drive-envs', () => ({
  rebuildDriveEnv: vi.fn(async ({ deps }: { deps: { ensureSandbox: (row: unknown) => Promise<unknown> } }) => {
    await deps.ensureSandbox(envRow);
    return { ok: true, sandboxId: 'pgs-env-probe' };
  }),
  createDriveEnv: vi.fn(),
  listDriveEnvs: vi.fn(),
  renameDriveEnv: vi.fn(),
  deleteDriveEnv: vi.fn(),
  toDriveEnvDTO: vi.fn(),
  setLocalEnvPaused: vi.fn(),
  /**
   * A probe for the identity wiring: mints through the runtime's `mintToken`
   * and then exercises its `revokeToken` (the C4 compensating write) with the
   * token the mint returned, exactly as the real service does after a
   * revocation lands between the challenge CAS and the mint.
   */
  redeemLocalEnvChallenge: vi.fn(async ({ deps }: { deps: RedeemDeps }) => {
    const token = await deps.mintToken(
      { type: 'mcp', scopes: ['env:bridge'], ttlMs: 60_000, claims: { envId: ENV_ID, enrollmentId: 'enr-1' } } as never,
      { envId: ENV_ID, driveId: DRIVE_ID, ownerId: DRIVE_OWNER_ID, enrollmentId: 'enr-1' },
    );
    await deps.revokeToken(token, { envId: ENV_ID, enrollmentId: 'enr-1', reason: 'revoked_during_mint' });
    return { ok: false, reason: 'revoked' };
  }),
}));
type RedeemDeps = import('@pagespace/lib/services/drive-envs/drive-envs').LocalEnvIdentityServiceDeps;

const sessionService = vi.hoisted(() => ({ createSession: vi.fn(async () => 'tok_raw_1'), revokeSession: vi.fn(async () => {}) }));
/** Stop (GA wave 3): the in-flight cancel the runtime must reach for on a successful pause — and only then. */
const bridgeClient = vi.hoisted(() => ({ pauseEnv: vi.fn(() => 1) }));
vi.mock('@/lib/env-bridge/bridge-client', () => ({ getEnvBridgeClient: () => bridgeClient }));
/** The machine-side delivery (the signed pause frame + ack) — what a successful Stop must reach for, after the CAS. */
const pauseMachine = vi.hoisted(() => ({ pauseLocalEnvMachine: vi.fn(async () => ({ ok: true, machine: { kind: 'acknowledged', killed: 2 } })) }));
vi.mock('@/lib/env-bridge/pause', () => pauseMachine);
vi.mock('@pagespace/lib/auth/session-service', () => ({ sessionService }));
vi.mock('@pagespace/lib/permissions/permissions', () => ({ isDriveOwnerOrAdmin: vi.fn(async () => true) }));
vi.mock('@pagespace/lib/auth/env-bridge-signing-key', () => ({
  loadServerSigningKey: () => ({ keyId: 'srv-k1', publicKey: new Uint8Array(0) }),
}));

/**
 * Typed FROM THE REAL EXPORT, not from a hand-written shape: this suite exists
 * to catch drift in what the wiring hands the shared verb, and a locally
 * re-declared parameter type would leave these tests compiling green against a
 * contract that no longer exists.
 */
const ensureDriveEnvSandbox =
  vi.fn<(input: EnsureDriveEnvSandboxInput) => Promise<EnsureSpriteHolderSandboxResult>>(async () => ({
    ok: true,
    sandboxId: 'pgs-env-probe',
    resumed: false,
  }));
vi.mock('@pagespace/lib/services/drive-envs/env-provision-deps', () => ({
  ensureDriveEnvSandbox: (input: EnsureDriveEnvSandboxInput) => ensureDriveEnvSandbox(input),
  gateLocalEnvForRequester: (...args: unknown[]) => gateLocalEnvForRequester(...args),
}));

import type { EnsureSpriteHolderSandboxResult } from '@pagespace/lib/services/agent-workspaces/agent-workspace-sprite';
import type { ensureDriveEnvSandbox as ensureDriveEnvSandboxFn } from '@pagespace/lib/services/drive-envs/env-provision-deps';
import { isDriveOwnerOrAdmin } from '@pagespace/lib/permissions/permissions';
import { ensureEnvSandboxForSession, gateLocalEnvTerminal, localEnvShellAccess, rebuildEnv, resolveDriveEnvPayer, redeemEnvChallenge, setEnvPaused } from '../drive-envs-runtime';
import { redeemLocalEnvChallenge, setLocalEnvPaused } from '@pagespace/lib/services/drive-envs/drive-envs';
import { db } from '@pagespace/db/db';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

type EnsureDriveEnvSandboxInput = Parameters<typeof ensureDriveEnvSandboxFn>[0];

function lastCall(): EnsureDriveEnvSandboxInput {
  const call = ensureDriveEnvSandbox.mock.calls.at(-1);
  if (!call) throw new Error('ensureDriveEnvSandbox was never called');
  return call[0];
}

function stubPayer(tier: string): void {
  vi.mocked(db.query.drives.findFirst).mockResolvedValue({ ownerId: DRIVE_OWNER_ID } as never);
  vi.mocked(db.query.users.findFirst).mockResolvedValue({ subscriptionTier: tier } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  stubPayer('pro');
  storeReads.findById.mockResolvedValue(envRow);
  storeReads.findLocalByEnvId.mockResolvedValue(null);
  gateLocalEnvForRequester.mockResolvedValue({ ok: true, envId: ENV_ID });
});

describe('LEN-20 — the shell gates refuse a terminal on a computer whose stored level does not allow one', () => {
  const localRow = { ...envRow, substrate: 'local' };
  const owner = credentialActor(DRIVE_OWNER_ID, { authenticatedAtMs: 1, assurance: 'single_factor' } as never);
  const atLevel = (accessLevel: 'files_only' | 'ask_me' | 'full_access' | null) => {
    storeReads.findById.mockResolvedValue(localRow);
    storeReads.findLocalByEnvId.mockResolvedValue({ envId: ENV_ID, ownerId: DRIVE_OWNER_ID, accessLevel });
  };

  it('given Files only, localEnvShellAccess refuses level_denied — even though the bind gate passes', async () => {
    atLevel('files_only');
    expect(await localEnvShellAccess({ envId: ENV_ID, requester: owner })).toEqual({ allowed: false, refusal: 'level_denied' });
  });

  it('given Files only, gateLocalEnvTerminal refuses level_denied', async () => {
    atLevel('files_only');
    expect(await gateLocalEnvTerminal({ envId: ENV_ID, requester: owner })).toEqual({ ok: false, refusal: 'level_denied' });
  });

  it.each(['ask_me', 'full_access', null] as const)('given %s, both gates allow (a level that allows terminals, or a computer paired before levels)', async (level) => {
    atLevel(level);
    expect(await localEnvShellAccess({ envId: ENV_ID, requester: owner })).toEqual({ allowed: true });
    expect(await gateLocalEnvTerminal({ envId: ENV_ID, requester: owner })).toEqual({ ok: true, envId: ENV_ID });
  });

  it('a bind refusal still comes first', async () => {
    atLevel('files_only');
    gateLocalEnvForRequester.mockResolvedValue({ ok: false, refusal: 'bind_policy' });
    expect(await gateLocalEnvTerminal({ envId: ENV_ID, requester: owner })).toEqual({ ok: false, refusal: 'bind_policy' });
    expect(await localEnvShellAccess({ envId: ENV_ID, requester: owner })).toEqual({ allowed: false, refusal: 'bind_policy' });
  });
});

describe('resolveDriveEnvPayer', () => {
  it("should resolve the DRIVE OWNER and their tier — the env's tenant and its bill", async () => {
    expect(await resolveDriveEnvPayer(DRIVE_ID)).toEqual({ payerId: DRIVE_OWNER_ID, tier: 'pro' });
  });

  it('given a vanished drive, should return null rather than fall back to anybody', async () => {
    // A fallback payer is not a lesser answer, it is a DIFFERENT Sprite name —
    // the tenant is part of the key fold — so this fails closed.
    vi.mocked(db.query.drives.findFirst).mockResolvedValue(undefined as never);
    expect(await resolveDriveEnvPayer(DRIVE_ID)).toBeNull();
  });
});

describe('ensureEnvSandboxForSession', () => {
  it("should route a session's ensure at the shared env verb, forwarding the intent unchanged", async () => {
    // The session's `reprovision` → `attach` translation happens upstream, in
    // `ensureAgentSessionSandbox`; this binding must not translate a second time.
    await ensureEnvSandboxForSession({ envId: ENV_ID, intent: 'attach', requester: credentialActor(REQUESTER_ID, null) });

    expect(lastCall().envId).toBe(ENV_ID);
    expect(lastCall().intent).toBe('attach');
    expect(lastCall().requester.userId).toBe(REQUESTER_ID);
    expect(lastCall().deps.resolvePayer).toBe(resolveDriveEnvPayer);
  });
});

describe('redeemEnvChallenge — the identity wiring', () => {
  it('should mint through the real session service and wire revokeToken (C4) to the real revoker, keyed by the RAW token the mint returned', async () => {
    const result = await redeemEnvChallenge({ enrollmentId: 'enr-1', response: {} });
    expect(result).toEqual({ ok: false, reason: 'revoked' });
    expect(sessionService.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: DRIVE_OWNER_ID, resourceType: 'drive_env', resourceId: ENV_ID, driveId: DRIVE_ID, createdByService: 'env-bridge' }),
    );
    expect(sessionService.revokeSession).toHaveBeenCalledWith('tok_raw_1', 'env_bridge_revoked_during_mint');
  });

  it("should ask whether the machine's owner still owns or administers its drive as an automation confined to that drive — no one signs in for a machine", async () => {
    vi.mocked(isDriveOwnerOrAdmin).mockResolvedValueOnce(false);
    await redeemEnvChallenge({ enrollmentId: 'enr-1', response: {} });
    const deps = vi.mocked(redeemLocalEnvChallenge).mock.calls.at(-1)![0].deps;
    expect(await deps.ownerAdministersDrive({ ownerId: DRIVE_OWNER_ID, driveId: DRIVE_ID })).toBe(false);
    expect(isDriveOwnerOrAdmin).toHaveBeenCalledWith(
      expect.objectContaining({ via: 'automation', userId: DRIVE_OWNER_ID, scope: expect.objectContaining({ kind: 'drives', driveIds: [DRIVE_ID] }) }),
      DRIVE_ID,
    );
  });
});

describe('setEnvPaused — Stop fails this replica\'s in-flight grants at once (GA wave 3)', () => {
  beforeEach(() => {
    bridgeClient.pauseEnv.mockClear();
    pauseMachine.pauseLocalEnvMachine.mockClear();
    vi.mocked(setLocalEnvPaused).mockReset();
  });

  it('given the service pauses, should cancel in-flight (pauseEnv), deliver the signed pause to the machine, and answer what the MACHINE acked — the CAS first, everything else after', async () => {
    vi.mocked(setLocalEnvPaused).mockResolvedValue({ ok: true, paused: true });
    pauseMachine.pauseLocalEnvMachine.mockResolvedValueOnce({ ok: true, machine: { kind: 'acknowledged', killed: 2 } });
    expect(await setEnvPaused({ envId: ENV_ID, requesterId: 'user-owner', paused: true })).toEqual({ ok: true, paused: true, machine: { kind: 'acknowledged', killed: 2 } });
    expect(setLocalEnvPaused).toHaveBeenCalledWith(expect.objectContaining({ envId: ENV_ID, requesterId: 'user-owner', paused: true }));
    expect(bridgeClient.pauseEnv).toHaveBeenCalledWith(ENV_ID);
    expect(pauseMachine.pauseLocalEnvMachine).toHaveBeenCalledWith({ envId: ENV_ID });
  });

  it('given this replica holds no socket, answers no_live_socket (the holder delivers on its next heartbeat) — and a delivery refusal reads the same', async () => {
    vi.mocked(setLocalEnvPaused).mockResolvedValue({ ok: true, paused: true });
    pauseMachine.pauseLocalEnvMachine.mockResolvedValueOnce({ ok: true, machine: { kind: 'no_live_socket' } } as never);
    expect(await setEnvPaused({ envId: ENV_ID, requesterId: 'user-owner', paused: true })).toEqual({ ok: true, paused: true, machine: { kind: 'no_live_socket' } });
    pauseMachine.pauseLocalEnvMachine.mockResolvedValueOnce({ ok: false, reason: 'not_paused' } as never);
    expect(await setEnvPaused({ envId: ENV_ID, requesterId: 'user-owner', paused: true })).toEqual({ ok: true, paused: true, machine: { kind: 'no_live_socket' } });
  });

  it('given a Resume, or a refused Stop (not the owner), should cancel NOTHING', async () => {
    vi.mocked(setLocalEnvPaused).mockResolvedValue({ ok: true, paused: false });
    await setEnvPaused({ envId: ENV_ID, requesterId: 'user-owner', paused: false });
    vi.mocked(setLocalEnvPaused).mockResolvedValue({ ok: false, reason: 'not_owner', ownerId: 'user-owner' });
    expect(await setEnvPaused({ envId: ENV_ID, requesterId: 'user-admin', paused: true })).toEqual({ ok: false, reason: 'not_owner', ownerId: 'user-owner' });
    expect(bridgeClient.pauseEnv).not.toHaveBeenCalled();
    expect(pauseMachine.pauseLocalEnvMachine).not.toHaveBeenCalled();
  });
});

describe('rebuildEnv', () => {
  it('should provision with the ENSURE intent — the same CAS every other provisioner runs', async () => {
    // `reprovision` would skip the probe and mint against a row the teardown
    // already cleared; the point of going through the one verb is that this
    // path is not special.
    await rebuildEnv({ envId: ENV_ID, requester: credentialActor(REQUESTER_ID, null) });

    expect(lastCall().intent).toBe('ensure');
    expect(lastCall().envId).toBe(ENV_ID);
    expect(lastCall().requester.userId).toBe(REQUESTER_ID);
  });
});
