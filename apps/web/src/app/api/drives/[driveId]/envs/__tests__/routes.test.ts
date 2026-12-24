/**
 * Contract tests for `/api/drives/[driveId]/envs/**`.
 *
 * Mocked at the SERVICE SEAM (the drive-envs runtime), not the ORM: what these
 * assert is the route's own contract — who is let through which verb, how a
 * service result becomes a status code, and the two guards that live in the
 * route rather than in the service (the env-belongs-to-this-drive check and the
 * `?force=` parse).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn(), auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } },
}));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(() => false),
  // The real helper's own rule, inline: this factory replaces the whole module.
  isSessionAuthResult: vi.fn((r: unknown) => typeof r === 'object' && r !== null && !('error' in r) && (r as { tokenType?: unknown }).tokenType === 'session'),
  checkMCPDriveScope: vi.fn().mockReturnValue(null),
  isPrincipalDriveMember: vi.fn(),
  isPrincipalDriveOwnerOrAdmin: vi.fn(),
}));
vi.mock('@pagespace/lib/services/drive-envs/local-envs-enabled', () => ({ isLocalEnvsEnabled: vi.fn(() => false) }));
vi.mock('@/lib/drive-envs/drive-envs-runtime', () => ({
  createEnvInDrive: vi.fn(),
  listEnvsInDrive: vi.fn(),
  renameEnv: vi.fn(),
  readEnvDTO: vi.fn(async (row: { id: string; driveId: string; name: string; substrate?: string }) => ({ id: row.id, driveId: row.driveId, name: row.name, substrate: row.substrate ?? 'sprite', status: row.substrate === 'local' ? 'disconnected' : 'none', createdAt: '2026-08-17T12:00:00.000Z' })),
  setEnvAccessLevel: vi.fn(),
  setEnvAgentExceptions: vi.fn(),
  setEnvPaused: vi.fn(),
  setEnvGlobalAssistantVisibility: vi.fn(),
  deleteEnv: vi.fn(),
  revokeEnv: vi.fn(),
  rebuildEnv: vi.fn(),
  reissueEnvEnrollmentCode: vi.fn(),
  resolveEnvInDrive: vi.fn(),
  toDriveEnvDTO: vi.fn((row: { id: string; driveId: string; name: string }) => ({
    id: row.id,
    driveId: row.driveId,
    name: row.name,
    status: 'none',
    createdAt: '2026-08-17T12:00:00.000Z',
  })),
}));

import { GET as listEnvs, POST as createEnv } from '../route';
import { GET as readEnv, PATCH as patchEnv, DELETE as deleteEnvRoute } from '../[envId]/route';
import { POST as rebuildEnvRoute } from '../[envId]/rebuild/route';
import { POST as reissueCodeRoute } from '../[envId]/enrollment-code/route';
import { isPrincipalDriveMember, isPrincipalDriveOwnerOrAdmin, authenticateRequestWithOptions } from '@/lib/auth';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import {
  createEnvInDrive,
  deleteEnv,
  listEnvsInDrive,
  rebuildEnv,
  reissueEnvEnrollmentCode,
  readEnvDTO,
  renameEnv,
  resolveEnvInDrive,
  revokeEnv,
  setEnvAccessLevel,
  setEnvAgentExceptions,
  setEnvPaused,
  setEnvGlobalAssistantVisibility,
  toDriveEnvDTO,
} from '@/lib/drive-envs/drive-envs-runtime';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

const DRIVE_ID = 'drive-1';
const ENV_ID = 'env-1';
const USER_ID = 'user-1';

const params = { params: Promise.resolve({ driveId: DRIVE_ID }) };
const envParams = { params: Promise.resolve({ driveId: DRIVE_ID, envId: ENV_ID }) };

function req(url = `http://localhost/api/drives/${DRIVE_ID}/envs`, init?: RequestInit): Request {
  return new Request(url, init);
}

function jsonReq(body: unknown, url = `http://localhost/api/drives/${DRIVE_ID}/envs`): Request {
  return new Request(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
}

const envRow = { id: ENV_ID, driveId: DRIVE_ID, name: 'staging' };

beforeEach(() => {
  vi.clearAllMocks();
  // A signed-in browser session. The access level and the exceptions take nothing else (see the
  // `session_required` cases below), so the default principal must be one.
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: USER_ID, tokenType: 'session' } as never);
  vi.mocked(isPrincipalDriveMember).mockResolvedValue(true);
  vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
  vi.mocked(resolveEnvInDrive).mockResolvedValue(envRow as never);
});

describe('GET /envs — who may SEE a drive"s machines', () => {
  it('given an accepted member, should list', async () => {
    vi.mocked(listEnvsInDrive).mockResolvedValue([]);
    const response = await listEnvs(req(), params);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ envs: [] });
  });

  it('given a non-member, should refuse — membership, not mere authentication', async () => {
    vi.mocked(isPrincipalDriveMember).mockResolvedValue(false);
    const response = await listEnvs(req(), params);
    expect(response.status).toBe(403);
    expect(listEnvsInDrive).not.toHaveBeenCalled();
  });
});

describe('POST /envs — who may CREATE one', () => {
  it('given a plain MEMBER, should refuse — an env is drive infrastructure', async () => {
    // Deliberately NOT the read gate: seeing a machine and administering one
    // are different authorities, and a member passes the first.
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    const response = await createEnv(jsonReq({ name: 'staging' }), params);
    expect(response.status).toBe(403);
    expect(createEnvInDrive).not.toHaveBeenCalled();
  });

  it('given an admin and a valid name, should create and answer 201', async () => {
    vi.mocked(createEnvInDrive).mockResolvedValue({ ok: true, env: envRow } as never);
    const response = await createEnv(jsonReq({ name: '  staging  ' }), params);
    expect(response.status).toBe(201);
    // Trimmed at the boundary: `(driveId, name)` uniqueness makes the name an
    // address, so ' staging ' and 'staging' must not become two envs.
    expect(createEnvInDrive).toHaveBeenCalledWith({ driveId: DRIVE_ID, name: 'staging', createdBy: USER_ID });
  });

  it('given a blank name, should answer 400 without touching the service', async () => {
    const response = await createEnv(jsonReq({ name: '   ' }), params);
    expect(response.status).toBe(400);
    expect(createEnvInDrive).not.toHaveBeenCalled();
  });

  it('given substrate local while LOCAL_ENVS_ENABLED is off, should answer 501 and create NOTHING — never a Sprite env in its place', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(false);
    const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local', label: 'jono-macstudio' }), params);
    expect(response.status).toBe(501);
    expect(createEnvInDrive).not.toHaveBeenCalled();
  });

  it('given substrate local with the flag on and a level, should create a local env owned by the caller at that level and return the one-time enrollment code ONCE, with the env born disconnected (LEN-7)', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
    const expiresAt = new Date('2026-09-05T10:10:00.000Z');
    vi.mocked(createEnvInDrive).mockResolvedValue({
      ok: true,
      env: { ...envRow, name: 'mac', substrate: 'local' },
      enrollment: { enrollmentId: 'enr_1', code: 'ABCDEFGHJKMNPQRSTVWX', expiresAt },
    } as never);
    const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local', label: 'jono-macstudio', accessLevel: 'ask_me' }), params);
    expect(response.status).toBe(201);
    // The level is the ONE thing the route passes; the signing allow-set is derived from it in the service, so the two cannot disagree.
    expect(createEnvInDrive).toHaveBeenCalledWith({ driveId: DRIVE_ID, name: 'mac', createdBy: USER_ID, local: { label: 'jono-macstudio', ownerId: USER_ID, accessLevel: 'ask_me' } });
    const body = (await response.json()) as { env: unknown; enrollment: { enrollmentId: string; code: string; expiresAt: string } };
    expect(body.enrollment).toEqual({ enrollmentId: 'enr_1', code: 'ABCDEFGHJKMNPQRSTVWX', expiresAt: expiresAt.toISOString() });
    // The DTO carries the level that was just written and the allow-set derived from it, so the client never has to guess — and a freshly
    // created env is the CALLER's machine, has advertised nothing, is not paused, and has no exceptions (LEN-7, LEN-13).
    expect(toDriveEnvDTO).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false },
      accessLevel: 'ask_me', effectiveAccessLevel: null, agentExceptions: [], ownerId: USER_ID, capabilities: null, paused: false,
    }));
  });

  it('LEN-7: given substrate local with NO level, should create it at Ask me — the default a new computer starts at — and mint the code', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
    vi.mocked(createEnvInDrive).mockResolvedValue({ ok: true, env: { ...envRow, substrate: 'local' }, enrollment: { enrollmentId: 'enr_1', code: 'ABCDEFGHJKMNPQRSTVWX', expiresAt: new Date() } } as never);
    const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local', label: 'jono-macstudio' }), params);
    expect(response.status).toBe(201);
    expect(createEnvInDrive).toHaveBeenCalledWith(expect.objectContaining({ local: { label: 'jono-macstudio', ownerId: USER_ID, accessLevel: 'ask_me' } }));
    expect(toDriveEnvDTO).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ accessLevel: 'ask_me', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false } }));
  });

  it('LEN-7: given a TOKEN creating a local computer that NAMES an access level, should refuse 403 session_required and mint NOTHING — choosing a level is the signed-in owner’s, at create as much as after', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: USER_ID, tokenType: 'mcp' } as never);
    for (const accessLevel of ['full_access', 'ask_me', 'files_only']) {
      const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local', label: 'jono-macstudio', accessLevel }), params);
      expect(response.status, accessLevel).toBe(403);
      expect(await response.json()).toMatchObject({ reason: 'session_required' });
    }
    expect(createEnvInDrive).not.toHaveBeenCalled();
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', details: expect.objectContaining({ operation: 'create_local', reason: 'session_required' }) }));
  });

  it('LEN-7: a token that names no level still creates the computer at the default — Ask me, never wider — and the owner picks the level in settings', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: USER_ID, tokenType: 'mcp' } as never);
    vi.mocked(createEnvInDrive).mockResolvedValue({ ok: true, env: { ...envRow, substrate: 'local' }, enrollment: { enrollmentId: 'enr_1', code: 'ABCDEFGHJKMNPQRSTVWX', expiresAt: new Date() } } as never);
    const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local', label: 'jono-macstudio' }), params);
    expect(response.status).toBe(201);
    expect(createEnvInDrive).toHaveBeenCalledWith(expect.objectContaining({ local: { label: 'jono-macstudio', ownerId: USER_ID, accessLevel: 'ask_me' } }));
  });

  it('LEN-7: given a level outside the three, should answer 400 naming it and mint NOTHING', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
    for (const accessLevel of ['owner', 'root', '']) {
      const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local', label: 'jono-macstudio', accessLevel }), params);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toMatch(/accessLevel/);
    }
    expect(createEnvInDrive).not.toHaveBeenCalled();
  });

  it('LEN-7: given a stale client that still sends the per-operation serverPolicy, should answer 400 naming the access level instead — the field is no longer accepted', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
    const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local', label: 'jono-macstudio', serverPolicy: { ops: ['fs_read'], checkpoint: false } }), params);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toMatch(/access level/);
    expect(createEnvInDrive).not.toHaveBeenCalled();
  });

  it('given substrate local without a label, should answer 400 naming the label, not the name', async () => {
    const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local' }), params);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toMatch(/label/i);
    expect(createEnvInDrive).not.toHaveBeenCalled();
  });

  it('given an unknown substrate, should answer 400 naming the substrate — not the name', async () => {
    const response = await createEnv(jsonReq({ name: 'dev', substrate: 'modal' }), params);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toMatch(/substrate/i);
    expect(createEnvInDrive).not.toHaveBeenCalled();
  });

  it('given a blank label for a local env, should answer 400 naming the label as invalid (not merely missing)', async () => {
    const response = await createEnv(jsonReq({ name: 'mac', substrate: 'local', label: '   ' }), params);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toMatch(/label/i);
    expect(createEnvInDrive).not.toHaveBeenCalled();
  });

  it('given an explicit substrate sprite, should behave exactly like the plain-name path', async () => {
    vi.mocked(createEnvInDrive).mockResolvedValue({ ok: true, env: envRow } as never);
    const response = await createEnv(jsonReq({ name: 'dev', substrate: 'sprite' }), params);
    expect(response.status).toBe(201);
    expect(createEnvInDrive).toHaveBeenCalledWith({ driveId: DRIVE_ID, name: 'dev', createdBy: USER_ID });
  });

  it('POL-10 given an org that turned persistent environments off, should answer 403 org_policy', async () => {
    vi.mocked(createEnvInDrive).mockResolvedValue({ ok: false, reason: 'org_policy', message: "This organization doesn't allow persistent environments." } as never);
    const response = await createEnv(jsonReq({ name: 'dev', substrate: 'sprite' }), params);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'org_policy', policy: 'persistentEnvironments' });
  });

  it('WAL-2 (partial) [D-OW-28] given a creator at their cap of the org\'s credits, should answer 402 with the cap message', async () => {
    vi.mocked(createEnvInDrive).mockResolvedValue({ ok: false, reason: 'member_cap_reached', message: 'You have used your allowance' } as never);
    const response = await createEnv(jsonReq({ name: 'dev', substrate: 'sprite' }), params);
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: 'You have used your allowance', code: 'org_member_cap_reached' });
  });

  it('SEAT-9 (partial) given a lapsed org, should answer 402 with code org_lapsed, not the member-cap code', async () => {
    vi.mocked(createEnvInDrive).mockResolvedValue({ ok: false, reason: 'org_lapsed', message: 'lapsed' } as never);
    const response = await createEnv(jsonReq({ name: 'dev', substrate: 'sprite' }), params);
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: 'lapsed', code: 'org_lapsed' });
  });

  it('given a duplicate name, should answer 409', async () => {
    vi.mocked(createEnvInDrive).mockResolvedValue({ ok: false, reason: 'name_taken' } as never);
    const response = await createEnv(jsonReq({ name: 'staging' }), params);
    expect(response.status).toBe(409);
  });

  it('given the payer is at their ceiling, should answer 402 and name the limit', async () => {
    vi.mocked(createEnvInDrive).mockResolvedValue({
      ok: false,
      reason: 'quota_exceeded',
      denial: 'env_limit_reached',
      limit: 2,
    } as never);
    const response = await createEnv(jsonReq({ name: 'staging' }), params);
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ reason: 'env_limit_reached', limit: 2 });
  });

  it('given an ineligible tier, should answer 403 — a forbidden feature, not a reached ceiling', async () => {
    vi.mocked(createEnvInDrive).mockResolvedValue({
      ok: false,
      reason: 'quota_exceeded',
      denial: 'tier_ineligible',
      limit: 0,
    } as never);
    const response = await createEnv(jsonReq({ name: 'staging' }), params);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'Environments are not available on this plan' });
  });
});

describe('GET /envs/[envId] on a LOCAL env — through the facts join, never the bare DTO (which throws for a local row)', () => {
  it('given a local env, should answer 200 with the joined DTO', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue({ ...envRow, substrate: 'local' } as never);
    const response = await readEnv(req(), envParams);
    expect(response.status).toBe(200);
    expect(readEnvDTO).toHaveBeenCalledWith(expect.objectContaining({ id: ENV_ID, substrate: 'local' }));
    expect(await response.json()).toMatchObject({ env: { id: ENV_ID, substrate: 'local', status: 'disconnected' } });
  });
});

describe('the env-belongs-to-this-drive guard', () => {
  it('given an env id from ANOTHER drive, should answer 404 on read — never 403, which would confirm it exists', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(null);
    const response = await readEnv(req(), envParams);
    expect(response.status).toBe(404);
  });

  it('given an env id from another drive, should answer 404 on delete WITHOUT deleting', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(null);
    const response = await deleteEnvRoute(
      req(`http://localhost/api/drives/${DRIVE_ID}/envs/${ENV_ID}`, { method: 'DELETE' }),
      envParams,
    );
    expect(response.status).toBe(404);
    expect(deleteEnv).not.toHaveBeenCalled();
  });
});

describe('PATCH /envs/[envId] — the ACCESS LEVEL is OWNER-ONLY (D-6: the enrolling human, never a drive role; LEN-7, LEN-8, LEN-11)', () => {
  const localRow = { ...envRow, substrate: 'local' as const };

  it('given a TOKEN instead of a signed-in session — the owner’s own MCP token included — should refuse 403 before any row is read, audit why, and write nothing', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: USER_ID, tokenType: 'mcp' } as never);
    const response = await patchEnv(jsonReq({ accessLevel: 'full_access' }), envParams);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: 'session_required' });
    // Refused before the row is read: a token learns nothing about the computer, not even whether it exists.
    expect(resolveEnvInDrive).not.toHaveBeenCalled();
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', resourceId: ENV_ID, details: expect.objectContaining({ operation: 'set_access_level', reason: 'session_required' }) }));
  });

  it('given the env OWNER (a plain drive MEMBER — no admin right needed), should set the level, audit the write, and answer the level and what the machine said', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvAccessLevel).mockResolvedValue({ ok: true, accessLevel: 'full_access', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false }, machine: { kind: 'acknowledged', level: 'full_access', effectiveLevel: 'full_access' } } as never);
    const response = await patchEnv(jsonReq({ accessLevel: 'full_access' }), envParams);
    expect(response.status).toBe(200);
    expect(setEnvAccessLevel).toHaveBeenCalledWith({ envId: ENV_ID, requesterId: USER_ID, accessLevel: 'full_access' });
    expect(await response.json()).toMatchObject({ env: { id: ENV_ID, substrate: 'local' }, accessLevel: 'full_access', machine: 'acknowledged', effectiveLevel: 'full_access' });
    expect(setEnvAgentExceptions).not.toHaveBeenCalled();
    expect(renameEnv).not.toHaveBeenCalled();
    // Widening to Full access is the one change an audit reader must not miss: it is written at a higher risk score.
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', riskScore: 0.5, details: expect.objectContaining({ operation: 'set_access_level', envId: ENV_ID, accessLevel: 'full_access', machine: 'acknowledged' }) }));
  });

  it('LEN-8: given the machine did not answer (or this replica holds no socket), should still answer the saved level — 202, honest that the machine has not confirmed it', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvAccessLevel).mockResolvedValue({ ok: true, accessLevel: 'files_only', serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false }, machine: { kind: 'unacknowledged', reason: 'timeout' } } as never);
    const response = await patchEnv(jsonReq({ accessLevel: 'files_only' }), envParams);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ accessLevel: 'files_only', machine: 'unacknowledged' });
    // Lowering is not written at the widening score.
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', riskScore: 0.2 }));
  });

  it('LEN-8: given the machine already acknowledged this very level on its socket, should answer 200 with the level the machine REPORTS it applies — the row is not sent back to "not confirmed"', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvAccessLevel).mockResolvedValue({ ok: true, accessLevel: 'full_access', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false }, machine: { kind: 'already_acknowledged' } } as never);
    // The policy file on this computer lowers the level the owner chose; the machine said so on an earlier update.
    vi.mocked(readEnvDTO).mockResolvedValue({ id: ENV_ID, substrate: 'local', accessLevel: 'full_access', effectiveAccessLevel: 'ask_me' } as never);
    const response = await patchEnv(jsonReq({ accessLevel: 'full_access' }), envParams);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accessLevel: 'full_access', machine: 'already_acknowledged', effectiveLevel: 'ask_me' });
  });

  it('LEN-8: given the machine answered that it runs NOTHING, should say so in the answer — effectiveLevel null, which is not the chosen level', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvAccessLevel).mockResolvedValue({ ok: true, accessLevel: 'full_access', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false }, machine: { kind: 'acknowledged', level: 'full_access', effectiveLevel: null } } as never);
    const response = await patchEnv(jsonReq({ accessLevel: 'full_access' }), envParams);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accessLevel: 'full_access', machine: 'acknowledged', effectiveLevel: null });
  });

  it('given a drive ADMIN who did not enrol the machine, should refuse 403 without echoing the owner id, audit it, and write nothing', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvAccessLevel).mockResolvedValue({ ok: false, reason: 'not_owner', ownerId: 'user-owner' } as never);
    const response = await patchEnv(jsonReq({ accessLevel: 'full_access' }), envParams);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string; reason: string; ownerId?: string };
    expect(body).toMatchObject({ reason: 'not_owner' });
    // Like the exceptions branch: the refusal names no user id (the audit row keeps it).
    expect(body).not.toHaveProperty('ownerId');
    expect(body.error).not.toContain('user-owner');
    expect(body.error).toMatch(/access level/i);
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', details: expect.objectContaining({ operation: 'set_access_level', ownerId: 'user-owner' }) }));
  });

  it('given a revoked env, should answer 409', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvAccessLevel).mockResolvedValue({ ok: false, reason: 'revoked' } as never);
    const response = await patchEnv(jsonReq({ accessLevel: 'ask_me' }), envParams);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'revoked' });
  });

  it('given a SPRITE env, should answer 409 not_local without calling the service — only a computer has an access level', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(envRow as never);
    const response = await patchEnv(jsonReq({ accessLevel: 'ask_me' }), envParams);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'not_local' });
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
  });

  it('LEN-7: given a level outside the three, BOTH a name and a level, or neither, should answer 400 and call nothing', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    for (const body of [{ accessLevel: 'owner' }, { name: 'prod', accessLevel: 'ask_me' }, {}]) {
      const response = await patchEnv(jsonReq(body), envParams);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
    expect(renameEnv).not.toHaveBeenCalled();
  });

  it('LEN-7 rollout: a client that predates access levels still PATCHes the old serverPolicy — refused, never re-read as a level, and told what replaced it', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    const response = await patchEnv(jsonReq({ serverPolicy: { ops: ['exec'], checkpoint: false } }), envParams);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/one access level/);
    expect(body.error).toMatch(/older PageSpace/);
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
    expect(renameEnv).not.toHaveBeenCalled();
  });

  it('given an env in another drive, should answer 404 without calling the service', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(null);
    const response = await patchEnv(jsonReq({ accessLevel: 'ask_me' }), envParams);
    expect(response.status).toBe(404);
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
  });
});

describe('PATCH /envs/[envId] — per-agent exceptions are OWNER-ONLY too (LEN-13)', () => {

  it('given a TOKEN instead of a signed-in session, should refuse 403 session_required before any row is read and write nothing', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: USER_ID, tokenType: 'mcp' } as never);
    const response = await patchEnv(jsonReq({ agentExceptions: [] }), envParams);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: 'session_required' });
    expect(resolveEnvInDrive).not.toHaveBeenCalled();
    expect(setEnvAgentExceptions).not.toHaveBeenCalled();
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', details: expect.objectContaining({ operation: 'set_agent_exceptions', reason: 'session_required' }) }));
  });
  const localRow = { ...envRow, substrate: 'local' as const };
  // The signed-in user is the owner unless a test says otherwise (the owner check comes first in the route).
  const atLevel = (accessLevel: string, ownerId: string = USER_ID, agentExceptions: unknown[] = []) =>
    vi.mocked(readEnvDTO).mockResolvedValue({ id: ENV_ID, substrate: 'local', accessLevel, ownerId, agentExceptions } as never);

  it('given the OWNER on a Full access computer, should replace the whole list, audit it, and answer it back', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    atLevel('full_access');
    const exceptions = [{ agent: 'global', level: 'no_access' }, { agent: 'page', pageId: 'page_1', level: 'ask_me' }];
    vi.mocked(setEnvAgentExceptions).mockResolvedValue({ ok: true, agentExceptions: exceptions } as never);
    const response = await patchEnv(jsonReq({ agentExceptions: exceptions }), envParams);
    expect(response.status).toBe(200);
    expect(setEnvAgentExceptions).toHaveBeenCalledWith({ envId: ENV_ID, requesterId: USER_ID, agentExceptions: exceptions });
    expect(await response.json()).toMatchObject({ env: { id: ENV_ID, substrate: 'local' }, agentExceptions: exceptions });
    // The audit names each assistant and its level, never a policy blob.
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', details: expect.objectContaining({ operation: 'set_agent_exceptions', exceptions: ['global', 'page:page_1'], levels: ['no_access', 'ask_me'] }) }));
  });

  it('LEN-13: given Ask me on a computer that is NOT at Full access, should answer 400 — it already asks — and write nothing', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    atLevel('ask_me');
    const response = await patchEnv(jsonReq({ agentExceptions: [{ agent: 'global', level: 'ask_me' }] }), envParams);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ reason: 'ask_me_needs_full_access' });
    expect(setEnvAgentExceptions).not.toHaveBeenCalled();
  });

  it('LEN-13: given a computer that LEFT Full access while an Ask me exception was stored, should still take the list that carries it unchanged — it does nothing here and applies again at Full access; only a NEW Ask me off Full access is refused', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    const stored = [{ agent: 'global', level: 'ask_me' }];
    atLevel('ask_me', USER_ID, stored);
    // The settings control saves the WHOLE list. Until this row, the stored one made every later
    // edit of another assistant's exception a 400, and the owner could not see why.
    const next = [...stored, { agent: 'page', pageId: 'page_1', level: 'no_access' }];
    vi.mocked(setEnvAgentExceptions).mockResolvedValue({ ok: true, agentExceptions: next } as never);
    const response = await patchEnv(jsonReq({ agentExceptions: next }), envParams);
    expect(response.status).toBe(200);
    expect(setEnvAgentExceptions).toHaveBeenCalledWith({ envId: ENV_ID, requesterId: USER_ID, agentExceptions: next });
    // …and the owner can still change or remove the stored one, as before.
    vi.mocked(setEnvAgentExceptions).mockClear();
    const changed = await patchEnv(jsonReq({ agentExceptions: [{ agent: 'global', level: 'no_access' }] }), envParams);
    expect(changed.status).toBe(200);
    // A NEW Ask me off Full access is still refused, whoever it names.
    vi.mocked(setEnvAgentExceptions).mockClear();
    const refused = await patchEnv(jsonReq({ agentExceptions: [...stored, { agent: 'page', pageId: 'page_2', level: 'ask_me' }] }), envParams);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ reason: 'ask_me_needs_full_access' });
    expect(setEnvAgentExceptions).not.toHaveBeenCalled();
  });

  it('LEN-13: removing every exception is the same write with an empty list — each assistant gets the computer\'s level again', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    atLevel('full_access');
    vi.mocked(setEnvAgentExceptions).mockResolvedValue({ ok: true, agentExceptions: [] } as never);
    const response = await patchEnv(jsonReq({ agentExceptions: [] }), envParams);
    expect(response.status).toBe(200);
    expect(setEnvAgentExceptions).toHaveBeenCalledWith({ envId: ENV_ID, requesterId: USER_ID, agentExceptions: [] });
  });

  it('given a drive ADMIN who did not enrol the machine, should refuse 403 before the service is called — and without the owner’s id in the answer', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    atLevel('full_access', 'user-owner');
    const response = await patchEnv(jsonReq({ agentExceptions: [{ agent: 'global', level: 'no_access' }] }), envParams);
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body).toMatchObject({ reason: 'not_owner' });
    expect(body).not.toHaveProperty('ownerId');
    expect(setEnvAgentExceptions).not.toHaveBeenCalled();
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', details: expect.objectContaining({ operation: 'set_agent_exceptions', reason: 'not_owner' }) }));
  });

  it('LEN-13: a non-owner learns nothing about the level — Ask me on a computer that is NOT at Full access is 403 for them, never the 400 the owner would get', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    atLevel('ask_me', 'user-owner');
    const response = await patchEnv(jsonReq({ agentExceptions: [{ agent: 'global', level: 'ask_me' }] }), envParams);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: 'not_owner' });
    expect(setEnvAgentExceptions).not.toHaveBeenCalled();
  });

  it('given the row is re-owned between the read and the write, the service’s compare-and-set still refuses 403 — with no id in the answer', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    atLevel('full_access');
    vi.mocked(setEnvAgentExceptions).mockResolvedValue({ ok: false, reason: 'not_owner', ownerId: 'someone-else' } as never);
    const response = await patchEnv(jsonReq({ agentExceptions: [{ agent: 'global', level: 'no_access' }] }), envParams);
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body).toMatchObject({ reason: 'not_owner' });
    expect(body).not.toHaveProperty('ownerId');
  });

  it('LEN-13: Full access is never an exception — a malformed list is refused 400 before anything is written', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    atLevel('full_access');
    for (const agentExceptions of [[{ agent: 'global', level: 'full_access' }], [{ agent: 'page', level: 'no_access' }], [{ agent: 'global', level: 'no_access' }, { agent: 'global', level: 'ask_me' }]]) {
      const response = await patchEnv(jsonReq({ agentExceptions }), envParams);
      expect(response.status, JSON.stringify(agentExceptions)).toBe(400);
    }
    expect(setEnvAgentExceptions).not.toHaveBeenCalled();
  });

  it('given a SPRITE env, should answer 409 not_local without calling the service', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(envRow as never);
    const response = await patchEnv(jsonReq({ agentExceptions: [] }), envParams);
    expect(response.status).toBe(409);
    expect(setEnvAgentExceptions).not.toHaveBeenCalled();
  });
});

describe('PATCH /envs/[envId] — Stop / Resume (`paused`) is OWNER-ONLY too (GA wave 3, leaf 3; D-6: admins keep Delete, never Stop)', () => {
  const localRow = { ...envRow, substrate: 'local' as const };

  it('given the env OWNER (a plain member), Stop should pause through the service, audit `pause`, and answer the env with paused: true', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvPaused).mockResolvedValue({ ok: true, paused: true, machine: { kind: 'acknowledged', killed: 1 } } as never);
    const response = await patchEnv(jsonReq({ paused: true }), envParams);
    expect(response.status).toBe(200);
    expect(setEnvPaused).toHaveBeenCalledWith({ envId: ENV_ID, requesterId: USER_ID, paused: true });
    expect(await response.json()).toMatchObject({ env: { id: ENV_ID, substrate: 'local' }, paused: true, machine: 'acknowledged', killed: 1 });
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
    expect(renameEnv).not.toHaveBeenCalled();
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', userId: USER_ID, resourceType: 'drive_env', resourceId: ENV_ID, details: expect.objectContaining({ operation: 'pause', envId: ENV_ID }) }));
  });

  it('the MACHINE is reported honestly: unacknowledged ⇒ 202 (the pause went out, nothing proven), no_live_socket ⇒ 200 (the holder delivers within a ping) — never a stop the machine did not sign', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvPaused).mockResolvedValue({ ok: true, paused: true, machine: { kind: 'unacknowledged', reason: 'timeout' } } as never);
    const late = await patchEnv(jsonReq({ paused: true }), envParams);
    expect(late.status).toBe(202);
    expect(await late.json()).toMatchObject({ paused: true, machine: 'unacknowledged' });
    vi.mocked(setEnvPaused).mockResolvedValue({ ok: true, paused: true, machine: { kind: 'no_live_socket' } } as never);
    const elsewhere = await patchEnv(jsonReq({ paused: true }), envParams);
    expect(elsewhere.status).toBe(200);
    expect(await elsewhere.json()).toMatchObject({ paused: true, machine: 'no_live_socket' });
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', details: expect.objectContaining({ operation: 'pause', machine: 'no_live_socket' }) }));
  });

  it('Resume audits `resume` and answers paused: false', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvPaused).mockResolvedValue({ ok: true, paused: false } as never);
    const response = await patchEnv(jsonReq({ paused: false }), envParams);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ paused: false });
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', details: expect.objectContaining({ operation: 'resume' }) }));
  });

  it('given a drive ADMIN who did not enrol the machine, should refuse 403 naming the owner, audit it, and pause nothing', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvPaused).mockResolvedValue({ ok: false, reason: 'not_owner', ownerId: 'user-owner' } as never);
    const response = await patchEnv(jsonReq({ paused: true }), envParams);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string; reason: string; ownerId: string };
    expect(body).toMatchObject({ reason: 'not_owner', ownerId: 'user-owner' });
    expect(body.error).toMatch(/owner/i);
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', details: expect.objectContaining({ operation: 'pause', ownerId: 'user-owner' }) }));
  });

  it('given a revoked env, should answer 409; given a SPRITE env, 409 not_local without calling the service', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvPaused).mockResolvedValue({ ok: false, reason: 'revoked' } as never);
    expect((await patchEnv(jsonReq({ paused: true }), envParams)).status).toBe(409);
    vi.mocked(setEnvPaused).mockClear();
    vi.mocked(resolveEnvInDrive).mockResolvedValue(envRow as never);
    const response = await patchEnv(jsonReq({ paused: true }), envParams);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'not_local' });
    expect(setEnvPaused).not.toHaveBeenCalled();
  });

  it('given paused alongside another field, or a non-boolean, should answer 400 and call nothing', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    for (const body of [{ paused: true, name: 'x' }, { paused: true, accessLevel: 'ask_me' }, { paused: 'yes' }]) {
      expect((await patchEnv(jsonReq(body), envParams)).status).toBe(400);
    }
    expect(setEnvPaused).not.toHaveBeenCalled();
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
    expect(renameEnv).not.toHaveBeenCalled();
  });
});

describe('PATCH /envs/[envId] — rename keeps its owner-OR-admin rule (two fields, two rules)', () => {
  it('given a rename by an admin, should never touch the server policy', async () => {
    vi.mocked(renameEnv).mockResolvedValue({ ok: true, env: { ...envRow, name: 'prod' } } as never);
    const response = await patchEnv(jsonReq({ name: 'prod' }), envParams);
    expect(response.status).toBe(200);
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
  });
});

describe('PATCH /envs/[envId] — rename', () => {
  it('given a plain member, should refuse', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    const response = await patchEnv(jsonReq({ name: 'prod' }), envParams);
    expect(response.status).toBe(403);
    expect(renameEnv).not.toHaveBeenCalled();
  });

  it('given a taken name, should answer 409', async () => {
    vi.mocked(renameEnv).mockResolvedValue({ ok: false, reason: 'name_taken' } as never);
    const response = await patchEnv(jsonReq({ name: 'prod' }), envParams);
    expect(response.status).toBe(409);
  });

  it('given an admin and a free name, should rename', async () => {
    vi.mocked(renameEnv).mockResolvedValue({ ok: true, env: { ...envRow, name: 'prod' } } as never);
    const response = await patchEnv(jsonReq({ name: 'prod' }), envParams);
    expect(response.status).toBe(200);
    expect(renameEnv).toHaveBeenCalledWith({ envId: ENV_ID, name: 'prod' });
  });
});

describe('DELETE /envs/[envId] — the destructive verb', () => {
  function del(query = ''): Request {
    return req(`http://localhost/api/drives/${DRIVE_ID}/envs/${ENV_ID}${query}`, { method: 'DELETE' });
  }

  it('should NOT force by default', async () => {
    vi.mocked(deleteEnv).mockResolvedValue({ ok: true, spriteTornDown: false } as never);
    await deleteEnvRoute(del(), envParams);
    expect(deleteEnv).toHaveBeenCalledWith({ envId: ENV_ID, force: false });
  });

  it('given ?force=true, should force', async () => {
    vi.mocked(deleteEnv).mockResolvedValue({ ok: true, spriteTornDown: true } as never);
    await deleteEnvRoute(del('?force=true'), envParams);
    expect(deleteEnv).toHaveBeenCalledWith({ envId: ENV_ID, force: true });
  });

  it('given a bare or non-"true" force flag, should NOT force — a stray query must not destroy shared work', async () => {
    vi.mocked(deleteEnv).mockResolvedValue({ ok: true, spriteTornDown: false } as never);
    await deleteEnvRoute(del('?force'), envParams);
    await deleteEnvRoute(del('?force=1'), envParams);
    await deleteEnvRoute(del('?force=TRUE'), envParams);
    for (const call of vi.mocked(deleteEnv).mock.calls) expect(call[0]).toEqual({ envId: ENV_ID, force: false });
  });

  it('given live sessions, should answer 409 and report the count', async () => {
    vi.mocked(deleteEnv).mockResolvedValue({ ok: false, reason: 'live_sessions', liveSessionCount: 3 } as never);
    const response = await deleteEnvRoute(del(), envParams);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'live_sessions', liveSessionCount: 3 });
  });

  it('given the Home env, should answer 409 is_home and point at Rebuild — Home is never deleted', async () => {
    vi.mocked(deleteEnv).mockResolvedValue({ ok: false, reason: 'is_home' } as never);
    const response = await deleteEnvRoute(del('?force=true'), envParams);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ reason: 'is_home' });
    expect(body.error).toMatch(/Rebuild/);
  });

  it('given a kill that could not be confirmed, should still answer 200 — the env IS deleted', async () => {
    // There is no `teardown_failed` arm any more, and that is a deliberate
    // consequence of killing the Sprite only AFTER the row is gone: by the time
    // a kill can fail, the delete has already committed and the reclaim outbox
    // owns the retry. Reporting 503 here would tell the client to retry a
    // destructive verb that already succeeded. `spriteTornDown: false` carries
    // the nuance instead — deleted, but this request did not stop the machine.
    vi.mocked(deleteEnv).mockResolvedValue({ ok: true, spriteTornDown: false } as never);
    const response = await deleteEnvRoute(del(), envParams);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true, spriteTornDown: false });
  });

  it('given a plain member, should refuse before any delete is attempted', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    const response = await deleteEnvRoute(del('?force=true'), envParams);
    expect(response.status).toBe(403);
    expect(deleteEnv).not.toHaveBeenCalled();
  });

  /**
   * A REFUSED delete must revoke NOTHING (M1 exit gate, 2026-09-09).
   *
   * The revoke used to run in this route, unconditionally, before `deleteEnv`
   * was called at all — so `409 live_sessions`, the guard whose whole meaning
   * is "nothing was destroyed, decide again", arrived with `revokedAt` already
   * stamped, every session revoked, the socket closed and the daemon's key
   * deleted. It is now the delete transaction's `beforeDelete`: it runs under
   * the row lock, after the guard passes, immediately before the row goes.
   *
   * These rows read the SEAM (was the revoke handed to the transaction, and did
   * the route run it?) rather than the ordering of two awaits, because that is
   * what makes the property hold without a race.
   */
  describe('a local env: the revoke is the delete transaction"s, not the route"s', () => {
    beforeEach(() => {
      vi.mocked(resolveEnvInDrive).mockResolvedValue({ ...envRow, substrate: 'local' } as never);
      vi.mocked(revokeEnv).mockResolvedValue({ ok: true, alreadyRevoked: false, revokedAt: new Date(), sessionsRevoked: 22, machine: 'sent_and_closed' } as never);
    });

    it('given live sessions and no force, should answer 409 and revoke NOTHING — the guard refuses before the hook is ever run', async () => {
      // The transaction refuses at its guard, so it never calls `beforeDelete`.
      vi.mocked(deleteEnv).mockImplementation(async () => ({ ok: false, reason: 'live_sessions', liveSessionCount: 23 }) as never);

      const response = await deleteEnvRoute(del(), envParams);

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ reason: 'live_sessions', liveSessionCount: 23 });
      // The machine is untouched: no stamp, no session revoked, no frame, and
      // the daemon still holds its key.
      expect(revokeEnv).not.toHaveBeenCalled();
      // And the route did not report a revoke it did not perform.
      expect(auditRequest).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'auth.token.revoked' }));
    });

    it('given ?force=true, should revoke INSIDE the transaction and only then delete the row', async () => {
      const order: string[] = [];
      vi.mocked(revokeEnv).mockImplementation(async () => {
        order.push('revoke');
        return { ok: true, alreadyRevoked: false, revokedAt: new Date(), sessionsRevoked: 22, machine: 'sent_and_closed' } as never;
      });
      // Stand in for the real transaction: guard, then the hook, then the row.
      vi.mocked(deleteEnv).mockImplementation(async (input: { beforeDelete?: () => Promise<void> }) => {
        order.push('guard');
        await input.beforeDelete?.();
        order.push('delete');
        return { ok: true, spriteTornDown: false } as never;
      });

      const response = await deleteEnvRoute(del('?force=true'), envParams);

      expect(response.status).toBe(200);
      // The hook was HANDED to the delete, not called beside it.
      expect(vi.mocked(deleteEnv).mock.calls[0]?.[0]).toMatchObject({ envId: ENV_ID, force: true, beforeDelete: expect.any(Function) });
      expect(order).toEqual(['guard', 'revoke', 'delete']);
      expect(await response.json()).toMatchObject({ deleted: true, revoked: { sessionsRevoked: 22, machine: 'sent_and_closed', alreadyRevoked: false } });
      expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'auth.token.revoked', details: expect.objectContaining({ operation: 'revoke', sessionsRevoked: 22 }) }));
    });

    it('given a SPRITE env, should hand the delete no revoke hook at all', async () => {
      vi.mocked(resolveEnvInDrive).mockResolvedValue(envRow as never);
      vi.mocked(deleteEnv).mockResolvedValue({ ok: true, spriteTornDown: false } as never);
      await deleteEnvRoute(del('?force=true'), envParams);
      expect(vi.mocked(deleteEnv).mock.calls[0]?.[0]).toEqual({ envId: ENV_ID, force: true });
      expect(revokeEnv).not.toHaveBeenCalled();
    });
  });
});

