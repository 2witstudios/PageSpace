import { DrizzleQueryError } from 'drizzle-orm/errors';
import { describe, expect, it } from 'vitest';
import { OPEN_ROLE_FLOOR_MESSAGES } from '@pagespace/lib/organizations/policies-core';
import { OpenRoleFloorError } from '@pagespace/lib/organizations/open-role-floor';
import { ORG_LAPSED_MESSAGE } from '@pagespace/lib/organizations/status';
import { OrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { loggedRollbackError, shownRollbackError } from '../shown-error';

const PLAIN = 'Something went wrong and nothing was changed. Try again in a moment.';

describe('shownRollbackError', () => {
  it.each<[string, unknown]>([
    ['a query that lost its connection, which has no code', new DrizzleQueryError('update "pages" set "title" = $1', ['before'], new Error('Connection terminated unexpectedly'))],
    ['a Postgres error inside another error', new Error('outer', { cause: Object.assign(new Error('null value'), { code: '23502' }) })],
    ['a connection that was refused', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })],
    ['something that is not an error', 'text'],
  ])('given %s, should answer in plain words', (_what, error) => {
    expect(shownRollbackError(error)).toBe(PLAIN);
  });

  it("given one of the rollback's own errors, should show its message", () => {
    expect(shownRollbackError(new Error('Restore this drive first.'))).toBe('Restore this drive first.');
  });

  it.each<[string, Error, string]>([
    ['its subscription has ended', new OrgLapsedError(), ORG_LAPSED_MESSAGE],
    ['its drives need another default role', new OpenRoleFloorError('view'), OPEN_ROLE_FLOOR_MESSAGES.view],
  ])('given a refusal by the organization because %s, should show and log its message', (_why, error, message) => {
    expect([shownRollbackError(error), loggedRollbackError(error)]).toEqual([message, message]);
  });
});

describe('loggedRollbackError', () => {
  it.each<[string, unknown, string]>([
    ['a failed query', new DrizzleQueryError('update "pages" set "title" = $1', ['before'], Object.assign(new Error('null value'), { code: '23502' })), 'Database error 23502'],
    ['a query that lost its connection, which has no code', new DrizzleQueryError('update "pages" set "title" = $1', ['before'], new Error('Connection terminated unexpectedly')), 'Database error without a code'],
    ['a connection that was refused', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }), 'Database error ECONNREFUSED'],
    ["one of the rollback's own errors", new Error('Restore this drive first.'), 'Restore this drive first.'],
    ['something that is not an error', 'text', 'text'],
  ])('given %s, should log no query or value of the database', (_what, error, logged) => {
    expect(loggedRollbackError(error)).toBe(logged);
  });
});
