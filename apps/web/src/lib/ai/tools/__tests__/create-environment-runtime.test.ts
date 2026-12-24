import { beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { ToolExecutionContext } from '../../core/types';

const mocks = vi.hoisted(() => ({
  mayAdminister: vi.fn(),
  createEnv: vi.fn(),
  homeDriveId: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({ db: {} }));
vi.mock('../actor-permissions', () => ({ canActorAdministerDrive: mocks.mayAdminister }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({ createEnvInDrive: mocks.createEnv, getDriveEnvStore: vi.fn() }));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', () => ({ findOrProvisionHomeDriveId: mocks.homeDriveId, findSessionForConversation: vi.fn() }));
vi.mock('@/lib/agent-accounts/account-relay-runtime', () => ({ productionAccountRelayResolver: vi.fn() }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: mocks.audit, auditRequest: vi.fn() }));

import { productionCreateEnvironment } from '../sandbox-tools-runtime';

const context = { userId: 'u1', conversationId: 'c1', accessActor: credentialActor('u1', null) } as ToolExecutionContext;

describe('productionCreateEnvironment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mayAdminister.mockResolvedValue(true);
    mocks.homeDriveId.mockResolvedValue('home');
    mocks.createEnv.mockResolvedValue({ ok: true, env: { id: 'e1', name: 'staging', substrate: 'sprite' } });
  });

  it('given no drive, should create a cloud environment in the Home drive and audit it', async () => {
    const result = await productionCreateEnvironment({ context, name: 'staging', driveId: undefined });
    expect(result).toEqual({ ok: true, environment: { id: 'e1', label: 'staging', substrate: 'sprite', driveId: 'home' } });
    expect(mocks.mayAdminister).toHaveBeenCalledWith(context, 'home');
    expect(mocks.createEnv).toHaveBeenCalledWith({ driveId: 'home', name: 'staging', createdBy: 'u1' });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'data.write', resourceId: 'home' }));
  });

  it('given a drive the caller may not administer, should create nothing and audit the denial', async () => {
    mocks.mayAdminister.mockResolvedValue(false);
    expect(await productionCreateEnvironment({ context, name: 'staging', driveId: 'd2' })).toMatchObject({ ok: false, reason: 'not_permitted' });
    expect(mocks.createEnv).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'authz.access.denied', resourceId: 'd2' }));
  });

  it.each([
    [{ ok: false, reason: 'name_taken' }, 'name_taken', /already exists/],
    [{ ok: false, reason: 'quota_exceeded', denial: 'env_limit_reached', limit: 3 }, 'env_limit_reached', /limit reached/],
    [{ ok: false, reason: 'org_policy', message: 'Not allowed by Acme' }, 'org_policy', /Acme/],
  ])('given the service refuses with %j, should pass the reason on in words', async (refusal, reason, words) => {
    mocks.createEnv.mockResolvedValue(refusal);
    const result = await productionCreateEnvironment({ context, name: 'staging', driveId: 'd1' });
    expect(result).toMatchObject({ ok: false, reason, error: expect.stringMatching(words) });
  });
});