describe('POST /envs/[envId]/rebuild — the only sprite-replacing verb', () => {
  const rebuildReq = () =>
    req(`http://localhost/api/drives/${DRIVE_ID}/envs/${ENV_ID}/rebuild`, { method: 'POST' });

  it('given a plain member, should refuse — rebuilding destroys a shared filesystem', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    const response = await rebuildEnvRoute(rebuildReq(), envParams);
    expect(response.status).toBe(403);
    expect(rebuildEnv).not.toHaveBeenCalled();
  });

  it('given an admin, should rebuild AS that requester', async () => {
    vi.mocked(rebuildEnv).mockResolvedValue({ ok: true, sandboxId: 'pgs-env-abc' } as never);
    const response = await rebuildEnvRoute(rebuildReq(), envParams);
    expect(response.status).toBe(200);
    expect(rebuildEnv).toHaveBeenCalledWith({ envId: ENV_ID, requester: expect.objectContaining({ userId: USER_ID }) });
  });

  it('given a LOCAL env, should answer 409 substrate_unsupported — the user\'s own machine has no Sprite to replace (C1)', async () => {
    vi.mocked(rebuildEnv).mockResolvedValue({ ok: false, reason: 'substrate_unsupported' } as never);
    const response = await rebuildEnvRoute(rebuildReq(), envParams);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'substrate_unsupported' });
  });

  it('SEAT-9 (partial) review #2761: given a lapsed org, a rebuild answers 402 org_lapsed', async () => {
    vi.mocked(rebuildEnv).mockResolvedValue({ ok: false, reason: 'org_lapsed', message: 'lapsed' } as never);
    const response = await rebuildEnvRoute(rebuildReq(), envParams);
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: 'lapsed', code: 'org_lapsed' });
  });

  it.each(['start_refused', 'provision_failed'])('given an account out of credits (%s), should answer 402 no_credits', async (reason) => {
    vi.mocked(rebuildEnv).mockResolvedValue({ ok: false, reason, detail: 'no_credits' } as never);
    const response = await rebuildEnvRoute(rebuildReq(), envParams);
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ code: 'no_credits' });
  });

  it.each([['tier_ineligible', /Pro plan/], ['org_policy', /organization/]])('given a start refused with %s, should answer 403 and name the reason', async (detail, words) => {
    vi.mocked(rebuildEnv).mockResolvedValue({ ok: false, reason: 'start_refused', detail } as never);
    const response = await rebuildEnvRoute(rebuildReq(), envParams);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: detail, error: expect.stringMatching(words) });
  });

  it('given the teardown failed, should answer 503 and say so', async () => {
    vi.mocked(rebuildEnv).mockResolvedValue({ ok: false, reason: 'teardown_failed', detail: 'boom' } as never);
    const response = await rebuildEnvRoute(rebuildReq(), envParams);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ reason: 'teardown_failed' });
  });
});

