/**
 * Permanent drive delete.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockFindDrive,
  mockDeleteWhere,
  mockAuthenticate,
  mockGetRecipients,
  mockBroadcast,
  mockAuditRequest,
  mockDeleteConversationsForDrive,
  mockMintDriveAvatarToken,
  mockCallDriveAvatarStorage,
  mockPurgeDriveSites,
  mockDeleteDriveTrashHold,
} = vi.hoisted(() => ({
  mockPurgeDriveSites: vi.fn(),
  mockDeleteDriveTrashHold: vi.fn(),
  mockMintDriveAvatarToken: vi.fn(),
  mockCallDriveAvatarStorage: vi.fn(),
  mockFindDrive: vi.fn(),
  mockDeleteWhere: vi.fn(),
  mockAuthenticate: vi.fn(),
  mockGetRecipients: vi.fn(),
  mockBroadcast: vi.fn(),
  mockAuditRequest: vi.fn(),
  mockDeleteConversationsForDrive: vi.fn(),
}));

// The delete now runs in a transaction, because the drive's chat history has
// to go with it and the two must not be able to half-happen. `transaction`
// hands the callback a tx with the same `delete` chain the route used before.
vi.mock('@pagespace/db/db', () => ({
  db: {
    query: { drives: { findFirst: (...args: unknown[]) => mockFindDrive(...args) } },
    delete: () => ({ where: (...args: unknown[]) => mockDeleteWhere(...args) }),
    transaction: (fn: (tx: unknown) => unknown) => fn({
      delete: () => ({ where: (...args: unknown[]) => mockDeleteWhere(...args) }),
    }),
  },
}));
// A collaborator with its own live-DB coverage — see
// `apps/web/src/lib/repositories/__tests__/chat-mutation-matrix.integration.test.ts`.
vi.mock('@pagespace/lib/repositories/conversation-cleanup', () => ({
  deleteConversationsForDrive: (...args: unknown[]) => mockDeleteConversationsForDrive(...args),
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((...args: unknown[]) => ({ eq: args })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
}));
vi.mock('@pagespace/db/schema/core', () => ({ drives: {} }));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: (...args: unknown[]) => mockAuthenticate(...args),
  isAuthError: (value: unknown) => typeof value === 'object' && value !== null && 'error' in value,
}));
vi.mock('@pagespace/lib/services/drive-guards', () => ({
  isHomeDrive: vi.fn(() => false),
  homeDriveActionError: vi.fn(() => 'nope'),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: (...args: unknown[]) => mockAuditRequest(...args) }));
vi.mock('@/lib/websocket', () => ({
  broadcastDriveEvent: (...args: unknown[]) => mockBroadcast(...args),
  createDriveEventPayload: vi.fn((...args: unknown[]) => args),
}));
vi.mock('@pagespace/lib/services/drive-member-service', () => ({
  getDriveRecipientUserIds: (...args: unknown[]) => mockGetRecipients(...args),
}));
vi.mock('@pagespace/lib/permissions/drive-relationship-loader', () => import('@/lib/auth/__tests__/lead-authority-fake'));
vi.mock('@/lib/drives/drive-avatar-storage', () => ({
  mintDriveAvatarToken: (...args: unknown[]) => mockMintDriveAvatarToken(...args),
  callDriveAvatarStorage: (...args: unknown[]) => mockCallDriveAvatarStorage(...args),
}));
// Covered on real Postgres in lib/canvas/__tests__/remove-published-files.integration.test.ts.
vi.mock('@pagespace/lib/repositories/still-published', () => ({ lockUnpublishedDrives: vi.fn(), DriveStillPublishedError: class extends Error {} }));
vi.mock('@/lib/drives/drive-trash-sites', () => ({
  purgeDriveSites: (...args: unknown[]) => mockPurgeDriveSites(...args),
  deleteDriveTrashHold: (...args: unknown[]) => mockDeleteDriveTrashHold(...args),
}));
vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), { status: init?.status ?? 200 }),
  },
}));

import { DELETE } from '../route';
import { LEAD_ACTION_CASES, LEAD_ACTION_DRIVES, leadAuthority } from '@/lib/auth/__tests__/lead-authority-fake';

function makeRequest(): Request {
  return new Request('http://localhost:3000/api/trash/drives/drive-1', { method: 'DELETE' });
}

const context = { params: Promise.resolve({ driveId: 'drive-1' }) };

beforeEach(() => {
  vi.clearAllMocks();
  mockAuthenticate.mockResolvedValue({ userId: 'user-1' });
  mockFindDrive.mockResolvedValue({ id: 'drive-1', name: 'Work', slug: 'work', isTrashed: true, ownerId: 'user-1' });
  mockGetRecipients.mockResolvedValue(['user-1']);
  mockBroadcast.mockResolvedValue(undefined);
  mockDeleteWhere.mockResolvedValue(undefined);
  mockDeleteConversationsForDrive.mockResolvedValue({ conversations: 0, messages: 0 });
  mockMintDriveAvatarToken.mockResolvedValue('drive-token');
  mockCallDriveAvatarStorage.mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
  mockPurgeDriveSites.mockResolvedValue(undefined);
  mockDeleteDriveTrashHold.mockResolvedValue(undefined);
});

describe('DELETE /api/trash/drives/[driveId]: published sites', () => {
  it('clears the drive\'s published and parked site objects while its rows still name them, then drops its holds with the drive', async () => {
    expect((await DELETE(makeRequest(), context)).status).toBe(200);

    expect(mockPurgeDriveSites).toHaveBeenCalledWith('drive-1');
    expect(mockPurgeDriveSites.mock.invocationCallOrder[0]).toBeLessThan(mockDeleteWhere.mock.invocationCallOrder[0]);
    // In the same transaction as the drive delete: content_site_holds has no foreign key to cascade.
    expect(mockDeleteDriveTrashHold).toHaveBeenCalledWith('drive-1', expect.anything());
  });

  it('refuses the delete when the site objects could not be cleared, so a parked copy is never orphaned', async () => {
    mockPurgeDriveSites.mockRejectedValueOnce(new Error('bucket down'));

    expect((await DELETE(makeRequest(), context)).status).toBe(500);
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockDeleteDriveTrashHold).not.toHaveBeenCalled();
  });

  it('touches no storage for a requester without lead authority', async () => {
    mockFindDrive.mockResolvedValue({ id: 'drive-1', name: 'Work', slug: 'work', isTrashed: true, ownerId: 'someone-else' });
    expect((await DELETE(makeRequest(), context)).status).toBe(404);
    expect(mockPurgeDriveSites).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/trash/drives/[driveId]', () => {
  it('given an authenticated owner deleting a trashed drive, should permanently delete it and broadcast', async () => {
    const response = await DELETE(makeRequest(), context);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ success: true });
    expect(mockDeleteWhere).toHaveBeenCalledTimes(1);
    // The drive's chat history goes with it, and goes FIRST: `pages.driveId`
    // cascades, so after the drive row is gone nothing can find the
    // page-scoped conversations any more. Before this, permanently deleting a
    // drive left its whole chat history behind.
    expect(mockDeleteConversationsForDrive).toHaveBeenCalledWith(expect.anything(), 'drive-1');
    expect(mockDeleteConversationsForDrive.mock.invocationCallOrder[0])
      .toBeLessThan(mockDeleteWhere.mock.invocationCallOrder[0]);
    expect(mockBroadcast).toHaveBeenCalledTimes(1);
    expect(mockAuditRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventType: 'data.delete', userId: 'user-1', resourceType: 'drive', resourceId: 'drive-1' }),
    );
  });

  it('given a drive with an avatar, should empty its avatar folder once the drive is gone', async () => {
    mockFindDrive.mockResolvedValue({ id: 'drive-1', name: 'Work', slug: 'work', isTrashed: true, ownerId: 'user-1', avatarUrl: '/api/drives/drive-1/avatar/avatar-a1.png' });
    expect((await DELETE(makeRequest(), context)).status).toBe(200);
    expect(mockCallDriveAvatarStorage).toHaveBeenCalledWith('drive-1', 'drive-token', { method: 'DELETE' });
    expect(mockDeleteWhere.mock.invocationCallOrder[0]).toBeLessThan(mockCallDriveAvatarStorage.mock.invocationCallOrder[0]);
  });

  it('given a drive with no avatar set, should still empty its avatar folder (a failed cleanup may have left files)', async () => {
    mockFindDrive.mockResolvedValue({ id: 'drive-1', name: 'Work', slug: 'work', isTrashed: true, ownerId: 'user-1', avatarUrl: null });
    expect((await DELETE(makeRequest(), context)).status).toBe(200);
    expect(mockCallDriveAvatarStorage).toHaveBeenCalledWith('drive-1', 'drive-token', { method: 'DELETE' });
  });

  it('given no avatar token can be minted, should still delete the drive and touch no storage', async () => {
    mockFindDrive.mockResolvedValue({ id: 'drive-1', name: 'Work', slug: 'work', isTrashed: true, ownerId: 'user-1', avatarUrl: null });
    mockMintDriveAvatarToken.mockRejectedValueOnce(new Error('not a drive admin'));
    expect((await DELETE(makeRequest(), context)).status).toBe(200);
    expect(mockCallDriveAvatarStorage).not.toHaveBeenCalled();
  });

  it('given storage that cannot remove the avatar folder, should still report the drive deleted', async () => {
    mockFindDrive.mockResolvedValue({ id: 'drive-1', name: 'Work', slug: 'work', isTrashed: true, ownerId: 'user-1', avatarUrl: '/api/drives/drive-1/avatar/avatar-a1.png' });
    mockCallDriveAvatarStorage.mockRejectedValue(new Error('processor down'));
    expect((await DELETE(makeRequest(), context)).status).toBe(200);
  });

  it('given the drive is not owned by the requester, should return 404 and never delete', async () => {
    mockFindDrive.mockResolvedValue(undefined);

    const response = await DELETE(makeRequest(), context);

    expect(response.status).toBe(404);
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('given the drive is not in the trash, should reject with 400 and never delete', async () => {
    mockFindDrive.mockResolvedValue({ id: 'drive-1', isTrashed: false, ownerId: 'user-1' });

    const response = await DELETE(makeRequest(), context);

    expect(response.status).toBe(400);
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });

  it('permanent deletion stays lead-only: anyone but drives.ownerId (an org Owner or Admin included) gets 404 and nothing is deleted', async () => {
    mockFindDrive.mockResolvedValue({ id: 'drive-1', name: 'Finance', slug: 'finance', isTrashed: true, ownerId: 'lena', orgId: 'org-1', orgVisibility: 'PRIVATE' });

    const response = await DELETE(makeRequest(), context);

    expect(response.status).toBe(404);
    expect(mockDeleteWhere).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/trash/drives/[driveId]: lead authority (point-guard ruling on #2689)', () => {
  beforeEach(() => {
    leadAuthority.reset();
  });

  it.each(LEAD_ACTION_CASES)('ORG-4 (partial) $who: allowed=$allowed, audited=$audited', async ({ userId, orgRole, drive, allowed, audited }) => {
    mockAuthenticate.mockResolvedValue({ userId });
    if (orgRole) leadAuthority.orgRoles.set(userId, orgRole);
    mockFindDrive.mockResolvedValue({ id: 'drive-1', name: 'Finance', slug: 'finance', isTrashed: true, ...LEAD_ACTION_DRIVES[drive] });

    const response = await DELETE(makeRequest(), context);

    expect(response.status).toBe(allowed ? 200 : 404);
    expect(mockDeleteWhere.mock.calls.length > 0).toBe(allowed);
    expect(leadAuthority.audited).toEqual(audited ? [expect.objectContaining({ userId, driveId: 'drive-1', action: 'permanent_delete' })] : []);
  });
});
