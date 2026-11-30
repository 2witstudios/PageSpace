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
