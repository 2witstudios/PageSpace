/**
 * `lookupIdentity` tells a tenant never provisioned from a lookup that failed, so an erasure never reads an outage
 * of the plane's metadata store as "nothing of this account can be in the vault" (ADR 0009, model-key cleanup).
 */
import { describe, expect, it } from 'vitest';
import type { TenantId } from '@pagespace/db/schema/agent-accounts';
import { createInfisicalTenantProvisioner } from '../infisical-tenant-provisioner-client';

const provisionerOver = (query: () => Promise<{ rows: unknown[] }>) =>
  createInfisicalTenantProvisioner({
    baseUrl: 'https://infisical.invalid',
    organizationId: 'org_1',
    auth: { kind: 'token', token: 't' },
    pool: { query } as never,
    advisoryLockPool: {} as never,
  });

describe('lookupIdentity', () => {
  it('given a provisioned tenant, an unprovisioned one, and a failing lookup, should answer found, absent and unavailable', async () => {
    const tenant = 'user:u1' as TenantId;
    const found = await provisionerOver(async () => ({ rows: [{ project_id: 'proj_1', identity_id: 'identity_1', client_id: 'c' }] })).lookupIdentity(tenant);
    const absent = await provisionerOver(async () => ({ rows: [] })).lookupIdentity(tenant);
    const unavailable = await provisionerOver(async () => Promise.reject(new Error('metadata store down'))).lookupIdentity(tenant);
    expect([found, absent, unavailable]).toEqual([{ projectId: 'proj_1', identityId: 'identity_1' }, 'absent', 'unavailable']);
  });
});

describe('ensureTenant timeouts', () => {
  it('given Infisical never answering while a first-time tenant is created, should give up (null) instead of hanging the put that waits on it', async () => {
    const silent: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    const lockClient = { query: async () => ({ rows: [{ acquired: true }] }), release: () => undefined };
    const provisioner = createInfisicalTenantProvisioner({
      baseUrl: 'https://infisical.invalid',
      organizationId: 'org_1',
      auth: { kind: 'token', token: 't' },
      pool: { query: async () => ({ rows: [] }) } as never,
      advisoryLockPool: { connect: async () => lockClient },
      fetchImpl: silent,
      timeoutMs: 20,
    });
    const result = await Promise.race([provisioner.ensureTenant('user:u_new' as TenantId), new Promise<'hung'>((done) => setTimeout(() => done('hung'), 1_000))]);
    expect(result).toBeNull();
  });
});
