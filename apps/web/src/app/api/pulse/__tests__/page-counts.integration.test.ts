// @vitest-environment node
/** Pulse counts the updated pages a person can view, against a real Postgres and the real permission rules. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(),
}));

import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { factories } from '@pagespace/db/test/factories';
import { authenticateRequestWithOptions, type AuthResult } from '@/lib/auth';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET } from '../route';

const seeded: string[] = [];
beforeAll(async () => { await ensureTestDb(); });
afterAll(async () => { if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded)); });

const counts = async (userId: string) => {
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue(
    { userId, tokenType: 'session', sessionId: 's', role: 'user', tokenVersion: 0, adminRoleVersion: 0 } as AuthResult);
  const response = await GET(new Request('http://app.test/api/pulse'));
  expect(response.status).toBe(200);
  const { pages } = (await response.json()).stats;
  return [pages.updatedToday, pages.updatedThisWeek];
};

it('counts for each person only the pages they can view', async () => {
  const [owner, member, granted] = await Promise.all([1, 2, 3].map(() => factories.createUser()));
  seeded.push(owner.id, member.id, granted.id);
  const drive = await factories.createDrive(owner.id);
  for (const person of [member, granted]) {
    await factories.createDriveMember(drive.id, person.id, { role: 'MEMBER', acceptedAt: new Date() });
  }
  await factories.createPage(drive.id);
  const closed = await factories.createPage(drive.id, { isPrivate: true });
  await factories.createPage(drive.id, { isPrivate: true });
  await factories.createPagePermission(closed.id, granted.id, { canView: true });

  expect(await counts(owner.id)).toEqual([3, 3]);
  expect(await counts(granted.id)).toEqual([2, 2]);
  expect(await counts(member.id)).toEqual([1, 1]);
});
