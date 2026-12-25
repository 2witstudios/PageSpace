import { DrizzleQueryError } from 'drizzle-orm/errors';
import { expect, it, vi } from 'vitest';

const activity = { id: 'activity-1', timestamp: new Date(), pageId: 'page-1', driveId: 'drive-1', operation: 'update', resourceType: 'page' };

vi.mock('@pagespace/db/db', () => {
  const query = { from: () => query, where: () => query, orderBy: async () => [activity] };
  return { db: { select: () => query } };
});
vi.mock('../rollback-service', () => ({ executeRollback: vi.fn(), previewRollback: vi.fn(), getActivityById: vi.fn(async () => activity) }));
vi.mock('../rollback/rollback-access', () => ({ checkRollbackAccess: vi.fn(async () => ({ canRollback: true })) }));

import { loggers } from '@pagespace/lib/logging/logger-config';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { previewRollback } from '../rollback-service';
import { previewRollbackToPoint } from '../rollback-to-point-service';

it('given a change whose preview fails in the database, should log its activity id and only the error code', async () => {
  const warn = vi.spyOn(loggers.api, 'warn').mockImplementation(() => {});
  vi.mocked(previewRollback).mockRejectedValue(
    new DrizzleQueryError('select "title" from "pages" where "id" = $1', ['page-1'], Object.assign(new Error('timeout'), { code: '57014' })),
  );

  const preview = await previewRollbackToPoint('activity-1', credentialActor('user-1', null), 'page');

  expect(preview).toMatchObject({ refusedCount: 1 });
  expect(warn.mock.calls).toEqual([[expect.any(String), { activityId: 'activity-1', error: 'Database error 57014' }]]);
});