/**
 * The three revoke legs still run before the row goes (Codex C4) — but INSIDE
 * the delete transaction, as its `beforeDelete`, not beside it in the route.
 * The two rows below changed with that: they used to pin the revoke as
 * unconditional, which is the defect the M1 exit gate found on 2026-09-09.
 */
describe('DELETE /envs/[envId] on a LOCAL env — revoke inside the delete (Codex C4), then delete', () => {
  const localRow = { id: ENV_ID, driveId: DRIVE_ID, name: 'mac', substrate: 'local' };
  const del = () => deleteEnvRoute(req(`http://localhost/api/drives/${DRIVE_ID}/envs/${ENV_ID}`, { method: 'DELETE' }), envParams);

  beforeEach(() => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(deleteEnv).mockResolvedValue({ ok: true, spriteTornDown: false });
    vi.mocked(revokeEnv).mockResolvedValue({ ok: true, alreadyRevoked: false, revokedAt: new Date(), sessionsRevoked: 2, machine: 'sent_and_closed' });
  });

  it('given a drive owner/admin, should revoke the machine BEFORE deleting the row, audit the revoke, and report it', async () => {
    const order: string[] = [];
    vi.mocked(revokeEnv).mockImplementation(async () => {
      order.push('revoke');
      return { ok: true, alreadyRevoked: false, revokedAt: new Date(), sessionsRevoked: 2, machine: 'sent_and_closed' };
    });
    // The revoke is now the transaction's `beforeDelete`, so the route hands it
    // over instead of awaiting it first; this stands in for the transaction.
    vi.mocked(deleteEnv).mockImplementation(async (input: { beforeDelete?: () => Promise<void> }) => {
      await input.beforeDelete?.();
      order.push('delete');
      return { ok: true, spriteTornDown: false };
    });
    const response = await del();
    expect(response.status).toBe(200);
    expect(order).toEqual(['revoke', 'delete']);
    expect(revokeEnv).toHaveBeenCalledWith({ envId: ENV_ID, reason: 'owner_revoked' });
    expect(await response.json()).toEqual({ deleted: true, spriteTornDown: false, revoked: { sessionsRevoked: 2, machine: 'sent_and_closed', alreadyRevoked: false } });
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'auth.token.revoked', resourceType: 'drive_env', resourceId: ENV_ID, details: expect.objectContaining({ operation: 'revoke', sessionsRevoked: 2 }) }));
  });

  it('given a plain member, should refuse 403 through the centralized owner/admin check and revoke NOTHING', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    const response = await del();
    expect(response.status).toBe(403);
    expect(revokeEnv).not.toHaveBeenCalled();
    expect(deleteEnv).not.toHaveBeenCalled();
  });

  it('given an env in another drive, should answer 404 and revoke NOTHING', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(null);
    const response = await del();
    expect(response.status).toBe(404);
    expect(revokeEnv).not.toHaveBeenCalled();
  });

  it('given a Sprite env, should NOT call revoke — behaviour unchanged', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue({ ...localRow, substrate: 'sprite' } as never);
    const response = await del();
    expect(response.status).toBe(200);
    expect(revokeEnv).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ deleted: true, spriteTornDown: false });
  });

  /**
   * REVERSED on 2026-09-09, deliberately. This row used to read "should still
   * have revoked the machine (revocation is not a deletion)", and that was the
   * bug, pinned: a delete refused `409 live_sessions` — the guard that exists
   * so nothing is destroyed — had already stamped `revokedAt`, revoked every
   * session, closed the socket and made the daemon delete its key, while the
   * caller was told the delete did not happen. Per R-8 in the posture document
   * a revoked env can never take a new machine, and the row is still there
   * because the delete was refused, so the owner is left with an environment
   * they cannot use and were told nothing about. The cautious path (omitting
   * `?force` precisely to protect live sessions) was the destructive one.
   */
  it('given live sessions in the env, should revoke NOTHING and answer 409 — a refusal must leave the machine alone', async () => {
    // The transaction refuses at its guard and never reaches `beforeDelete`.
    vi.mocked(deleteEnv).mockImplementation(async () => ({ ok: false, reason: 'live_sessions', liveSessionCount: 1 }) as never);
    const response = await del();
    expect(response.status).toBe(409);
    expect(revokeEnv).not.toHaveBeenCalled();
    expect(auditRequest).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'auth.token.revoked' }));
  });
});

