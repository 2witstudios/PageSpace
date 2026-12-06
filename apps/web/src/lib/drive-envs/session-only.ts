import { NextResponse } from 'next/server';
import { isSessionAuthResult, type AuthResult } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

/**
 * The settings that decide what runs on a person's computer with no further
 * click are the signed-in owner's alone: a SESSION, never a bearer token
 * (LEN-7, LEN-13). A token is a client acting for a user and not the person
 * at the keyboard, and a bearer request passes none of the origin and CSRF
 * checks a session does — so on these branches a token is refused before any
 * row is read, its owner's own MCP token included. The service still checks
 * the owner once a request gets there; this only decides which KIND of
 * principal may reach that check.
 *
 * It covers choosing a computer's access level (after create, on PATCH, and
 * at create, where none exists yet: a token may create a computer at the
 * default and never name a level) and its per-agent exceptions.
 */
export type OwnerOnlySetting =
  | { operation: 'set_access_level'; setting: 'access level' }
  | { operation: 'set_agent_exceptions'; setting: 'per-agent exceptions' }
  | { operation: 'create_local'; setting: 'access level' };

/**
 * @returns the refusal for a principal that is not a session; `null` for a session.
 */
export function sessionOnlyRefusal(
  request: Request,
  auth: AuthResult,
  input: { driveId: string; envId: string } & OwnerOnlySetting,
): NextResponse | null {
  if (isSessionAuthResult(auth)) return null;
  auditRequest(request, {
    eventType: 'authz.access.denied',
    userId: auth.userId,
    resourceType: 'drive_env',
    // A create has no env yet: the refusal is recorded against the drive's environments.
    resourceId: input.envId.length > 0 ? input.envId : input.driveId,
    details: { route: 'drive-envs', operation: input.operation, driveId: input.driveId, reason: 'session_required', principal: auth.tokenType },
    riskScore: 0.4,
  });
  return NextResponse.json(
    { error: `Only this machine's owner, signed in to PageSpace, can change its ${input.setting} — an API token cannot, not even the owner's own`, reason: 'session_required' },
    { status: 403 },
  );
}
