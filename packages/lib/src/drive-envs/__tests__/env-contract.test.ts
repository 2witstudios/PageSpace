import { describe, it, expect } from 'vitest';
import { DRIVE_ENV_SUBSTRATES as SCHEMA_SUBSTRATES } from '@pagespace/db/schema/drive-envs';
import { DRIVE_ENV_ACCESS_LEVELS as SCHEMA_ACCESS_LEVELS } from '@pagespace/db/schema/drive-env-local';
import { ACCESS_LEVELS } from '../../env-bridge/access-level';
import {
  createDriveEnvRequestSchema,
  driveEnvDtoSchema,
  driveEnvStatusSchema,
  DRIVE_ENV_STATUSES,
  DRIVE_ENV_SUBSTRATES,
  driveEnvSubstrateSchema,
  localEnvEnrollmentIssueSchema,
  patchDriveEnvRequestSchema,
  driveEnvApprovalDtoSchema,
} from '../env-contract';

const BASE_DTO = { id: 'env_1', driveId: 'drive_1', name: 'dev', isHome: false, substrate: 'sprite', status: 'none', visibleToGlobalAssistant: false, createdAt: '2026-09-04T00:00:00.000Z' };
/** A local DTO as the server serves one for a computer created after access levels existed. */
const POLICY = { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false };
const localDto = { ...BASE_DTO, substrate: 'local', status: 'disconnected', label: 'mac', enrolled: false, ownerId: 'u1', capabilities: null, paused: false, serverPolicy: POLICY, accessLevel: 'ask_me', effectiveAccessLevel: null, agentExceptions: [] };

