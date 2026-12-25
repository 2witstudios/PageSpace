import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock database - only mock what's actually used in tests
// Org sign-in policy (SEC-2/3) admits every actor here; tests that exercise a refusal override it.
vi.mock('@pagespace/lib/permissions/actor-authentication', () => ({
  checkActorResourceAuthentication: vi.fn(async () => ({ allowed: true })),
  checkActorDriveAuthentication: vi.fn(async () => ({ allowed: true })),
  filterDrivesForActor: vi.fn(async (_actor: unknown, ids: readonly string[]) => new Set(ids)),
  filterResourcesForActor: vi.fn(async (_actor: unknown, ids: readonly string[]) => new Set(ids)),
  explainOrgAuthenticationDenial: vi.fn(async () => null),
}));
vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      drives: { findFirst: vi.fn() },
    },
    select: vi.fn(),
    selectDistinct: vi.fn(),
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  ne: vi.fn(),
  isNotNull: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  drives: { id: 'id', ownerId: 'ownerId' },
  pages: { id: 'id', driveId: 'driveId' },
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    ai: {
      child: vi.fn(() => ({
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      })),
    },
  },
  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));

vi.mock('@/lib/websocket', () => ({
  broadcastDriveEvent: vi.fn(),
  createDriveEventPayload: vi.fn(),
}));

vi.mock('@/lib/logging/mask', () => ({
  maskIdentifier: vi.fn((id) => `***${id?.slice(-4) || ''}`),
}));

vi.mock('@pagespace/lib/services/drive-agent-service', () => ({
  listAgentDrives: vi.fn(),
}));
// Stub drive-service so the create-drive tool's allocatePublishSubdomain call
// doesn't pull drive-service's transitive DB-schema imports into this test.
vi.mock('@pagespace/lib/services/drive-service', () => ({
  getDriveAccessWithDrive: vi.fn(),
  getDriveById: vi.fn(),
  isValidDriveHomePage: vi.fn(),
  updateDrive: vi.fn(),
  listAccessibleDrives: vi.fn().mockResolvedValue([]),
  createDrive: vi.fn(async (_userId: string, input: { name: string; drivePrompt?: string | null }) => ({
    id: 'drive-new', name: input.name, slug: 'test-drive', drivePrompt: input.drivePrompt ?? null, orgId: null,
  })),
}));
vi.mock('@pagespace/lib/services/org-drive-service', () => ({ createOrgDrive: vi.fn() }));
vi.mock('@pagespace/lib/services/org-drive-service-deps', () => ({ orgDriveServiceDeps: { production: true } }));

vi.mock('@pagespace/lib/services/drive-member-service', () => ({
  getDriveRecipientUserIds: vi.fn().mockResolvedValue([]),
}));

vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  logDriveActivity: vi.fn(),
  getActorInfo: vi.fn().mockResolvedValue({ actorType: 'user' }),
}));

vi.mock('../actor-permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actor-permissions')>();
  return {
    ...actual,
    canActorManageDrive: vi.fn().mockResolvedValue(true),
    resolveActingAgentId: vi.fn().mockResolvedValue(undefined),
    // Their token and Imago ceilings are covered in actor-permissions.test.ts; here they only pass drives through.
    filterAgentDriveIdsByActorReach: vi.fn(async (_context: unknown, driveIds: string[]) => driveIds),
    filterDriveIdsByAppTokenScope: vi.fn(async (_context: unknown, driveIds: string[]) => driveIds),
    filterDriveIdsForActor: vi.fn(async (_context: unknown, driveIds: string[]) => driveIds),
    drivesOfActingAgent: vi.fn(async (_context: unknown, driveIds: string[]) => driveIds),
  };
});

vi.mock('@pagespace/lib/permissions/drive-relationship-loader', () => import('@/lib/auth/__tests__/lead-authority-fake'));
vi.mock('@/lib/canvas/publish-page', () => ({
  syncPublishedHomeRoot: vi.fn().mockResolvedValue(undefined),
}));

import { driveTools } from '../drive-tools';
import { db } from '@pagespace/db/db';
import { listAgentDrives } from '@pagespace/lib/services/drive-agent-service';
import { getDriveById, isValidDriveHomePage, updateDrive, listAccessibleDrives } from '@pagespace/lib/services/drive-service';
import { syncPublishedHomeRoot } from '@/lib/canvas/publish-page';
import { resolveActingAgentId } from '../actor-permissions';
import type { ToolExecutionContext } from '../../core/types';
import { LEAD_ACTION_CASES, LEAD_ACTION_DRIVES, leadAuthority } from '@/lib/auth/__tests__/lead-authority-fake';
import { createDrive } from '@pagespace/lib/services/drive-service';
import { createOrgDrive } from '@pagespace/lib/services/org-drive-service';
import { orgDriveServiceDeps } from '@pagespace/lib/services/org-drive-service-deps';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockDb = vi.mocked(db);

