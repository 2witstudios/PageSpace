import { isDatabaseError, redactDbError } from '@pagespace/lib/logging/db-error-redaction';
import { OpenRoleFloorError } from '@pagespace/lib/organizations/open-role-floor';
import { pgErrorCode } from '@pagespace/lib/organizations/repository';
import { isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';

const DATABASE_ERROR_MESSAGE = 'Something went wrong and nothing was changed. Try again in a moment.';

/** A refusal by the organization's rules. It carries a code of its own, and is written for the person. */
const isOrgRefusal = (error: unknown): boolean => isOrgLapsedError(error) || error instanceof OpenRoleFloorError;

/** A connection error carries a code, but not one of Postgres's. */
const comesFromDatabase = (error: unknown): boolean => !isOrgRefusal(error) && (isDatabaseError(error) || pgErrorCode(error) !== undefined);

/**
 * What to tell the person when a rollback throws. The rollback's own errors are written for them. A database error
 * names the query and its values, and a connection error the server, so those are not shown.
 */
export function shownRollbackError(error: unknown): string {
  if (!(error instanceof Error) || comesFromDatabase(error)) return DATABASE_ERROR_MESSAGE;
  return error.message;
}

/** What to log when a rollback throws: of a database error only its code, never the query or its values. */
export function loggedRollbackError(error: unknown): string {
  if (comesFromDatabase(error)) return `Database error ${redactDbError(error).code ?? 'without a code'}`;
  return error instanceof Error ? error.message : String(error);
}
