import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const listKeys = vi.fn();
  return {
    store: { listKeys },
    listKeys,
    parkDriveSites: vi.fn(),
    releaseDriveHold: vi.fn(),
    isDriveSiteHeld: vi.fn(),
    listDrivePublishPrefixes: vi.fn(),
    listOutlyingPublishedFiles: vi.fn(),
    deleteDriveTrashHold: vi.fn(),
    clearPublishedPrefix: vi.fn(),
    isPublishConfigured: vi.fn(),
    logError: vi.fn(),
  };
});

vi.mock('server-only', () => ({}));
// No published pages here; the records are covered in lib/canvas/__tests__/remove-published-files.integration.test.ts.
vi.mock('@pagespace/db/db', () => {
  const where = () => Object.assign(Promise.resolve([]), { limit: async () => [] });
  return { db: { select: () => ({ from: () => ({ where }) }), delete: () => ({ where: async () => undefined }) } };
});
vi.mock('@pagespace/lib/organizations/published-visibility', () => ({
  parkDriveSites: mocks.parkDriveSites,
  releaseDriveHold: mocks.releaseDriveHold,
  isDriveSiteHeld: mocks.isDriveSiteHeld,
  listDrivePublishPrefixes: mocks.listDrivePublishPrefixes,
  listOutlyingPublishedFiles: mocks.listOutlyingPublishedFiles,
  deleteDriveTrashHold: mocks.deleteDriveTrashHold,
}));
vi.mock('@/lib/canvas/published-storage', () => ({
  clearPublishedPrefix: mocks.clearPublishedPrefix,
  createPublishedObjectStoreOrEmpty: () => mocks.store,
  isPublishConfigured: mocks.isPublishConfigured,
  deletePublishedArtifact: vi.fn(),
}));
vi.mock('@/lib/canvas/site-lock', () => ({ withSiteLock: (_driveId: string, fn: (signal: AbortSignal) => unknown) => fn(new AbortController().signal) }));
vi.mock('@/lib/canvas/unpublish-page', () => ({ unpublishPage: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { error: mocks.logError } } }));

import { bringRestoredDriveSitesBack, purgeDriveSites, takeTrashedDriveSitesOffline } from '../drive-trash-sites';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isPublishConfigured.mockReturnValue(true);
  mocks.listOutlyingPublishedFiles.mockResolvedValue([]);
  mocks.listKeys.mockResolvedValue([]);
});

describe('takeTrashedDriveSitesOffline', () => {
  it('places a drive_trash hold for the actor, which parks every prefix of the drive', async () => {
    mocks.parkDriveSites.mockResolvedValue({ driveId: 'd1', prefixes: [] });

    await expect(takeTrashedDriveSitesOffline('d1', 'u1')).resolves.toEqual({ status: 'parked' });
    expect(mocks.parkDriveSites).toHaveBeenCalledWith({ driveId: 'd1', holder: { driveTrash: true }, createdBy: 'u1' }, mocks.store);
  });

  it('reports, without throwing, a move that failed once the hold is in place: the sweep finishes it', async () => {
    mocks.parkDriveSites.mockRejectedValue(new Error('Could not park acme: store unavailable'));
    mocks.isDriveSiteHeld.mockResolvedValue(true);

    await expect(takeTrashedDriveSitesOffline('d1', 'u1')).resolves.toEqual({ status: 'hold_placed', error: 'Could not park acme: store unavailable' });
    expect(mocks.logError).toHaveBeenCalled();
  });

  it('throws when the hold itself could not be placed, so the trash is refused', async () => {
    mocks.parkDriveSites.mockRejectedValue(new Error('db down'));
    mocks.isDriveSiteHeld.mockResolvedValue(false);

    await expect(takeTrashedDriveSitesOffline('d1', 'u1')).rejects.toThrow('db down');
  });
});

describe('bringRestoredDriveSitesBack', () => {
  it('restores when the trash hold was the last', async () => {
    mocks.releaseDriveHold.mockResolvedValue({ released: true, remainingHolds: 0, driveId: 'd1', prefixes: [] });
    await expect(bringRestoredDriveSitesBack('d1')).resolves.toEqual({ status: 'restored' });
    expect(mocks.releaseDriveHold).toHaveBeenCalledWith({ driveId: 'd1', holder: { driveTrash: true } }, mocks.store);
  });

  it('says the site stays offline while another hold remains', async () => {
    mocks.releaseDriveHold.mockResolvedValue({ released: true, remainingHolds: 1, driveId: 'd1', prefixes: [] });
    await expect(bringRestoredDriveSitesBack('d1')).resolves.toEqual({ status: 'still_held', remainingHolds: 1 });
  });

  it('changes nothing for a drive with no trash hold', async () => {
    mocks.releaseDriveHold.mockResolvedValue({ released: false, remainingHolds: 0, driveId: 'd1', prefixes: [] });
    await expect(bringRestoredDriveSitesBack('d1')).resolves.toEqual({ status: 'no_trash_hold' });
  });

  it('never throws: a failed move is logged and left to the sweep', async () => {
    mocks.releaseDriveHold.mockRejectedValue(new Error('Could not restore acme'));
    await expect(bringRestoredDriveSitesBack('d1')).resolves.toEqual({ status: 'failed', error: 'Could not restore acme' });
    expect(mocks.logError).toHaveBeenCalled();
  });
});

describe('purgeDriveSites', () => {
  it('clears the public and parked copies of every prefix the drive publishes under', async () => {
    mocks.listDrivePublishPrefixes.mockResolvedValue(['acme', 'docs.example.com']);
    await purgeDriveSites('d1');
    expect(mocks.clearPublishedPrefix.mock.calls).toEqual([['acme'], ['docs.example.com']]);
  });

  it.each(['published/docs.example.com/', 'suspended/docs.example.com/'])('throws when a file is left under %s', async (left) => {
    mocks.listDrivePublishPrefixes.mockResolvedValue(['acme', 'docs.example.com']);
    mocks.listKeys.mockImplementation(async (prefix: string) => (prefix === left ? [`${prefix}index.html`] : []));
    await expect(purgeDriveSites('d1')).rejects.toThrow(`1 file(s) left under ${left}`);
    expect(mocks.listKeys).toHaveBeenCalledWith('published/acme/');
  });

  it('throws on a storage failure so the permanent delete is refused', async () => {
    mocks.listDrivePublishPrefixes.mockResolvedValue(['acme']);
    mocks.clearPublishedPrefix.mockRejectedValue(new Error('bucket down'));
    await expect(purgeDriveSites('d1')).rejects.toThrow('bucket down');
  });

  it('touches no storage where publishing is not configured', async () => {
    mocks.isPublishConfigured.mockReturnValue(false);
    await purgeDriveSites('d1');
    expect(mocks.listDrivePublishPrefixes).not.toHaveBeenCalled();
  });
});
