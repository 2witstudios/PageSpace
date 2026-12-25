import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { stageFor } from '../stage/stage';
import { driveStatus, drivesFrom, lastDriveOf, listedScope, switchDriveHref, switchScopeHref, type DriveSummary } from './drives';
import { scopeDriveOf } from './section-scope';

/** A drive as apps/web's GET /api/drives returns it (DriveWithAccess, JSON). */
const apiDrive = (id: string, name: string, kind: 'HOME' | 'STANDARD' = 'STANDARD') => ({
  id,
  name,
  slug: name.toLowerCase(),
  ownerId: 'user-1',
  kind,
  isTrashed: false,
  trashedAt: null,
  drivePrompt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  isOwned: true,
  role: 'OWNER',
  canCreatePages: true,
  lastAccessedAt: null,
  homePageId: null,
  orgId: null,
  avatarUrl: null,
  color: null,
});

describe('drivesFrom()', () => {
  test('the viewer’s drives, Home first', () => {
    const body = [apiDrive('d-zeta', 'zeta'), apiDrive('d-alpha', 'Alpha'), apiDrive('home-1', 'Home', 'HOME'), apiDrive('d-beta', 'beta')];

    assert({
      given: '/api/drives listing Home among three other drives',
      should: 'keep only id, name, kind, last opened and the drive mark, with the Home drive first and the rest by name, ignoring case',
      actual: drivesFrom(body, 'home-1'),
      expected: [
        { id: 'home-1', name: 'Home', kind: 'HOME', lastAccessedAt: null, avatarUrl: null, color: null, orgId: null, canManage: true },
        { id: 'd-alpha', name: 'Alpha', kind: 'STANDARD', lastAccessedAt: null, avatarUrl: null, color: null, orgId: null, canManage: true },
        { id: 'd-beta', name: 'beta', kind: 'STANDARD', lastAccessedAt: null, avatarUrl: null, color: null, orgId: null, canManage: true },
        { id: 'd-zeta', name: 'zeta', kind: 'STANDARD', lastAccessedAt: null, avatarUrl: null, color: null, orgId: null, canManage: true },
      ],
    });
  });

  test('another user’s Home drive', () => {
    const body = [apiDrive('home-2', 'Home', 'HOME'), apiDrive('d-alpha', 'Alpha'), apiDrive('home-1', 'Home', 'HOME')];

    assert({
      given: 'a page shared from someone else’s Home drive beside the viewer’s own',
      should: 'put only the viewer’s Home first and sort the other Home with the rest',
      actual: drivesFrom(body, 'home-1')?.map((drive) => drive.id),
      expected: ['home-1', 'd-alpha', 'home-2'],
    });
  });

  test('no Home drive yet', () => {
    assert({
      given: 'a viewer the Home backfill has not reached',
      should: 'list the drives by name',
      actual: drivesFrom([apiDrive('d-beta', 'Beta'), apiDrive('d-alpha', 'Alpha')], null)?.map((drive) => drive.id),
      expected: ['d-alpha', 'd-beta'],
    });
  });

  test('what the API did not say', () => {
    const body = [
      apiDrive('d-alpha', 'Alpha'),
      { ...apiDrive('d-trashed', 'Old'), isTrashed: true },
      { id: 'd-noname' },
      { name: 'No id' },
      { ...apiDrive('d-odd', 'Odd'), kind: 'SOMETHING' },
      null,
      'd-string',
    ];

    assert({
      given: 'trashed and malformed entries beside a drive',
      should: 'drop each instead of inventing a name or kind for it',
      actual: drivesFrom(body, null),
      expected: [{ id: 'd-alpha', name: 'Alpha', kind: 'STANDARD', lastAccessedAt: null, avatarUrl: null, color: null, orgId: null, canManage: true }],
    });

    assert({
      given: 'a body that is not a list (nothing loaded yet, or an error body)',
      should: 'claim no list at all',
      actual: [drivesFrom(undefined, null), drivesFrom({ error: 'Failed' }, null)],
      expected: [null, null],
    });
  });

  test('the drive mark', () => {
    const body = [{ ...apiDrive('d-alpha', 'Alpha'), avatarUrl: '/api/drives/d-alpha/avatar/avatar-1.png', color: 'teal', orgId: 'org-1' }];

    assert({
      given: 'a drive with an image, a color and an org',
      should: 'carry all three for the drive tile',
      actual: drivesFrom(body, null)?.map(({ avatarUrl, color, orgId }) => ({ avatarUrl, color, orgId })),
      expected: [{ avatarUrl: '/api/drives/d-alpha/avatar/avatar-1.png', color: 'teal', orgId: 'org-1' }],
    });
  });

  test('the server’s own list', () => {
    const summaries: DriveSummary[] = [{ id: 'd-alpha', name: 'Alpha', kind: 'STANDARD', lastAccessedAt: null, avatarUrl: null, color: null, orgId: null }];

    assert({
      given: 'the summaries the shell layout rendered with',
      should: 'read them as it reads the API',
      actual: drivesFrom(summaries, null),
      expected: summaries,
    });
  });
});