describe('POST /envs/[envId]/enrollment-code — a fresh one-time code for a machine that has not enrolled (M3)', () => {
  const localRow = { ...envRow, name: 'mac', substrate: 'local' };
  const codeReq = () => req(`http://localhost/api/drives/${DRIVE_ID}/envs/${ENV_ID}/enrollment-code`, { method: 'POST' });
  const expiresAt = new Date('2026-09-07T10:10:00.000Z');

  beforeEach(() => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(true);
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
  });

  it('given a plain member, should refuse — the same bar as every other env write', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    const response = await reissueCodeRoute(codeReq(), envParams);
    expect(response.status).toBe(403);
    expect(reissueEnvEnrollmentCode).not.toHaveBeenCalled();
  });

  it('given LOCAL_ENVS_ENABLED is off, should answer 501 and mint nothing', async () => {
    vi.mocked(isLocalEnvsEnabled).mockReturnValue(false);
    const response = await reissueCodeRoute(codeReq(), envParams);
    expect(response.status).toBe(501);
    expect(reissueEnvEnrollmentCode).not.toHaveBeenCalled();
  });

  it('given an env that is not in this drive, should answer 404 without minting', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(null);
    const response = await reissueCodeRoute(codeReq(), envParams);
    expect(response.status).toBe(404);
    expect(reissueEnvEnrollmentCode).not.toHaveBeenCalled();
  });

  it('given a Sprite env, should answer 409 not_local — there is no code to re-issue', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue({ ...envRow, substrate: 'sprite' } as never);
    const response = await reissueCodeRoute(codeReq(), envParams);
    expect(response.status).toBe(409);
    expect((await response.json()).reason).toBe('not_local');
    expect(reissueEnvEnrollmentCode).not.toHaveBeenCalled();
  });

  it('given an admin and a pending local env, should answer 201 with the new code ONCE (expiry as ISO) and audit the write', async () => {
    vi.mocked(reissueEnvEnrollmentCode).mockResolvedValue({ ok: true, enrollment: { enrollmentId: 'enr_1', code: 'ABCDEFGHJKMNPQRSTVWX', expiresAt } });
    const response = await reissueCodeRoute(codeReq(), envParams);
    expect(response.status).toBe(201);
    expect(reissueEnvEnrollmentCode).toHaveBeenCalledWith({ envId: ENV_ID });
    expect(await response.json()).toEqual({ enrollment: { enrollmentId: 'enr_1', code: 'ABCDEFGHJKMNPQRSTVWX', expiresAt: expiresAt.toISOString() } });
    expect(auditRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventType: 'data.write', details: expect.objectContaining({ operation: 'reissue-enrollment-code', envId: ENV_ID }) }),
    );
  });

  it('given a machine ALREADY enrolled, should answer 409 already_enrolled — final, never a new code', async () => {
    vi.mocked(reissueEnvEnrollmentCode).mockResolvedValue({ ok: false, reason: 'already_enrolled' });
    const response = await reissueCodeRoute(codeReq(), envParams);
    expect(response.status).toBe(409);
    const body = (await response.json()) as { reason: string; enrollment?: unknown };
    expect(body.reason).toBe('already_enrolled');
    expect(body.enrollment).toBeUndefined();
  });

  it('given a revoked enrollment, should answer 410 revoked', async () => {
    vi.mocked(reissueEnvEnrollmentCode).mockResolvedValue({ ok: false, reason: 'revoked' });
    const response = await reissueCodeRoute(codeReq(), envParams);
    expect(response.status).toBe(410);
    expect((await response.json()).reason).toBe('revoked');
  });

  it('given the sibling row is gone (owner erased), should answer 404', async () => {
    vi.mocked(reissueEnvEnrollmentCode).mockResolvedValue({ ok: false, reason: 'not_found' });
    const response = await reissueCodeRoute(codeReq(), envParams);
    expect(response.status).toBe(404);
  });
});

