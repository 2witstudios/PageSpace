import { isDatabaseError } from '@pagespace/lib/logging/db-error-redaction';
import { pgErrorCode } from '@pagespace/lib/organizations/repository';

const DATABASE_ERROR_MESSAGE = 'Something went wrong and nothing was changed. Try again in a moment.';

/**
 * What to tell the person when a rollback throws. The rollback's own errors are written for them. A database error
 * names the query and its values, and a connection error (it carries a code) the server, so those stay in the log.
 */
export function shownRollbackError(error: unknown): string {
  if (!(error instanceof Error) || isDatabaseError(error) || pgErrorCode(error) !== undefined) return DATABASE_ERROR_MESSAGE;
  return error.message;
}
