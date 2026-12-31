import { describe, expect, test, beforeEach, vi } from 'vitest';

vi.mock('@pagespace/db/db', () => ({
  db: {
    transaction: vi.fn(),
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field: unknown, value: unknown) => ({ field, value })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    strings,
    values,
  })),
}));
vi.mock('@pagespace/db/schema/auth', () => ({
  users: { id: 'id' },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  drives: { ownerId: 'ownerId', kind: 'kind', slug: 'slug' },
  pages: { driveId: 'driveId' },
}));
vi.mock('../../services/drive-guards', () => ({
  HOME_DRIVE_NAME: 'Home',
  resolveUniqueSlug: vi.fn(),
}));
// Stub the subdomain allocator so the test doesn't pull drive-service's transitive
// DB-schema imports (mcpTokens, driveMembers, …) into this unit test's mock surface.
vi.mock('../../services/drive-service', () => ({
  allocatePublishSubdomain: vi.fn().mockResolvedValue('home'),
}));
vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn().mockReturnValue('cuid-folder-1'),
}));
vi.mock('../../feature-flags/feature-flag-repository', () => ({ isFeatureEnabled: vi.fn() }));
// Real behaviour: onboarding-restart.integration.test.ts.
vi.mock('../how-to-build-page', () => ({ ensureHowToBuildPage: vi.fn() }));
vi.mock('../drive-setup', () => ({
  populateUserDrive: vi.fn(),
}));
// Same reason as drive-setup above: the installer's own DB access is covered by
// its unit tests (packages/lib/.../starter-skill-installer.test.ts); here we only
// care that provisioning calls it, on both branches.
vi.mock('../../commands/starter-skill-installer', () => ({
  installStarterSkills: vi.fn().mockResolvedValue({ installed: [], skipped: [], alreadyInstalled: false }),
}));

// Same treatment, same reason: memory-page provisioning has its own behaviour
// and its own coverage. Here we only care that provisioning calls it, so the
// real implementation is not driven against this file's transaction stub.
vi.mock('../../memory/memory-pages', () => ({
  // Real behaviour: home-drive-memory.integration.test.ts.
  ensureMemoryPages: vi.fn().mockResolvedValue(undefined),
  moveProfileToMemoryPages: vi.fn().mockResolvedValue({
    folderId: 'memory-folder',
    bioPageId: 'bio-page',
    writingStylePageId: 'style-page',
    rulesPageId: 'rules-page',
  }),
}));

// Imago agent provisioning runs against real Postgres in
// agents/__tests__/provision-imago-agents.integration.test.ts (including through
// this function, with a forced failure); here we only care that every branch
// provisions the agents after the Home transaction commits, and that a failure
// is logged instead of failing Home.
vi.mock('../../agents/provision-imago-agents', () => ({
  provisionImagoAgents: vi.fn(),
}));
// Real behaviour: services/drive-envs/__tests__/home-env.integration.test.ts.
vi.mock('../../services/drive-envs/home-env', () => ({ ensureHomeEnvOfUser: vi.fn() }));
vi.mock('../../logging/logger-config', () => ({
  loggers: { ai: { error: vi.fn() } },
}));

import { db } from '@pagespace/db/db';
import { sql } from '@pagespace/db/operators';
import { provisionImagoAgents } from '../../agents/provision-imago-agents';
import { loggers } from '../../logging/logger-config';
import { allocatePublishSubdomain } from '../../services/drive-service';
import { drives } from '@pagespace/db/schema/core';
import { HOME_DRIVE_NAME, resolveUniqueSlug } from '../../services/drive-guards';
import { isFeatureEnabled } from '../../feature-flags/feature-flag-repository';
import { populateUserDrive } from '../drive-setup';
import { ensureHowToBuildPage } from '../how-to-build-page';
import { installStarterSkills } from '../../commands/starter-skill-installer';
import { ensureMemoryPages, moveProfileToMemoryPages } from '../../memory/memory-pages';
import {
  provisionHomeDriveIfNeeded,
  type ProvisionHomeDriveResult,
} from '../home-drive';

type OwnedDrive = { id: string; kind: string; slug: string };

type MockTx = {
  execute: ReturnType<typeof vi.fn>;
  query: {
    drives: {
      findMany: ReturnType<typeof vi.fn>;
    };
  };
  insert: ReturnType<typeof vi.fn>;
};