describe('PATCH /envs/[envId] — visibleToGlobalAssistant is OWNER-ONLY too (leaf A; D-6: admins keep Delete, never the toggle)', () => {
  const localRow = { ...envRow, substrate: 'local' as const };

  it('given the env OWNER (a plain member), should set visibility through the service, audit it, and answer the written value', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(false);
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvGlobalAssistantVisibility).mockResolvedValue({ ok: true, visibleToGlobalAssistant: true } as never);
    const response = await patchEnv(jsonReq({ visibleToGlobalAssistant: true }), envParams);
    expect(response.status).toBe(200);
    expect(setEnvGlobalAssistantVisibility).toHaveBeenCalledWith({ envId: ENV_ID, requesterId: USER_ID, visible: true });
    expect(await response.json()).toMatchObject({ env: { id: ENV_ID, substrate: 'local' }, visibleToGlobalAssistant: true });
    expect(setEnvPaused).not.toHaveBeenCalled();
    expect(setEnvAccessLevel).not.toHaveBeenCalled();
    expect(renameEnv).not.toHaveBeenCalled();
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'data.write', userId: USER_ID, resourceType: 'drive_env', resourceId: ENV_ID, details: expect.objectContaining({ operation: 'set_global_assistant_visibility', visibleToGlobalAssistant: true }) }));
  });

  it('turning it OFF is the same verb and is audited with the value written', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvGlobalAssistantVisibility).mockResolvedValue({ ok: true, visibleToGlobalAssistant: false } as never);
    const response = await patchEnv(jsonReq({ visibleToGlobalAssistant: false }), envParams);
    expect(response.status).toBe(200);
    expect(setEnvGlobalAssistantVisibility).toHaveBeenCalledWith({ envId: ENV_ID, requesterId: USER_ID, visible: false });
    expect(await response.json()).toMatchObject({ visibleToGlobalAssistant: false });
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ details: expect.objectContaining({ operation: 'set_global_assistant_visibility', visibleToGlobalAssistant: false }) }));
  });

  it('given a drive ADMIN who did not enrol the machine, should refuse 403 naming the owner, audit it, and write nothing', async () => {
    vi.mocked(isPrincipalDriveOwnerOrAdmin).mockResolvedValue(true);
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvGlobalAssistantVisibility).mockResolvedValue({ ok: false, reason: 'not_owner', ownerId: 'user-owner' } as never);
    const response = await patchEnv(jsonReq({ visibleToGlobalAssistant: true }), envParams);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string; reason: string; ownerId: string };
    expect(body).toMatchObject({ reason: 'not_owner', ownerId: 'user-owner' });
    expect(body.error).toMatch(/owner/i);
    expect(auditRequest).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: 'authz.access.denied', details: expect.objectContaining({ operation: 'set_global_assistant_visibility', ownerId: 'user-owner' }) }));
  });

  it('given a revoked env, should answer 409; given a SPRITE env, 409 not_local without calling the service — a Sprite env has no enrolling owner to check against', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    vi.mocked(setEnvGlobalAssistantVisibility).mockResolvedValue({ ok: false, reason: 'revoked' } as never);
    expect((await patchEnv(jsonReq({ visibleToGlobalAssistant: true }), envParams)).status).toBe(409);
    vi.mocked(setEnvGlobalAssistantVisibility).mockClear();
    vi.mocked(resolveEnvInDrive).mockResolvedValue(envRow as never);
    const response = await patchEnv(jsonReq({ visibleToGlobalAssistant: true }), envParams);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: 'not_local' });
    expect(setEnvGlobalAssistantVisibility).not.toHaveBeenCalled();
  });

  it('given an unknown env, 404; given the field alongside another, or a non-boolean, 400 — and nothing is called', async () => {
    vi.mocked(resolveEnvInDrive).mockResolvedValue(null as never);
    expect((await patchEnv(jsonReq({ visibleToGlobalAssistant: true }), envParams)).status).toBe(404);
    vi.mocked(setEnvGlobalAssistantVisibility).mockClear();
    vi.mocked(resolveEnvInDrive).mockResolvedValue(localRow as never);
    for (const body of [{ visibleToGlobalAssistant: true, name: 'x' }, { visibleToGlobalAssistant: true, paused: true }, { visibleToGlobalAssistant: 'yes' }]) {
      expect((await patchEnv(jsonReq(body), envParams)).status).toBe(400);
    }
    expect(setEnvGlobalAssistantVisibility).not.toHaveBeenCalled();
    expect(setEnvPaused).not.toHaveBeenCalled();
    expect(renameEnv).not.toHaveBeenCalled();
  });
});