describe('drive-tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('list_drives', () => {
    it('has correct tool definition', () => {
      expect(typeof driveTools.list_drives).toBe('object');
      expect(typeof driveTools.list_drives.description).toBe('string');
      expect(driveTools.list_drives.description).toContain('drive');
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      await expect(
        driveTools.list_drives.execute!({}, context)
      ).rejects.toThrow('User authentication required');
    });

    it('scopes to the agent\'s drives when called by a page-agent', async () => {
      vi.mocked(resolveActingAgentId).mockResolvedValueOnce('agent_1');
      vi.mocked(listAgentDrives).mockResolvedValue([
        { driveId: 'd1', driveName: 'Home', driveSlug: 'home', role: 'ADMIN', customRoleId: null, isHome: true, includeContext: false },
        { driveId: 'd2', driveName: 'Hub', driveSlug: 'hub', role: 'MEMBER', customRoleId: null, isHome: false, includeContext: false },
      ]);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: {
          userId: 'user_1', accessActor: credentialActor('user_1', null),
          chatSource: { type: 'page' as const, agentPageId: 'agent_1' },
        } as ToolExecutionContext,
      };

      const result = await driveTools.list_drives.execute!({}, context) as {
        drives: Array<{ id: string; slug: string; title: string }>;
      };

      expect(listAgentDrives).toHaveBeenCalledWith('agent_1');
      expect(result.drives.map((d) => d.id)).toEqual(['d1', 'd2']);
      // The user-scoped DB query path must not be used for an agent actor.
      expect(mockDb.query.drives.findFirst).not.toHaveBeenCalled();
    });

    it('falls back to the user-scoped drive list for an agent with userScopedAccess', async () => {
      // resolveActingAgentId resolves to undefined when the agent has opted into
      // user-scoped reach, so the tool falls through to the user-scoped path.
      vi.mocked(resolveActingAgentId).mockResolvedValueOnce(undefined);
      vi.mocked(listAccessibleDrives).mockResolvedValueOnce([
        { id: 'du1', name: 'User Drive', slug: 'user-drive' } as never,
      ]);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: {
          userId: 'user_1', accessActor: credentialActor('user_1', null),
          chatSource: { type: 'page' as const, agentPageId: 'agent_1' },
        } as ToolExecutionContext,
      };

      const result = await driveTools.list_drives.execute!({}, context) as {
        drives: Array<{ id: string; slug: string; title: string }>;
      };

      expect(listAccessibleDrives).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user_1' }));
      // The membership-scoped agent path must not be used.
      expect(listAgentDrives).not.toHaveBeenCalled();
      expect(result.drives.map((d) => d.id)).toEqual(['du1']);
    });
  });

  describe('create_drive', () => {
    it('has correct tool definition', () => {
      expect(typeof driveTools.create_drive).toBe('object');
      expect(typeof driveTools.create_drive.description).toBe('string');
      expect(driveTools.create_drive.description).toContain('Create');
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      await expect(
        driveTools.create_drive.execute!(
          { name: 'Test Drive' },
          context
        )
      ).rejects.toThrow('User authentication required');
    });

    it('throws on empty name', async () => {
      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        driveTools.create_drive.execute!({ name: '' }, context)
      ).rejects.toThrow('Drive name is required');
    });

    it('throws when trying to create Personal drive', async () => {
      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        driveTools.create_drive.execute!({ name: 'Personal' }, context)
      ).rejects.toThrow('Cannot create a drive with that name');
    });

    it('blocks a page-agent without user-scoped access from creating a drive', async () => {
      vi.mocked(resolveActingAgentId).mockResolvedValue('agent_1');

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: {
          userId: 'user_1', accessActor: credentialActor('user_1', null),
          chatSource: { type: 'page' as const, agentPageId: 'agent_1' },
        } as ToolExecutionContext,
      };

      await expect(
        driveTools.create_drive.execute!({ name: 'Test Drive' }, context)
      ).rejects.toThrow('cannot create new drives');
    });

    it('lets a page-agent with user-scoped access past the membership gate', async () => {
      // resolveActingAgentId resolves to undefined once the agent has opted
      // into user-scoped reach, so the create_drive gate lets the call through.
      vi.mocked(resolveActingAgentId).mockResolvedValue(undefined);

      const context = {
        toolCallId: '1',
        messages: [],
        experimental_context: {
          userId: 'user_1', accessActor: credentialActor('user_1', null),
          chatSource: { type: 'page' as const, agentPageId: 'agent_1' },
        } as ToolExecutionContext,
      };

      // Empty name still fails downstream validation, proving the agent gate
      // let this request through rather than blocking it earlier.
      await expect(
        driveTools.create_drive.execute!({ name: '' }, context)
      ).rejects.toThrow('Drive name is required');
    });

    // create_page parks the agent in the drive it wrote to; create_drive must do
    // the same, or a "make me a workspace and put these pages in it" turn either
    // throws ("no workspace is currently in view") from the dashboard or, worse,
    // quietly fills whichever workspace the user happened to be standing in.
    it('parks the agent in the workspace it just created', async () => {
      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      const result = await driveTools.create_drive.execute!({ name: 'Test Drive' }, context) as
        { success: boolean };

      expect(result.success).toBe(true);
      expect(context.experimental_context.currentWorkingDrive).toEqual({
        id: 'drive-new',
        name: 'Test Drive',
      });
    });

    it('DRV-3 (partial) with an orgId the workspace is created org-owned through createOrgDrive (the server decides who may), with its context; without one it is personal', async () => {
      vi.mocked(createOrgDrive).mockResolvedValueOnce({ ok: true, drive: { id: 'drive-org', name: 'Engineering', slug: 'engineering', orgId: 'org_nw' } as never });
      const context = { toolCallId: '1', messages: [], experimental_context: { userId: 'user-123', accessActor: credentialActor('user-123', null) } as ToolExecutionContext };

      const result = await driveTools.create_drive.execute!({ name: 'Engineering', orgId: 'org_nw', context: 'We ship weekly' }, context) as { success: boolean };
      expect(result.success).toBe(true);
      expect(createOrgDrive).toHaveBeenCalledWith('user-123', expect.objectContaining({ name: 'Engineering', orgId: 'org_nw', drivePrompt: 'We ship weekly' }), orgDriveServiceDeps);
      expect(createDrive).not.toHaveBeenCalled();

      vi.mocked(createOrgDrive).mockResolvedValueOnce({ ok: false, code: 'NOT_ORG_MEMBER', status: 403, message: 'You must be a member of the organization to create a drive in it.' });
      await expect(driveTools.create_drive.execute!({ name: 'Engineering', orgId: 'org_other' }, context)).rejects.toThrow('You must be a member of the organization');

      await driveTools.create_drive.execute!({ name: 'Notes' }, context);
      expect(createDrive).toHaveBeenCalledWith('user-123', expect.objectContaining({ name: 'Notes' }));
    });

    it('does not block a plain user (non-agent) call at the agent gate', async () => {
      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      // Empty name still fails downstream validation, proving the plain-user
      // call passed the agent gate (resolveActingAgentId resolves to
      // undefined — there's no agentPageId to resolve) rather than being
      // blocked by it.
      await expect(
        driveTools.create_drive.execute!({ name: '' }, context)
      ).rejects.toThrow('Drive name is required');
    });
  });

  describe('rename_drive', () => {
    it('has correct tool definition', () => {
      expect(typeof driveTools.rename_drive).toBe('object');
      expect(typeof driveTools.rename_drive.description).toBe('string');
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      await expect(
        driveTools.rename_drive.execute!(
          { currentName: 'Old Name', driveId: 'drive-1', name: 'New Name' },
          context
        )
      ).rejects.toThrow('User authentication required');
    });

    it('throws error when drive not found', async () => {
      mockDb.query.drives.findFirst = vi.fn().mockResolvedValue(null);

      const context = {
        toolCallId: '1', messages: [],
        experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
      };

      await expect(
        driveTools.rename_drive.execute!(
          { currentName: 'My Drive', driveId: 'non-existent', name: 'New Name' },
          context
        )
      ).rejects.toThrow('Drive not found or you do not have permission to rename it');
    });
  });

  describe('set_home_page', () => {
    const authedContext = {
      toolCallId: '1',
      messages: [],
      experimental_context: { userId: 'user-1' , accessActor: credentialActor('user-1', null)} as ToolExecutionContext,
    };

    it('has correct tool definition', () => {
      expect(typeof driveTools.set_home_page).toBe('object');
      expect(typeof driveTools.set_home_page.description).toBe('string');
      expect(driveTools.set_home_page.description).toContain('home');
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      await expect(
        driveTools.set_home_page.execute!({ driveId: 'drive-1', pageId: 'page-1' }, context)
      ).rejects.toThrow('User authentication required');
    });

    it('fires syncPublishedHomeRoot (fire-and-forget) after setting the home page', async () => {
      vi.mocked(getDriveById).mockResolvedValue({
        id: 'drive-1', name: 'My Drive', homePageId: null,
      } as Awaited<ReturnType<typeof getDriveById>>);
      vi.mocked(isValidDriveHomePage).mockResolvedValue(true);
      vi.mocked(updateDrive).mockResolvedValue({
        id: 'drive-1', name: 'My Drive', homePageId: 'page-1',
      } as Awaited<ReturnType<typeof updateDrive>>);

      await driveTools.set_home_page.execute!(
        { driveId: 'drive-1', pageId: 'page-1' },
        authedContext,
      );

      expect(syncPublishedHomeRoot).toHaveBeenCalledWith('drive-1');
    });

    it('fires syncPublishedHomeRoot when clearing the home page', async () => {
      vi.mocked(getDriveById).mockResolvedValue({
        id: 'drive-1', name: 'My Drive', homePageId: 'page-1',
      } as Awaited<ReturnType<typeof getDriveById>>);
      vi.mocked(updateDrive).mockResolvedValue({
        id: 'drive-1', name: 'My Drive', homePageId: null,
      } as Awaited<ReturnType<typeof updateDrive>>);

      await driveTools.set_home_page.execute!(
        { driveId: 'drive-1', pageId: null },
        authedContext,
      );

      expect(syncPublishedHomeRoot).toHaveBeenCalledWith('drive-1');
    });
  });
});

