/**
 * `resolveSessionSandboxHandle` — the code-execution gate on the browse surface.
 *
 * `decideAgentSessionAccess` is deliberately capability-free: the session
 * SURFACE (list, detail, panes) is free to any drive member, and every
 * chokepoint that SPENDS COMPUTE consults `canRunCode` for itself. This
 * resolver is such a chokepoint — the files, diff and git-blob routes read and
 * WRITE through the handle it returns, and they gate on `checkSessionAccess`
 * alone — and it was missing from that list.
 *
 * The gap was narrow while the handle could only be a session's own ephemeral
 * sandbox. It stopped being narrow when an env-bound session began resolving
 * the ENVIRONMENT's machine: that disk is shared by every session in the drive
 * and outlives all of them, so an ungated write is a write into other people's
 * working tree by someone the drive never granted compute to.
 *
 * These tests pin the gate and the ORDER it runs in, because the order is what
 * keeps the denial from being an oracle.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockFindSessionRecord = vi.fn();
const mockCanRunCodeForSession = vi.fn();
const mockAttach = vi.fn();
const mockResolveLiveSandboxId = vi.fn();

vi.mock('../agent-workspaces-runtime', () => ({
  findSessionRecord: (...args: unknown[]) => mockFindSessionRecord(...args),
  getSandboxHost: async () => ({ attach: (...args: unknown[]) => mockAttach(...args) }),
  resolveSessionLiveSandboxId: (...args: unknown[]) => mockResolveLiveSandboxId(...args),
}));
// The SHARED capability helper — the same one the session GET calls to compute
// `sandboxEligible`, which is the point: the gate and the field the UI renders
// from must not be able to disagree.
vi.mock('@pagespace/lib/services/agent-workspaces/agent-workspace-tenant', () => ({
  canRunCodeForSession: (...args: unknown[]) => mockCanRunCodeForSession(...args),
}));
const mockDrive = vi.fn();
const mockUser = vi.fn();
vi.mock('@pagespace/db/db', () => ({
  db: { query: { users: { findFirst: (...args: unknown[]) => mockUser(...args) }, drives: { findFirst: (...args: unknown[]) => mockDrive(...args) } } },
}));
vi.mock('@pagespace/db/operators', () => ({ eq: (_column: unknown, value: unknown) => value }));
vi.mock('@pagespace/db/schema/auth', () => ({ users: {} }));
vi.mock('@pagespace/db/schema/core', () => ({ drives: {} }));
vi.mock('@pagespace/lib/organizations/status', () => ({ isOrgLapsedForDrive: async () => false }));
vi.mock('@pagespace/lib/services/drive-envs/home-env', () => ({ resolveHomeEnvId: async () => undefined }));
vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({ getActorInfo: async () => ({ actorEmail: 'reader@example.com' }) }));

const mockFund = vi.fn();
const mockEnd = vi.fn();
const mockBegin = vi.fn();
const mockTakeUnfunded = vi.fn();
vi.mock('@pagespace/lib/services/sandbox/activity/activity-meter', () => ({ machineActivityMeter: () => ({ fund: mockFund, begin: mockBegin }) }));
vi.mock('@pagespace/lib/services/sandbox/activity/unfunded-access', () => ({ takeUnfundedAccess: (...args: unknown[]) => mockTakeUnfunded(...args) }));

const { resolveSessionActorContext, resolveSessionSandboxHandle } = await import('../workspace-sandbox-runtime');

const REQUESTER = 'user-requester';
const WORKSPACE = 'ses-1';

/** An env-bound session: its own Sprite columns are CHECK-forbidden to hold anything. */
const envSession = {
  id: WORKSPACE,
  ownerId: 'user-owner',
  driveId: 'drive-1',
  envId: 'env-1',
  sandboxId: null,
  spriteTornDownAt: null,
  endedAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockFindSessionRecord.mockResolvedValue(envSession);
  mockCanRunCodeForSession.mockResolvedValue(true);
  mockResolveLiveSandboxId.mockResolvedValue('pgs-env-abc');
  mockAttach.mockResolvedValue({ sandboxId: 'pgs-env-abc' });
  mockFund.mockResolvedValue({ ok: true });
  mockBegin.mockReturnValue(mockEnd);
  mockTakeUnfunded.mockResolvedValue(null);
});