function makeTx(ownedDrives: OwnedDrive[] = []): MockTx {
  const driveReturning = vi.fn().mockResolvedValue([{ id: 'drive-new' }]);
  const driveValues = vi.fn().mockReturnValue({ returning: driveReturning });
  const folderReturning = vi.fn().mockResolvedValue([{ id: 'folder-1' }]);
  const folderValues = vi.fn().mockReturnValue({ returning: folderReturning });
  const insert = vi.fn()
    .mockReturnValueOnce({ values: driveValues })
    .mockReturnValueOnce({ values: folderValues });

  return {
    execute: vi.fn().mockResolvedValue(undefined),
    query: {
      drives: {
        findMany: vi.fn().mockResolvedValue(ownedDrives),
      },
    },
    insert,
  };
}

describe('provisionHomeDriveIfNeeded', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isFeatureEnabled).mockResolvedValue(false);
    vi.mocked(resolveUniqueSlug).mockReturnValue('home');
    vi.mocked(provisionImagoAgents).mockResolvedValue({
      homeDriveId: 'drive',
      movedToRootPageIds: [],
      agents: { imago: 'a1' },
      created: [],
      replacedPageIds: [],
      carriedChats: 0,
      retiredPageIds: [],
      reconciledPageIds: [],
      removedGrants: 0,
      toolsReconciledPageIds: [],
    });
  });

  function commitOrder(tx: MockTx, order: string[]) {
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => {
      const value = await cb(tx);
      order.push('commit');
      return value;
    }) as never);
    vi.mocked(provisionImagoAgents).mockImplementation(async () => {
      order.push('agents');
      throw new Error('stop here: only the order matters');
    });
  }

  test('given an existing Home drive, should provision the Imago agents after the transaction commits so returning users get them', async () => {
    const order: string[] = [];
    commitOrder(makeTx([{ id: 'drive-home-existing', kind: 'HOME', slug: 'home' }]), order);

    await provisionHomeDriveIfNeeded('user-123');

    expect(order).toEqual(['commit', 'agents']);
    expect(provisionImagoAgents).toHaveBeenCalledWith('user-123');
  });

  test('given an existing Home drive, should give it the memory pages it lacks, and still sign in when that fails', async () => {
    commitOrder(makeTx([{ id: 'drive-home-existing', kind: 'HOME', slug: 'home' }]), []);
    vi.mocked(ensureMemoryPages).mockRejectedValueOnce(new Error('no'));

    await expect(provisionHomeDriveIfNeeded('user-123')).resolves.toEqual({ driveId: 'drive-home-existing', created: false });

    expect(ensureMemoryPages).toHaveBeenCalledWith('user-123', 'drive-home-existing');
    expect(provisionImagoAgents).toHaveBeenCalledWith('user-123');
  });

  // Concurrent first sign-ins share the subdomain family: held from its write
  // to the commit, so it comes after the seeding. The agents (and their
  // activity, under the global chain lock) run in their own transaction after.
  test('given a new user, should seed, allocate the subdomain last, commit, and only then provision the agents', async () => {
    const order: string[] = [];
    vi.mocked(populateUserDrive).mockImplementation(async () => {
      order.push('seed');
      return { seeded: true };
    });
    vi.mocked(allocatePublishSubdomain).mockImplementation(async () => {
      order.push('subdomain');
      return 'home';
    });
    commitOrder(makeTx(), order);

    await provisionHomeDriveIfNeeded('user-new');

    expect(order).toEqual(['seed', 'subdomain', 'commit', 'agents']);
    expect(provisionImagoAgents).toHaveBeenCalledWith('user-new');
  });

  test('given an existing user reached lazily, should still provision the Imago agents', async () => {
    const tx = makeTx([{ id: 'other-drive-1', kind: 'STANDARD', slug: 'my-drive' }]);
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    const result = await provisionHomeDriveIfNeeded('user-existing');

    expect(result.created).toBe(false);
    expect(provisionImagoAgents).toHaveBeenCalledWith('user-existing');
  });

  test('given Imago provisioning throwing, should still return the committed Home and log the failure (closing review F8)', async () => {
    const tx = makeTx();
    vi.mocked(populateUserDrive).mockResolvedValue({ seeded: true });
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);
    const failure = new Error('provisioning refused');
    vi.mocked(provisionImagoAgents).mockRejectedValue(failure);

    const result = await provisionHomeDriveIfNeeded('user-new');

    expect(result).toEqual({ driveId: 'drive-new', created: true });
    expect(loggers.ai.error).toHaveBeenCalledWith(
      expect.stringContaining('Imago agents'),
      failure,
      { userId: 'user-new' },
    );
  });

  test('given existing kind=HOME drive, returns it with created:false and makes no inserts', async () => {
    const tx = makeTx([{ id: 'drive-home-existing', kind: 'HOME', slug: 'home' }]);

    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    const result: ProvisionHomeDriveResult = await provisionHomeDriveIfNeeded('user-123');

    expect(sql).toHaveBeenCalled();
    expect(tx.execute).toHaveBeenCalled();
    expect(result).toEqual({ driveId: 'drive-home-existing', created: false });
    expect(tx.insert).not.toHaveBeenCalled();
    expect(populateUserDrive).not.toHaveBeenCalled();
  });

  test('given new user (no owned drives), inserts Home with kind=HOME, seeds Getting Started folder, calls populateUserDrive, returns created:true', async () => {
    const tx = makeTx([]); // no owned drives = new user
    const driveValues = (tx.insert as ReturnType<typeof vi.fn>).mock.results; // will be populated on call
    vi.mocked(populateUserDrive).mockResolvedValue({ seeded: true });
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    const result: ProvisionHomeDriveResult = await provisionHomeDriveIfNeeded('user-new');

    expect(sql).toHaveBeenCalled();
    expect(tx.execute).toHaveBeenCalled();

    // Drive insert: kind='HOME', name=HOME_DRIVE_NAME, slug from resolveUniqueSlug
    expect(tx.insert).toHaveBeenCalledWith(drives);
    const firstInsertArg = (tx.insert as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(firstInsertArg).toBe(drives);

    // Verify resolveUniqueSlug was called (slug collision protection)
    expect(resolveUniqueSlug).toHaveBeenCalled();

    // populateUserDrive called with rootParentId pointing to the folder
    expect(populateUserDrive).toHaveBeenCalledWith(
      'user-new',
      'drive-new',
      tx,
      { rootParentId: 'folder-1' }
    );

    expect(result).toEqual({ driveId: 'drive-new', created: true });
    void driveValues;
  });

  test('new user drive insert values include name=HOME_DRIVE_NAME, kind=HOME, ownerId', async () => {
    const tx = makeTx([]);
    vi.mocked(populateUserDrive).mockResolvedValue({ seeded: true });
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    await provisionHomeDriveIfNeeded('user-new');

    // First insert is the drive; check the values() call arg
    const firstCall = tx.insert as ReturnType<typeof vi.fn>;
    const valuesCall = firstCall.mock.results[0].value as { values: ReturnType<typeof vi.fn> };
    const insertedDrive = valuesCall.values.mock.calls[0][0];

    expect(insertedDrive).toMatchObject({
      name: HOME_DRIVE_NAME,
      kind: 'HOME',
      ownerId: 'user-new',
    });
    expect(insertedDrive.slug).toBe('home');
  });

  test('new user folder insert is titled "Getting Started", type FOLDER, under drive root', async () => {
    const tx = makeTx([]);
    vi.mocked(populateUserDrive).mockResolvedValue({ seeded: true });
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    await provisionHomeDriveIfNeeded('user-new');

    const insertFn = tx.insert as ReturnType<typeof vi.fn>;
    // Second insert() call is for the folder page
    const folderValuesCall = insertFn.mock.results[1].value as { values: ReturnType<typeof vi.fn> };
    const insertedFolder = folderValuesCall.values.mock.calls[0][0];

    expect(insertedFolder).toMatchObject({
      title: 'Getting Started',
      type: 'FOLDER',
      driveId: 'drive-new',
    });
    expect(insertedFolder.parentId).toBeUndefined();
  });

  test('given existing user (owns other drives) reached lazily, inserts empty Home, does NOT call populateUserDrive, returns created:false', async () => {
    const tx = makeTx([{ id: 'other-drive-1', kind: 'STANDARD', slug: 'my-drive' }]);
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    const result: ProvisionHomeDriveResult = await provisionHomeDriveIfNeeded('user-existing');

    // Drive must still be inserted (lazy backfill)
    expect(tx.insert).toHaveBeenCalledWith(drives);
    const insertFn = tx.insert as ReturnType<typeof vi.fn>;
    const valuesCall = insertFn.mock.results[0].value as { values: ReturnType<typeof vi.fn> };
    const insertedDrive = valuesCall.values.mock.calls[0][0];
    expect(insertedDrive).toMatchObject({ kind: 'HOME', ownerId: 'user-existing' });

    // No folder, no tutorial seed — existing user gets an otherwise empty Home
    expect(populateUserDrive).not.toHaveBeenCalled();

    // …but starter skills DO install here. They are the user's own editable
    // workflow skills, not tutorial content, so an existing user reaching Home
    // lazily should still get them.
    expect(installStarterSkills).toHaveBeenCalledWith('user-existing', 'drive-new', tx);

    // created:false — must NOT hijack their normal post-login redirect
    expect(result).toEqual({ driveId: 'drive-new', created: false });
  });

  test('given new user, starter skills are installed into the new Home drive', async () => {
    const tx = makeTx();
    vi.mocked(populateUserDrive).mockResolvedValue({ seeded: true });
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    await provisionHomeDriveIfNeeded('user-new');

    // Passed the SAME tx, so a failed install rolls the whole Home back rather
    // than leaving a drive with half its starter content.
    expect(installStarterSkills).toHaveBeenCalledWith('user-new', 'drive-new', tx);
  });

  test('given new user, memory pages are provisioned into the new Home drive', async () => {
    const tx = makeTx();
    vi.mocked(populateUserDrive).mockResolvedValue({ seeded: true });
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    await provisionHomeDriveIfNeeded('user-new');

    // Same tx as the drive insert, for the same reason as starter skills: a Home
    // drive that exists without its memory pages leaves the personalization cron
    // with nowhere to write, and the settings screen with nothing to link to.
    expect(moveProfileToMemoryPages).toHaveBeenCalledWith('user-new', 'drive-new', tx);
  });

  test('given an existing user reached lazily, memory pages are still provisioned', async () => {
    // Owning a non-HOME drive is what puts production on the LAZY branch.
    // Calling makeTx() bare would report zero owned drives and quietly re-test
    // the new-user path instead.
    const tx = makeTx([{ id: 'other-drive-1', kind: 'STANDARD', slug: 'my-drive' }]);
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    const result: ProvisionHomeDriveResult = await provisionHomeDriveIfNeeded('user-existing');

    // `created: false` is what proves the lazy branch ran: the new-user branch
    // returns true after seeding tutorial content.
    expect(result.created).toBe(false);

    // Both branches, like starter skills. An account that predates the feature
    // reaches Home through the lazy path and must not be left without pages.
    expect(moveProfileToMemoryPages).toHaveBeenCalledWith('user-existing', 'drive-new', tx);
  });

  test('given slug "home" taken, resolveUniqueSlug result is used as the drive slug', async () => {
    vi.mocked(resolveUniqueSlug).mockReturnValue('home-2');

    const tx = makeTx([{ id: 'some-drive', kind: 'STANDARD', slug: 'home' }]);
    vi.mocked(populateUserDrive).mockResolvedValue({ seeded: true });
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    await provisionHomeDriveIfNeeded('user-slug');

    const insertFn = tx.insert as ReturnType<typeof vi.fn>;
    const valuesCall = insertFn.mock.results[0].value as { values: ReturnType<typeof vi.fn> };
    const insertedDrive = valuesCall.values.mock.calls[0][0];

    expect(resolveUniqueSlug).toHaveBeenCalledWith(['home'], 'home');
    expect(insertedDrive.slug).toBe('home-2');
  });

  test('SELECT FOR UPDATE on user row is always executed for race protection', async () => {
    const tx = makeTx([{ id: 'drive-home', kind: 'HOME', slug: 'home' }]);
    vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);

    await provisionHomeDriveIfNeeded('user-lock');

    expect(tx.execute).toHaveBeenCalled();
    expect(sql).toHaveBeenCalled();
  });

  describe('the first conversation (ONB-3.1)', () => {
    const newHome = async (ownedDrives: OwnedDrive[] = []) => {
      const tx = makeTx(ownedDrives);
      vi.mocked(populateUserDrive).mockResolvedValue({ seeded: true });
      vi.mocked(db.transaction).mockImplementation((async (cb: (t: typeof tx) => unknown) => cb(tx)) as never);
      const result = await provisionHomeDriveIfNeeded('user-new');
      return { tx, result };
    };

    test('given it is on, a new account should get the one page instead of the folder', async () => {
      vi.mocked(isFeatureEnabled).mockResolvedValue(true);
      const { tx, result } = await newHome();
      expect(isFeatureEnabled).toHaveBeenCalledWith('first_conversation', 'user-new');
      expect(ensureHowToBuildPage).toHaveBeenCalledWith('drive-new', tx);
      expect(populateUserDrive).not.toHaveBeenCalled();
      expect(result).toEqual({ driveId: 'drive-new', created: true });
    });

    test('given it is off, or cannot be read, a new account should get the folder as before', async () => {
      await newHome();
      vi.mocked(isFeatureEnabled).mockRejectedValue(new Error('db down'));
      await newHome();
      expect(populateUserDrive).toHaveBeenCalledTimes(2);
      expect(ensureHowToBuildPage).not.toHaveBeenCalled();
    });

    test('given someone who already has drives, should add neither', async () => {
      vi.mocked(isFeatureEnabled).mockResolvedValue(true);
      await newHome([{ id: 'other', kind: 'STANDARD', slug: 'mine' }]);
      expect(ensureHowToBuildPage).not.toHaveBeenCalled();
      expect(populateUserDrive).not.toHaveBeenCalled();
    });
  });
});