// ============================================================================
// Home Drive Guards
// ============================================================================

describe('create_drive — Home name reservation', () => {
  const context = {
    toolCallId: '1', messages: [],
    experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['Home', 'home', 'HOME', '  home  '])(
    'throws for reserved name %j',
    async (name) => {
      await expect(
        driveTools.create_drive.execute!({ name }, context)
      ).rejects.toThrow();
    }
  );
});

describe('rename_drive — Home drive guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws when renaming a Home drive', async () => {
    mockDb.query.drives.findFirst = vi.fn().mockResolvedValue({
      id: 'home-drive',
      name: 'Home',
      slug: 'home',
      ownerId: 'user-123',
      kind: 'HOME',
      isTrashed: false,
    });

    const context = {
      toolCallId: '1', messages: [],
      experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
    };

    await expect(
      driveTools.rename_drive.execute!(
        { currentName: 'Home', driveId: 'home-drive', name: 'My Space' },
        context
      )
    ).rejects.toThrow();
  });

  it('throws when renaming any drive to a reserved name', async () => {
    const context = {
      toolCallId: '1', messages: [],
      experimental_context: { userId: 'user-123' , accessActor: credentialActor('user-123', null)} as ToolExecutionContext,
    };

    for (const reservedName of ['Home', 'home', 'Personal', 'personal']) {
      mockDb.query.drives.findFirst = vi.fn().mockResolvedValue(null);
      await expect(
        driveTools.rename_drive.execute!(
          { currentName: 'Work', driveId: 'drive-1', name: reservedName },
          context
        )
      ).rejects.toThrow();
    }
  });
});