describe('switchDriveHref()', () => {
  const cases: Array<[string, string]> = [
    ['/drive-1', '/drive-2'],
    ['/drive-1/files', '/drive-2/files'],
    ['/drive-1/files/page-1', '/drive-2/files'],
    ['/drive-1/messages', '/drive-2/messages'],
    ['/drive-1/messages/channel-1', '/drive-2/messages'],
    ['/drive-1/tasks/list-1', '/drive-2/tasks'],
    ['/drive-1/settings', '/drive-2/settings'],
    ['/dm', '/drive-2/messages'],
    ['/dm/conversation-1', '/drive-2/messages'],
    ['/account', '/drive-2'],
  ];

  for (const [from, to] of cases) {
    test(`from ${from}`, () => {
      assert({
        given: `${from}, and drive-2 picked`,
        should: `keep the section in drive-2 (${to}); an object belongs to the drive it was opened in`,
        actual: switchDriveHref(stageFor(from), 'drive-2'),
        expected: to,
      });
    });
  }

  test('an id that is not one', () => {
    assert({
      given: 'a drive id carrying path syntax',
      should: 'escape it into one segment',
      actual: switchDriveHref(stageFor('/drive-1/files'), '../x'),
      expected: '/..%2Fx/files',
    });
  });
});

describe('driveStatus()', () => {
  const drives: DriveSummary[] = [{ id: 'd-alpha', name: 'Alpha', kind: 'STANDARD', lastAccessedAt: null, avatarUrl: null, color: null, orgId: null }];

  test('each answer', () => {
    assert({
      given: 'a listed drive, an unlisted one, a stage with no drive and no list yet',
      should: 'answer listed, missing, none and unknown',
      actual: [
        driveStatus(drives, 'd-alpha'),
        driveStatus(drives, 'd-other'),
        driveStatus(drives, null),
        driveStatus(null, 'd-alpha'),
      ],
      expected: ['listed', 'missing', 'none', 'unknown'],
    });
  });
});

describe('drivesFrom() last access', () => {
  test('keeps a drive’s last-accessed time when the server sends one', () => {
    const body = [{ ...apiDrive('d-1', 'Alpha'), lastAccessedAt: '2026-10-02T00:00:00.000Z' }];
    assert({
      given: 'a drive with a last-accessed timestamp',
      should: 'carry it through',
      actual: drivesFrom(body, null)?.[0]?.lastAccessedAt,
      expected: '2026-10-02T00:00:00.000Z',
    });
  });
});

describe('drivesFrom() — who manages a drive (IMX-6.2)', () => {
  test('owners and admins manage; members do not', () => {
    const body = [
      { ...apiDrive('d-own', 'Own'), isOwned: true, role: 'OWNER' },
      { ...apiDrive('d-admin', 'Admin'), isOwned: false, role: 'ADMIN' },
      { ...apiDrive('d-member', 'Member'), isOwned: false, role: 'MEMBER' },
    ];
    assert({
      given: 'a drive the viewer owns, one they administer and one they belong to',
      should: 'mark the first two as managed',
      actual: (drivesFrom(body, null) ?? []).map((drive) => [drive.id, drive.canManage === true]),
      expected: [['d-admin', true], ['d-member', false], ['d-own', true]],
    });
  });
});

describe('switchScopeHref()', () => {
  test('choosing in each kind of place', () => {
    const chosen = (path: string) => [switchScopeHref(stageFor(path), null, 'home'), switchScopeHref(stageFor(path), 'beta', 'home')];
    assert({
      given: 'All drives, then Beta, chosen in a section, on a one-drive place, in a DM and on the account',
      should: 'keep the place, a one-drive place on its own drive, and name the choice',
      actual: ['/alpha/files/plan', '/alpha/settings/general', '/dm/c1', '/account/billing'].map(chosen),
      expected: [
        ['/home/files?scope=all', '/beta/files?scope=drive%3Abeta'],
        ['/alpha/settings?scope=all', '/beta/settings?scope=drive%3Abeta'],
        ['/home/messages?scope=all', '/beta/messages?scope=drive%3Abeta'],
        ['/home?scope=all', '/beta?scope=drive%3Abeta'],
      ],
    });
  });
});

describe('lastDriveOf()', () => {
  test('the drive All drives goes back to', () => {
    const drives: readonly DriveSummary[] = [
      { id: 'home', name: 'Home', kind: 'HOME' },
      { id: 'a', name: 'A', kind: 'STANDARD', lastAccessedAt: '2026-12-02T00:00:00Z' },
      { id: 'b', name: 'B', kind: 'STANDARD', lastAccessedAt: '2026-12-01T00:00:00Z' },
    ];
    assert({
      given: 'B chosen before, a chosen drive that has gone, none chosen, no drive ever opened, and no drives',
      should: 'be B, then the one opened most recently, then Home, then none',
      actual: [lastDriveOf(drives, 'b'), lastDriveOf(drives, 'gone'), lastDriveOf(drives, null), lastDriveOf(drives.map(({ lastAccessedAt: _, ...drive }) => drive), null), lastDriveOf([], null)],
      expected: ['b', 'a', 'a', 'home', null],
    });
  });
});

describe('listedScope()', () => {
  test('a choice the viewer cannot reach', () => {
    const drives: readonly DriveSummary[] = [{ id: 'a', name: 'A', kind: 'STANDARD' }];
    const choice = (path: string) => scopeDriveOf(listedScope(stageFor(path), drives));
    assert({
      given: 'a listed drive, one that is gone, and a gone drive the path itself names',
      should: 'be that drive, All drives, and the path\u2019s own (the not-found screen is for it)',
      actual: [choice('/account?scope=drive%3Aa'), choice('/a/files/p?scope=drive%3Agone'), choice('/gone/files')],
      expected: ['a', null, 'gone'],
    });
  });
});
