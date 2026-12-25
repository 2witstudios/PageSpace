/** getUsersWhoCanViewPage on a real Postgres, for a live page and for one in the trash. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { factories } from '@pagespace/db/test/factories';
import { getUsersWhoCanViewPage } from '../permissions';

let owner: string;
let member: string;
let granted: string;
let outsider: string;
let driveId: string;

beforeAll(async () => {
  [owner, member, granted, outsider] = (await Promise.all([1, 2, 3, 4].map(() => factories.createUser()))).map((user) => user.id);
  driveId = (await factories.createDrive(owner)).id;
  for (const id of [member, granted]) await factories.createDriveMember(driveId, id, { role: 'MEMBER', acceptedAt: new Date() });
});
afterAll(async () => { await db.delete(users).where(inArray(users.id, [owner, member, granted, outsider])); });

describe('getUsersWhoCanViewPage', () => {
  it.each([[false, () => [owner, member, granted]], [true, () => [owner, granted]]])(
    'private: %s, answers the same people for the page in the trash only when asked with trashedToo',
    async (isPrivate, expected) => {
      const everyone = [owner, member, granted, outsider];
      const { id } = await factories.createPage(driveId, { isPrivate });
      await factories.createPagePermission(id, granted, { canView: true });
      expect(await getUsersWhoCanViewPage(id, everyone)).toEqual(new Set(expected()));

      await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, id));
      expect(await getUsersWhoCanViewPage(id, everyone)).toEqual(new Set());
      expect(await getUsersWhoCanViewPage(id, everyone, { trashedToo: true })).toEqual(new Set(expected()));
    });
});