describe('resolveSessionSandboxHandle — the capability gate', () => {
  it('given a requester who may not run code, should refuse — never hand back the environment', async () => {
    // The drive gate said yes (they are a member); the CAPABILITY gate says no.
    // Without this the files route's POST/PATCH/DELETE would write into a
    // drive-wide disk on behalf of someone with a view-only role.
    mockCanRunCodeForSession.mockResolvedValue(false);

    expect(await resolveSessionSandboxHandle(WORKSPACE, credentialActor(REQUESTER, null))).toEqual({
      ok: false,
      reason: 'not_authorized',
    });
    expect(mockAttach).not.toHaveBeenCalled();
  });

  it('should ask the gate with the SESSION\'s drive and owner, as the provisioner does', async () => {
    // Browsing a sandbox and provisioning one must not disagree about who is
    // allowed to — so the arguments match `provisionSessionSandbox`'s exactly.
    await resolveSessionSandboxHandle(WORKSPACE, credentialActor(REQUESTER, null));

    // Same shape `sandboxEligible` is computed from, so a requester the UI shows
    // disabled controls to is exactly the requester this refuses.
    expect(mockCanRunCodeForSession).toHaveBeenCalledWith({
      actor: expect.objectContaining({ userId: REQUESTER }),
      driveId: 'drive-1',
      ownerId: 'user-owner',
      envId: 'env-1',
    });
  });

  it('should run the gate BEFORE resolving which machine exists', async () => {
    // Order is what stops the denial being an oracle: a refused requester must
    // not be able to tell a session with a live environment from one without.
    mockCanRunCodeForSession.mockResolvedValue(false);

    await resolveSessionSandboxHandle(WORKSPACE, credentialActor(REQUESTER, null));

    expect(mockResolveLiveSandboxId).not.toHaveBeenCalled();
  });

  it('given a vanished session, should answer not_found without consulting the gate', async () => {
    mockFindSessionRecord.mockResolvedValue(null);

    expect(await resolveSessionSandboxHandle(WORKSPACE, credentialActor(REQUESTER, null))).toEqual({ ok: false, reason: 'not_found' });
    expect(mockCanRunCodeForSession).not.toHaveBeenCalled();
  });

  it('given an ENDED session, should refuse even with the capability', async () => {
    // Ending an env session kills no machine, so the environment is still
    // running — the refusal has to be explicit or the files routes keep
    // mutating a shared disk under a session the API reports as finished.
    mockFindSessionRecord.mockResolvedValue({ ...envSession, endedAt: new Date() });

    expect(await resolveSessionSandboxHandle(WORKSPACE, credentialActor(REQUESTER, null))).toEqual({ ok: false, reason: 'not_started' });
    expect(mockAttach).not.toHaveBeenCalled();
  });

  it('given a permitted requester and a live environment, should hand back the handle', async () => {
    const result = await resolveSessionSandboxHandle(WORKSPACE, credentialActor(REQUESTER, null));

    expect(result.ok).toBe(true);
    expect(mockAttach).toHaveBeenCalledWith({ sandboxId: 'pgs-env-abc' });
  });

  it('given no machine yet, should answer not_started rather than attaching to nothing', async () => {
    mockResolveLiveSandboxId.mockResolvedValue(null);

    expect(await resolveSessionSandboxHandle(WORKSPACE, credentialActor(REQUESTER, null))).toEqual({ ok: false, reason: 'not_started' });
    expect(mockAttach).not.toHaveBeenCalled();
  });
});

