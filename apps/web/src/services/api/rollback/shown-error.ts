import { pgErrorCode } from '@pagespace/lib/organizations/repository';

const DATABASE_ERROR_MESSAGE = 'Something went wrong and nothing was changed. Try again in a moment.';

/**
 * What to tell the person when a rollback throws. The rollback's own errors are written for them. A database error
 * (it carries a code) names the query and its values, so that stays in the log.
 */
export function shownRollbackError(error: unknown): string {
  if (!(error instanceof Error) || pgErrorCode(error) !== undefined) return DATABASE_ERROR_MESSAGE;
  return error.message;
}
