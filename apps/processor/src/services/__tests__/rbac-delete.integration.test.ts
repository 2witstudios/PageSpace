/**
 * Who may have stored bytes deleted that no `files` record names, against a real
 * Postgres. The unit test fakes the answer of the query that decides it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { files } from '@pagespace/db/schema/storage';
import { factories } from '@pagespace/db/test/factories';
import { SYSTEM_SERVICE_USER_ID } from '@pagespace/lib/services/validated-service-token';
import type { EnforcedAuthContext } from '../../middleware/auth';
import { assertDeleteFileAccess, DeleteFileAuthorizationError, DeleteFileReferencedError } from '../rbac';

let userId: string;
let hash: string;
beforeEach(async () => {
  userId = (await factories.createUser()).id;
  hash = randomBytes(32).toString('hex');
});
afterEach(async () => {
  await db.delete(files).where(eq(files.id, hash));
  await db.delete(users).where(eq(users.id, userId));
});

const caller = (id: string) => ({ userId: id, resourceBinding: { type: 'file', id: hash } }) as unknown as EnforcedAuthContext;

describe('deleting bytes that no record names', () => {
  it('is allowed for the system', async () => {
    await expect(assertDeleteFileAccess(caller(SYSTEM_SERVICE_USER_ID), hash)).resolves.toBeUndefined();
  });

  it('is refused for a person', async () => {
    await expect(assertDeleteFileAccess(caller(userId), hash)).rejects.toBeInstanceOf(DeleteFileAuthorizationError);
  });

  it('is refused once a page uses them', async () => {
    const driveId = (await factories.createDrive(userId)).id;
    await factories.createPage(driveId, { type: 'FILE', contentHash: hash });
    await expect(assertDeleteFileAccess(caller(SYSTEM_SERVICE_USER_ID), hash)).rejects.toBeInstanceOf(DeleteFileReferencedError);
  });
});
