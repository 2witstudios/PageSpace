import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { FAVORITES, favoritesOf } from './favorites';

const body = {
  favorites: [
    { id: 'f1', itemType: 'page', position: 0, page: { id: 'plan', title: 'Q4 Launch Plan', type: 'DOCUMENT', driveId: 'studio', driveName: 'Studio' } },
    { id: 'f2', itemType: 'drive', position: 1, drive: { id: 'studio', name: 'Studio' } },
    { id: 'f3', itemType: 'page', position: 2, page: { id: 'elsewhere', title: 'Home doc', type: 'DOCUMENT', driveId: 'home', driveName: 'Home' } },
    { id: 'f4', itemType: 'page', position: 3, page: { id: 'tasks', title: 'Launch Tasks', type: 'TASK_LIST', driveId: 'studio', driveName: 'Studio' } },
    { id: 'f5', itemType: 'page', position: 4, page: { id: 'bad', title: 1, type: 'DOCUMENT', driveId: 'studio' } },
  ],
};

const dana = { id: 'c1', userId: 'u1', name: 'Dana', avatarUrl: '/dana.png', accountType: 'human' };

describe('favoritesOf() with DMs', () => {
  test('a DM between pages', () => {
    const [first, ...rest] = body.favorites;
    const mixed = { favorites: [first, { id: 'f9', itemType: 'dm', position: 1, dm: dana }, ...rest] };
    assert({
      given: 'a favorited DM between two pages of the drive',
      should: 'keep it in its place, with the other person',
      actual: favoritesOf(mixed, 'studio').map((favorite) => (favorite.kind === 'dm' ? favorite : favorite.id)),
      expected: ['plan', { kind: 'dm', ...dana }, 'tasks'],
    });
  });

  test('DMs with fields missing', () => {
    assert({
      given: 'a DM with no name or avatar, and one with no person',
      should: 'name the first as Messages does and leave out the second',
      actual: favoritesOf({ favorites: [{ itemType: 'dm', dm: { id: 'c1', userId: 'u1', name: '' } }, { itemType: 'dm', dm: { id: 'c2' } }, { itemType: 'dm' }, null] }, null),
      expected: [{ kind: 'dm', id: 'c1', userId: 'u1', name: 'Unknown user', avatarUrl: null }],
    });
  });
});

describe('favoritesOf() (IMC-1.8)', () => {
  test("this drive's favorite pages", () => {
    assert({
      given: "apps/web's favorites (pages and drives, every drive)",
      should: "keep this drive's pages in the user's order",
      actual: favoritesOf(body, 'studio').map((page) => page.kind === 'page' && [page.id, page.title, page.type]),
      expected: [['plan', 'Q4 Launch Plan', 'DOCUMENT'], ['tasks', 'Launch Tasks', 'TASK_LIST']],
    });
  });

  test("every drive's favorite pages", () => {
    assert({
      given: "apps/web's favorites with no drive to keep",
      should: 'keep every drive’s pages, each with its drive, in the user’s order',
      actual: favoritesOf(body, null).map((page) => page.kind === 'page' && [page.id, page.driveId]),
      expected: [['plan', 'studio'], ['elsewhere', 'home'], ['tasks', 'studio']],
    });
  });

  test('nothing loaded', () => {
    assert({ given: 'no body', should: 'list nothing', actual: favoritesOf(undefined, 'studio'), expected: [] });
  });

  test('the route', () => {
    assert({ given: 'the Favorites group', should: 'read the favorites route', actual: FAVORITES, expected: '/api/user/favorites' });
  });
});