describe('drive-env contract — the substrate axis (Local Environments epic)', () => {
  describe('driveEnvDtoSchema — the local variant exposes the access level and what PageSpace may ask the machine to do', () => {
    it('given a local DTO with an access level and its serverPolicy, should accept', () => {
      expect(driveEnvDtoSchema.safeParse(localDto).success).toBe(true);
    });

    it('LEN-7 / LEN-13: carries the access level, the level the machine reported, and the per-agent exceptions — all three required', () => {
      const parsed = driveEnvDtoSchema.parse({ ...localDto, accessLevel: 'full_access', effectiveAccessLevel: 'ask_me', agentExceptions: [{ agent: 'global', level: 'no_access' }, { agent: 'page', pageId: 'page_1', level: 'ask_me' }] });
      expect(parsed).toMatchObject({ accessLevel: 'full_access', effectiveAccessLevel: 'ask_me', agentExceptions: [{ agent: 'global', level: 'no_access' }, { agent: 'page', pageId: 'page_1', level: 'ask_me' }] });
      const { accessLevel: _level, ...noLevel } = localDto;
      const { effectiveAccessLevel: _effective, ...noEffective } = localDto;
      const { agentExceptions: _exceptions, ...noExceptions } = localDto;
      for (const without of [noLevel, noEffective, noExceptions]) expect(driveEnvDtoSchema.safeParse(without).success).toBe(false);
      // A computer paired before levels existed carries no level yet, and that is a valid DTO — the row then asks.
      expect(driveEnvDtoSchema.safeParse({ ...localDto, accessLevel: null }).success).toBe(true);
      expect(driveEnvDtoSchema.safeParse({ ...localDto, accessLevel: 'owner' }).success).toBe(false);
    });

    it('LEN-13: Full access is never an exception, and a page exception names its page', () => {
      expect(driveEnvDtoSchema.safeParse({ ...localDto, agentExceptions: [{ agent: 'global', level: 'full_access' }] }).success).toBe(false);
      expect(driveEnvDtoSchema.safeParse({ ...localDto, agentExceptions: [{ agent: 'page', level: 'no_access' }] }).success).toBe(false);
      expect(driveEnvDtoSchema.parse(BASE_DTO)).not.toHaveProperty('accessLevel');
    });

    it('carries the owner and the advertised capabilities (GA wave 3): both required, both nullable — a dead row has no owner, a never-connected machine no hello', () => {
      expect(driveEnvDtoSchema.safeParse({ ...localDto, ownerId: null }).success).toBe(true);
      expect(driveEnvDtoSchema.safeParse({ ...localDto, capabilities: { shell: true, pty: false, fs: true, checkpoint: false } }).success).toBe(true);
      const { ownerId: _o, ...noOwner } = localDto;
      expect(driveEnvDtoSchema.safeParse(noOwner).success).toBe(false);
      const { capabilities: _c, ...noCaps } = localDto;
      expect(driveEnvDtoSchema.safeParse(noCaps).success).toBe(false);
      // A Sprite DTO never carries either.
      expect(driveEnvDtoSchema.parse(BASE_DTO)).not.toHaveProperty('ownerId');
    });

    it('carries `paused` (Stop, GA wave 3): required on the local variant, absent on a Sprite DTO', () => {
      const { paused: _p, ...noPaused } = localDto;
      expect(driveEnvDtoSchema.safeParse(noPaused).success).toBe(false);
      expect(driveEnvDtoSchema.parse({ ...localDto, paused: true })).toMatchObject({ paused: true });
      expect(driveEnvDtoSchema.parse(BASE_DTO)).not.toHaveProperty('paused');
    });

    it('given a local DTO WITHOUT a serverPolicy, should reject — a settings page cannot render a policy it was not given', () => {
      const { serverPolicy: _s, ...without } = localDto;
      expect(driveEnvDtoSchema.safeParse(without).success).toBe(false);
    });

    it('given a Sprite DTO with a stray serverPolicy, should drop it (a Sprite has none; unknown keys are stripped, not refused)', () => {
      const parsed = driveEnvDtoSchema.parse({ ...BASE_DTO, serverPolicy: { ops: [], checkpoint: false } });
      expect('serverPolicy' in parsed).toBe(false);
    });
  });

  it('exposes the closed substrate set and a schema for it', () => {
    expect([...DRIVE_ENV_SUBSTRATES]).toEqual(['sprite', 'local']);
    expect(driveEnvSubstrateSchema.safeParse('sprite').success).toBe(true);
    expect(driveEnvSubstrateSchema.safeParse('local').success).toBe(true);
    expect(driveEnvSubstrateSchema.safeParse('modal').success).toBe(false);
  });

  it('keeps its substrate set identical to the schema\'s — the contract is a zod-only module for browser clients, so the set is declared twice and must be pinned once', () => {
    expect([...DRIVE_ENV_SUBSTRATES]).toEqual([...SCHEMA_SUBSTRATES]);
  });

  it('LEN-7: the access-level set is declared in the schema (its CHECK) and in the pure core (its decisions) and the two are the same three levels', () => {
    expect([...SCHEMA_ACCESS_LEVELS]).toEqual([...ACCESS_LEVELS]);
    expect([...ACCESS_LEVELS]).toEqual(['files_only', 'ask_me', 'full_access']);
  });

  describe('createDriveEnvRequestSchema', () => {
    it('given just a name, should default substrate to sprite (existing clients are unchanged)', () => {
      expect(createDriveEnvRequestSchema.parse({ name: 'dev' })).toEqual({ name: 'dev', substrate: 'sprite' });
    });

    it("given substrate local WITHOUT a label, should reject (a local env needs the machine's human name)", () => {
      expect(createDriveEnvRequestSchema.safeParse({ name: 'mac', substrate: 'local' }).success).toBe(false);
    });

    it('given substrate local WITH a label, should accept and keep the trimmed label; the level is optional and Ask me when omitted', () => {
      expect(createDriveEnvRequestSchema.parse({ name: 'mac', substrate: 'local', label: '  jono-macstudio ' })).toEqual({ name: 'mac', substrate: 'local', label: 'jono-macstudio' });
      expect(createDriveEnvRequestSchema.parse({ name: 'mac', substrate: 'local', label: 'mac', accessLevel: 'files_only' })).toEqual({ name: 'mac', substrate: 'local', label: 'mac', accessLevel: 'files_only' });
    });

    it('LEN-7: a client no longer sends an op list — a local create carrying serverPolicy is REFUSED, not obeyed or widened', () => {
      const stale = { name: 'mac', substrate: 'local', label: 'mac', serverPolicy: { ops: ['fs_read'], checkpoint: false } };
      expect(createDriveEnvRequestSchema.safeParse(stale).success).toBe(false);
    });

    it('given a level outside the closed set, should reject', () => {
      expect(createDriveEnvRequestSchema.safeParse({ name: 'mac', substrate: 'local', label: 'mac', accessLevel: 'owner' }).success).toBe(false);
    });

    it('given substrate sprite WITH a serverPolicy or a label, should drop them (a Sprite has neither)', () => {
      expect(createDriveEnvRequestSchema.parse({ name: 'dev', substrate: 'sprite', serverPolicy: { ops: ['exec'], checkpoint: false } })).toEqual({ name: 'dev', substrate: 'sprite' });
      expect(createDriveEnvRequestSchema.parse({ name: 'dev', substrate: 'sprite', label: 'x' })).toEqual({ name: 'dev', substrate: 'sprite' });
    });

    it('given an unknown substrate, should reject', () => {
      expect(createDriveEnvRequestSchema.safeParse({ name: 'x', substrate: 'modal' }).success).toBe(false);
    });

    it('given a blank or over-long label for a local env, should reject', () => {
      expect(createDriveEnvRequestSchema.safeParse({ name: 'x', substrate: 'local', label: '   ' }).success).toBe(false);
      expect(createDriveEnvRequestSchema.safeParse({ name: 'x', substrate: 'local', label: 'a'.repeat(200) }).success).toBe(false);
    });
  });

  describe('localEnvEnrollmentIssueSchema — the one-time code on the wire', () => {
    it('should carry the enrollment id, the code, and an ISO expiry; nothing may be blank', () => {
      expect(localEnvEnrollmentIssueSchema.safeParse({ enrollmentId: 'enr_1', code: 'ABCDEFGHJKMNPQRSTVWX', expiresAt: '2026-09-05T10:00:00.000Z' }).success).toBe(true);
      expect(localEnvEnrollmentIssueSchema.safeParse({ enrollmentId: 'enr_1', code: '', expiresAt: '2026-09-05T10:00:00.000Z' }).success).toBe(false);
      expect(localEnvEnrollmentIssueSchema.safeParse({ enrollmentId: 'enr_1', code: 'x', expiresAt: 'tomorrow' }).success).toBe(false);
    });
  });

  describe('driveEnvDtoSchema / status vocabulary', () => {
    it('carries substrate on every DTO', () => {
      expect(driveEnvDtoSchema.parse(BASE_DTO).substrate).toBe('sprite');
      expect(driveEnvDtoSchema.safeParse({ ...BASE_DTO, substrate: undefined }).success).toBe(false);
    });

    it('adds the derived local statuses (connecting|connected|disconnected) alongside the Sprite ones', () => {
      expect([...DRIVE_ENV_STATUSES]).toEqual(['none', 'running', 'stopped', 'connecting', 'connected', 'disconnected']);
      for (const s of DRIVE_ENV_STATUSES) expect(driveEnvStatusSchema.safeParse(s).success).toBe(true);
    });

    it('given a local env, should reject a Sprite-only status, and vice versa (the vocabularies do not mix)', () => {
      expect(driveEnvDtoSchema.safeParse({ ...BASE_DTO, substrate: 'local', status: 'running' }).success).toBe(false);
      expect(driveEnvDtoSchema.safeParse({ ...BASE_DTO, substrate: 'sprite', status: 'connected' }).success).toBe(false);
      expect(driveEnvDtoSchema.safeParse({ ...localDto, status: 'connected' }).success).toBe(true);
    });

    it('given a local env DTO, should carry the label AND whether a machine has enrolled — the fact the UI needs to offer a new code only while none has', () => {
      const dto = driveEnvDtoSchema.parse(localDto);
      expect(dto.substrate).toBe('local');
      if (dto.substrate === 'local') {
        expect(dto.label).toBe('mac');
        expect(dto.enrolled).toBe(false);
      }
      expect(driveEnvDtoSchema.safeParse({ ...BASE_DTO, substrate: 'local', status: 'disconnected', enrolled: false }).success).toBe(false);
      expect(driveEnvDtoSchema.safeParse({ ...BASE_DTO, substrate: 'local', status: 'disconnected', label: 'm' }).success).toBe(false);
    });
  });

  describe('patchDriveEnvRequestSchema — five fields, five rules, ONE per request', () => {
    it('given just a name, should accept (the rename, owner-or-admin at the route)', () => {
      expect(patchDriveEnvRequestSchema.parse({ name: ' prod ' })).toEqual({ name: 'prod' });
    });

    it('LEN-11: given just an access level, should accept (owner-only at the route)', () => {
      for (const accessLevel of ['files_only', 'ask_me', 'full_access']) {
        expect(patchDriveEnvRequestSchema.parse({ accessLevel })).toEqual({ accessLevel });
      }
      expect(patchDriveEnvRequestSchema.safeParse({ accessLevel: 'owner' }).success).toBe(false);
    });

    it('LEN-13: given just the per-agent exceptions, should accept a whole list — never Full access, and a page exception names its page', () => {
      const agentExceptions = [{ agent: 'global', level: 'no_access' }, { agent: 'page', pageId: 'page_1', level: 'ask_me' }];
      expect(patchDriveEnvRequestSchema.parse({ agentExceptions })).toEqual({ agentExceptions });
      expect(patchDriveEnvRequestSchema.parse({ agentExceptions: [] })).toEqual({ agentExceptions: [] });
      expect(patchDriveEnvRequestSchema.safeParse({ agentExceptions: [{ agent: 'global', level: 'full_access' }] }).success).toBe(false);
      expect(patchDriveEnvRequestSchema.safeParse({ agentExceptions: [{ agent: 'page', level: 'no_access' }] }).success).toBe(false);
    });

    it('given just paused, should accept and reject a non-boolean (Stop / Resume, GA wave 3)', () => {
      expect(patchDriveEnvRequestSchema.parse({ paused: true })).toEqual({ paused: true });
      expect(patchDriveEnvRequestSchema.parse({ paused: false })).toEqual({ paused: false });
      expect(patchDriveEnvRequestSchema.safeParse({ paused: 'true' }).success).toBe(false);
    });

    it('LEN-7: a body still carrying serverPolicy is REFUSED — the level is the only control, and a stale client is never obeyed', () => {
      expect(patchDriveEnvRequestSchema.safeParse({ serverPolicy: { ops: ['exec'], checkpoint: false } }).success).toBe(false);
    });

    it('given MORE THAN ONE field, should reject — several rules cannot be answered by one status code', () => {
      expect(patchDriveEnvRequestSchema.safeParse({ name: 'prod', accessLevel: 'ask_me' }).success).toBe(false);
      expect(patchDriveEnvRequestSchema.safeParse({ paused: true, name: 'x' }).success).toBe(false);
      expect(patchDriveEnvRequestSchema.safeParse({ paused: true, accessLevel: 'ask_me' }).success).toBe(false);
      expect(patchDriveEnvRequestSchema.safeParse({ accessLevel: 'ask_me', agentExceptions: [] }).success).toBe(false);
      expect(patchDriveEnvRequestSchema.safeParse({ accessLevel: 'ask_me', visibleToGlobalAssistant: true }).success).toBe(false);
    });

    it('given NEITHER field, should reject', () => {
      expect(patchDriveEnvRequestSchema.safeParse({}).success).toBe(false);
    });
  });
});

