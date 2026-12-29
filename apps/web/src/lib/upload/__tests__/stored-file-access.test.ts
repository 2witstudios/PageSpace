import { beforeEach, describe, expect, it, vi } from 'vitest';

/** What each table answers, by the name the mocked schema gives it. */
const rows: Record<string, unknown[]> = {};
const asked = vi.fn();
vi.mock('@pagespace/db/schema/storage', () => ({ files: { table: 'files' }, filePages: { table: 'filePages' } }));
vi.mock('@/lib/auth/request-actor', () => ({ actorFromAuth: ({ userId }: { userId: string }) => ({ userId }) }));
vi.mock('@pagespace/db/schema/core', () => ({ pages: { table: 'pages' } }));
vi.mock('@pagespace/db/operators', () => ({
  and: (...conditions: unknown[]) => conditions, eq: (column: unknown, value: unknown) => [column, value], inArray: vi.fn(),
}));
vi.mock('@pagespace/db/db', () => ({
  db: {
    select: () => ({
      from: ({ table }: { table: string }) => ({
        where: (condition: unknown) => {
          asked(table, condition);
          return { limit: async () => rows[table] ?? [] };
        },
      }),
    }),
  },
}));
const canUserAccessFile = vi.fn();
vi.mock('@pagespace/lib/permissions/file-access', () => ({ canUserAccessFile: (...a: unknown[]) => canUserAccessFile(...a) }));
const isLimitedToDrives = vi.fn();
vi.mock('@/lib/auth/account-level-read', () => ({ isLimitedToDrives: (...a: unknown[]) => isLimitedToDrives(...a) }));
const getPrincipalBatchPagePermissions = vi.fn();
vi.mock('@/lib/auth/principal-permissions', () => ({
  getPrincipalBatchPagePermissions: (...a: unknown[]) => getPrincipalBatchPagePermissions(...a),
}));

import type { AuthResult } from '@/lib/auth';
import { canAttachStoredFiles, canReuseDriveFile } from '../stored-file-access';

beforeEach(() => {
  vi.clearAllMocks();
  for (const table of Object.keys(rows)) delete rows[table];
  canUserAccessFile.mockResolvedValue(true);
  isLimitedToDrives.mockReturnValue(false);
  getPrincipalBatchPagePermissions.mockResolvedValue(new Map());
});

describe('canAttachStoredFiles', () => {
  const auth = { userId: 'user-1', tokenType: 'session' } as AuthResult;
  const actor = expect.objectContaining({ userId: 'user-1' });
  beforeEach(() => {
    rows.files = [{ id: 'file-a', driveId: 'drive-1' }, { id: 'file-b', driveId: null }];
  });

  it('allows files the sender can open, naming one twice included', async () => {
    expect(await canAttachStoredFiles(auth, 'channel-1', ['file-a', 'file-b', 'file-a'])).toBe(true);
    expect(canUserAccessFile).toHaveBeenCalledWith(actor, 'file-a', 'drive-1');
    expect(canUserAccessFile).toHaveBeenCalledWith(actor, 'file-b', null);
  });

  it('refuses the lot when one of them is not theirs to open', async () => {
    canUserAccessFile.mockImplementation(async (_actor, id) => id === 'file-a');
    expect(await canAttachStoredFiles(auth, 'channel-1', ['file-a', 'file-b'])).toBe(false);
  });

  it('allows a file uploaded to this channel, wherever its bytes were stored first', async () => {
    canUserAccessFile.mockResolvedValue(false);
    rows.filePages = [{ fileId: 'file-a' }];
    expect(await canAttachStoredFiles(auth, 'channel-1', ['file-a', 'file-b'])).toBe(false);
    rows.filePages = [{ fileId: 'file-a' }, { fileId: 'file-b' }];
    expect(await canAttachStoredFiles(auth, 'channel-1', ['file-a', 'file-b'])).toBe(true);
  });

  it('refuses a file that does not exist', async () => {
    rows.files = [{ id: 'file-a', driveId: 'drive-1' }];
    expect(await canAttachStoredFiles(auth, 'channel-1', ['file-a', 'file-b'])).toBe(false);
  });

  it('asks nothing for a message without files', async () => {
    expect(await canAttachStoredFiles(auth, 'channel-1', [])).toBe(true);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('canReuseDriveFile', () => {
  const auth = { userId: 'user-1', tokenType: 'session' } as AuthResult;
  const HASH = 'a'.repeat(64);
  const visible = (id: string, canView: boolean) => new Map([[id, { canView, canEdit: false, canShare: false, canDelete: false }]]);

  it('is refused when no one the caller knows of stored it', async () => {
    rows.files = [{ createdBy: 'someone-else' }];
    expect(await canReuseDriveFile(auth, HASH, 'drive-1')).toBe(false);
  });

  it('is allowed for a file the caller stored', async () => {
    rows.files = [{ createdBy: 'user-1' }];
    expect(await canReuseDriveFile(auth, HASH, 'drive-1')).toBe(true);
  });

  it('follows whether the caller can see a page that shows it', async () => {
    rows.pages = [{ id: 'page-1' }];
    getPrincipalBatchPagePermissions.mockResolvedValue(visible('page-1', false));
    expect(await canReuseDriveFile(auth, HASH, 'drive-1')).toBe(false);
    getPrincipalBatchPagePermissions.mockResolvedValue(visible('page-1', true));
    expect(await canReuseDriveFile(auth, HASH, 'drive-1')).toBe(true);
  });

  it('looks only at pages of the drive that are not in the trash', async () => {
    const { pages } = await import('@pagespace/db/schema/core');
    await canReuseDriveFile(auth, HASH, 'drive-1');
    const condition = asked.mock.calls.find(([table]) => table === 'pages')?.[1] as unknown[];
    expect(condition).toContainEqual([pages.isTrashed, false]);
    expect(condition).toContainEqual([pages.driveId, 'drive-1']);
  });

  it("does not count what its owner stored for a credential limited to some drives", async () => {
    isLimitedToDrives.mockReturnValue(true);
    rows.files = [{ createdBy: 'user-1' }];
    expect(await canReuseDriveFile(auth, HASH, 'drive-1')).toBe(false);
    rows.pages = [{ id: 'page-1' }];
    getPrincipalBatchPagePermissions.mockResolvedValue(visible('page-1', true));
    expect(await canReuseDriveFile(auth, HASH, 'drive-1')).toBe(true);
  });
});