describe('resolveSessionActorContext: a read runs on the plan of whoever pays', () => {
  const plans: Record<string, string> = { reader: 'free', 'drive-owner': 'pro', 'session-owner': 'pro' };
  const place = { driveId: 'drive-1', envId: null, ownerId: 'session-owner' };
  beforeEach(() => {
    mockUser.mockImplementation(async ({ where }: { where: string }) => ({ subscriptionTier: plans[where] }));
    mockDrive.mockResolvedValue({ ownerId: 'drive-owner', orgId: null });
  });

  it("given a Free reader in a Pro owner's drive, should use the owner's plan and still act as the reader", async () => {
    expect(await resolveSessionActorContext('reader', place)).toMatchObject({ userId: 'reader', actorEmail: 'reader@example.com', tier: 'pro' });
  });

  it("given an organization's drive, should use the organization's plan", async () => {
    mockDrive.mockResolvedValue({ ownerId: 'reader', orgId: 'org-1' });
    expect((await resolveSessionActorContext('reader', place)).tier).toBe('business');
  });

  it("given no drive, should use the session owner's plan", async () => {
    expect((await resolveSessionActorContext('reader', { ...place, driveId: null })).tier).toBe('pro');
  });

  it('given a drive that is gone, should use the plan that allows least', async () => {
    mockDrive.mockResolvedValue(undefined);
    expect((await resolveSessionActorContext('reader', place)).tier).toBe('free');
  });
});

describe('resolveSessionSandboxHandle — who pays for reaching the files', () => {
  const PLACE = { machine: 'pgs-env-abc', driveId: 'drive-1', ownerId: 'user-owner', envId: 'env-1', workspaceId: WORKSPACE };
  const resolve = () => resolveSessionSandboxHandle(WORKSPACE, credentialActor(REQUESTER, null));
  async function use() {
    const readFile = vi.fn(async () => { expect(mockEnd).not.toHaveBeenCalled(); return Buffer.from('x'); });
    const exec = vi.fn(async () => { throw new Error('gone'); });
    mockAttach.mockResolvedValue({ sandboxId: 'pgs-env-abc', readFile, exec });
    const result = await resolve();
    if (!result.ok) throw new Error(result.reason);
    expect(await result.handle.readFile({ path: '/a' })).toEqual(Buffer.from('x'));
    await expect(result.handle.exec({ cmd: 'ls', args: [] } as never)).rejects.toThrow('gone');
    expect(readFile).toHaveBeenCalledWith({ path: '/a' });
  }

  it('records the machine as busy for as long as each call runs, also one that fails', async () => {
    await use();
    expect(mockFund).toHaveBeenCalledWith('files', PLACE);
    expect(mockBegin.mock.calls).toEqual([['files', PLACE], ['files', PLACE]]);
    expect(mockEnd).toHaveBeenCalledTimes(2);
    expect(mockTakeUnfunded).not.toHaveBeenCalled();
  });

  it('a credit check that could not be made lets it through, still recorded', async () => {
    mockFund.mockResolvedValue({ ok: false, reason: 'unknown' });
    await use();
    expect(mockBegin).toHaveBeenCalledTimes(2);
    expect(mockTakeUnfunded).not.toHaveBeenCalled();
  });

  it('without credits it goes through within the limit, and is not recorded', async () => {
    mockFund.mockResolvedValue({ ok: false, reason: 'no_credits' });
    await use();
    expect(mockTakeUnfunded).toHaveBeenCalledWith('pgs-env-abc');
    expect(mockBegin).not.toHaveBeenCalled();
  });

  it('over the limit it says when, and never reaches the machine', async () => {
    const nextAt = new Date();
    mockFund.mockResolvedValue({ ok: false, reason: 'org_wallet_empty' });
    mockTakeUnfunded.mockResolvedValue(nextAt);
    expect(await resolve()).toEqual({ ok: false, reason: 'limited', nextAt });
    expect(mockAttach).not.toHaveBeenCalled();
  });

  it("someone's own computer is nobody's to pay for", async () => {
    mockResolveLiveSandboxId.mockResolvedValue('local-env:env-1');
    await resolve();
    expect(mockFund).not.toHaveBeenCalled();
  });
});
