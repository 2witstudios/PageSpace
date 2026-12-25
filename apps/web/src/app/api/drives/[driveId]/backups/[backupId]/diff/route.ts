import { isPrincipalDriveOwnerOrAdmin } from '@/lib/auth/principal-permissions';
import { NextResponse } from 'next/server';
import { db } from '@pagespace/db/db';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';

import { fetchAndComputeRestoreDiff } from '@/services/api/restore-diff-service';
import { findRemovedRolesInUse, isOpenOrgDrive } from '@/services/api/restore-removed-roles';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: false };

export async function GET(
  request: Request,
  context: { params: Promise<{ driveId: string; backupId: string }> },
) {
  const { driveId, backupId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }

  try {
    const isAdmin = await isPrincipalDriveOwnerOrAdmin(auth, driveId);
    if (!isAdmin) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Access denied' }, { status: 403 }));
    }

    const result = await fetchAndComputeRestoreDiff(backupId, driveId, db);
    if (!result.ok) {
      return NextResponse.json({ error: 'Backup not found' }, { status: 400 });
    }

    return NextResponse.json({
      diff: result.diff,
      removedRoles: await findRemovedRolesInUse(db, driveId, backupId),
      openToOrg: await isOpenOrgDrive(driveId),
    });
  } catch (error) {
    loggers.api.error('Error computing restore diff', error as Error);
    return NextResponse.json({ error: 'Failed to compute diff' }, { status: 500 });
  }
}
