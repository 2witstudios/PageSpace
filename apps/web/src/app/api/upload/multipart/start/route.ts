import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, checkMCPCreateScope, isAuthError, isScopedMCPAuth } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { startMultipartUpload } from '@/lib/upload/multipart-service';
import { driveStartSchema, respond, scopedTokenIdOf } from '@/lib/upload/multipart-routes';
import { isUsableParent } from '@/lib/upload/upload-target-access';
import { safeParseBody } from '@/lib/validation/parse-body';
import { getAppDriveAccessLevel } from '@pagespace/lib/permissions/app-permissions';
import { getUserDrivePermissions } from '@pagespace/lib/permissions/permissions';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

/**
 * Start a multipart upload of a file into a drive. The same permission, scope,
 * type, size and quota checks as /api/upload/presign, but no content hash: the
 * processor computes it once the bytes have arrived.
 */
export async function POST(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const parsed = await safeParseBody(request, driveStartSchema);
  if (!parsed.success) return parsed.response;
  const { driveId, filename, mimeType, fileSize, title, parentId, position, afterNodeId } = parsed.data;

  const scopeError = checkMCPCreateScope(auth, driveId);
  if (scopeError) return scopeError;

  // A scoped MCP token is its own drive member — uploads require the TOKEN's
  // role to grant edit, not the owning user's.
  const actor = actorFromAuth(auth);
  const denied = () => NextResponse.json({ error: 'You do not have permission to upload to this drive' }, { status: 403 });
  if (isScopedMCPAuth(auth)) {
    const level = await getAppDriveAccessLevel(actor, auth.tokenId, driveId);
    if (!level?.canEdit) return denied();
  } else {
    const drivePerms = await getUserDrivePermissions(actor, driveId);
    if (!drivePerms) return deniedResponse(actor, driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    if (!drivePerms.canEdit) return deniedResponse(actor, driveId, denied());
  }
  if (!(await isUsableParent(parentId ?? null, driveId))) {
    return NextResponse.json({ error: 'Invalid parent page' }, { status: 400 });
  }

  return respond(await startMultipartUpload({
    request,
    userId: auth.userId,
    target: {
      type: 'drive',
      driveId,
      title: title?.trim() || filename,
      parentId: parentId ?? null,
      position: position ?? null,
      afterNodeId: afterNodeId ?? null,
    },
    scopedTokenId: scopedTokenIdOf(auth),
    filename,
    mimeType,
    fileSize,
  }));
}
