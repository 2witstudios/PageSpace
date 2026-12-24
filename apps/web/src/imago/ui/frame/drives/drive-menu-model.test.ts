import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import type { ObjectMenuGroups } from '../../components/object-menu/object-menu-model';
import { driveFavoriteOf, driveMenuGroups, type DriveMenuState } from './drive-menu-model';

const state: DriveMenuState = {
  driveId: 'd 1',
  canManage: true,
  isFavorite: false,
  browserTabs: true,
  openHref: '/d%201/files',
};
const noop = { rename: () => {}, toggleFavorite: () => {}, trash: () => {} };

const shape = (groups: ObjectMenuGroups) =>
  groups.map((group) => group.map((entry) => (entry.kind === 'link' ? `${entry.label} → ${entry.href}${entry.newTab ? ' (new tab)' : ''}` : entry.label)));

describe('driveMenuGroups() (IMX-6.2)', () => {
  test('an owner or admin gets the full set', () => {
    assert({
      given: 'a drive the viewer manages, not a favorite',
      should: 'offer Open, Open in new tab | Rename, Favorite | Settings, Members | Move to Trash',
      actual: shape(driveMenuGroups(state, noop)),
      expected: [
        ['Open → /d%201/files', 'Open in new tab → /d%201/files (new tab)'],
        ['Rename', 'Favorite'],
        ['Drive settings → /d%201/settings', 'Members → /d%201/members'],
        ['Move to Trash'],
      ],
    });
  });

  test('a member gets what classic gives a member', () => {
    assert({
      given: 'a favorite drive the viewer only belongs to, in the native app',
      should: 'leave out Rename, Settings, Trash and the new tab, and offer Unfavorite',
      actual: shape(driveMenuGroups({ ...state, canManage: false, isFavorite: true, browserTabs: false }, noop)),
      expected: [['Open → /d%201/files'], ['Unfavorite'], ['Members → /d%201/members']],
    });
  });

  test('Trash is the danger item', () => {
    const trash = driveMenuGroups(state, noop).at(-1)?.[0];
    assert({
      given: 'the last group',
      should: 'be a danger action',
      actual: trash?.kind === 'action' && trash.danger === true,
      expected: true,
    });
  });
});

describe('driveFavoriteOf()', () => {
  test('finds a drive among the favorites', () => {
    const body = {
      favorites: [
        { id: 'f1', itemType: 'page', page: { id: 'd1' } },
        { id: 'f2', itemType: 'drive', drive: { id: 'd1' } },
      ],
    };
    assert({
      given: 'favorites holding a page and a drive with the same id',
      should: 'match the drive only, and nothing for another drive or no body',
      actual: [driveFavoriteOf(body, 'd1'), driveFavoriteOf(body, 'd2'), driveFavoriteOf(undefined, 'd1')],
      expected: [true, false, false],
    });
  });
});