describe('rename_drive: lead authority (point-guard ruling on #2689)', () => {
  const update = vi.fn(() => ({
    set: () => ({ where: () => ({ returning: async () => [{ id: 'drive-1', name: 'Renamed', slug: 'renamed' }] }) }),
  }));

  beforeEach(() => {
    vi.clearAllMocks();
    leadAuthority.reset();
    (mockDb as unknown as { update: typeof update }).update = update;
  });

  it.each(LEAD_ACTION_CASES)('ORG-4 (partial) $who: allowed=$allowed, audited=$audited', async ({ userId, orgRole, drive, allowed, audited }) => {
    if (orgRole) leadAuthority.orgRoles.set(userId, orgRole);
    mockDb.query.drives.findFirst = vi.fn().mockResolvedValue({ id: 'drive-1', name: 'Finance', slug: 'finance', kind: 'STANDARD', isTrashed: false, ...LEAD_ACTION_DRIVES[drive] });
    const context = { toolCallId: '1', messages: [], experimental_context: { userId, accessActor: credentialActor(userId, null) } as ToolExecutionContext };

    const run = driveTools.rename_drive.execute!({ currentName: 'Finance', driveId: 'drive-1', name: 'Renamed' }, context);

    if (allowed) await expect(run).resolves.toBeTruthy();
    else await expect(run).rejects.toThrow('Drive not found or you do not have permission to rename it');
    expect(update.mock.calls.length > 0).toBe(allowed);
    expect(leadAuthority.audited).toEqual(audited ? [expect.objectContaining({ userId, driveId: 'drive-1', action: 'rename' })] : []);
  });
});