describe('driveEnvApprovalDtoSchema (GA wave 3) — a mirrored approval carries revokePending', () => {
  it('requires revokePending alongside the two revoke timestamps', () => {
    const base = { id: 'ch_1', envId: 'e', driveId: null, envName: null, envLabel: null, userId: 'u', op: 'exec', summary: 's', scope: '30d', origin: 'click', createdAt: '2026-09-09T12:00:00.000Z', expiresAt: null, revokedAt: null, revokeAcknowledgedAt: null };
    expect(driveEnvApprovalDtoSchema.safeParse(base).success).toBe(false);
    expect(driveEnvApprovalDtoSchema.parse({ ...base, revokePending: true })).toMatchObject({ revokePending: true });
  });

  it('LEN-3: accepts the chat scope — an answer remembered for one chat — and still never `once`', () => {
    const base = { id: 'ch_1', envId: 'e', driveId: null, envName: null, envLabel: null, userId: 'u', op: 'exec', summary: 's', origin: 'click', createdAt: '2026-09-09T12:00:00.000Z', expiresAt: null, revokedAt: null, revokeAcknowledgedAt: null, revokePending: false };
    expect(driveEnvApprovalDtoSchema.safeParse({ ...base, scope: 'chat' }).success).toBe(true);
    expect(driveEnvApprovalDtoSchema.safeParse({ ...base, scope: 'once' }).success).toBe(false);
  });

  it('LEN-36: carries its origin — click, or found on the computer — and nothing else', () => {
    const base = { id: 'ch_1', envId: 'e', driveId: null, envName: null, envLabel: null, userId: null, op: 'exec', summary: 's', scope: 'until_revoked', createdAt: '2026-09-09T12:00:00.000Z', expiresAt: null, revokedAt: null, revokeAcknowledgedAt: null, revokePending: false };
    expect(driveEnvApprovalDtoSchema.safeParse({ ...base, origin: 'computer' }).success).toBe(true);
    expect(driveEnvApprovalDtoSchema.safeParse({ ...base, origin: 'server' }).success).toBe(false);
    expect(driveEnvApprovalDtoSchema.safeParse(base).success).toBe(false);
  });
});
